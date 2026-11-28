/**
 * Twin core orchestration (architecture §2.1 CORE, implementation plan P5 "Twin core
 * orchestration"). Pulled forward into P4 in a minimal form so the scenario criteria run through
 * the real domain code (DECISIONS 28 Nov). P5 extends it (HI snapshots, forecast, PD baseline
 * learning, persistence hooks); the ingest transport and the DB stay outside it.
 *
 * Edge frame (in order, or buffered → retrospective):
 *   quality (spike + stuck per temperature channel) → ThermalModel (twin params, stage from
 *   fan_cmd) → residual (FO − model, null when FO quality is bad) → ageing (θh = FO if good,
 *   else model) → alarms THERM.HS, THERM.TO, LOAD.OVER, COOL.RESIDUAL, PD.LEVEL, SENSOR.*.
 * DGA frame:
 *   24 h OLS rates → C₂H₂ check → status → episode (gate on-delay) → pre-onset baseline →
 *   gated + incremental Duval → CO₂/CO → alarms DGA.STATUS, DGA.RATE.<gas>, DGA.C2H2.
 * checkStale(now): COMMS.STALE.<device> against the §4.6 threshold at the current speed. It is
 *   the only evaluator of the COMMS rules, so a frame arriving never clears them out of band.
 *
 * The core only ever sees frames. It never reads plant state or plant parameters.
 */
import {
  AlarmEngine,
  QUALITY,
  RollingMax,
  TimeAboveCounter,
  olsSlopePerDay,
  computeHealthIndex,
  forecastTimeToLimits,
  lolPct,
  pdConfirmedByH2,
  type HealthIndex,
  type LimitForecast,
  RATE_GASES,
  SpikeDetector,
  StuckDetector,
  ThermalModel,
  accumulate,
  ageingRate,
  baselineMedian,
  buildExplanation,
  buildRuleDefs,
  c2h2Check,
  co2CoRatio,
  dgaStatus,
  duvalClassify,
  episodeStep,
  evaluateDuval,
  gasRates,
  isStale,
  rateExceedances,
  staleThresholdMs,
  thermalParams,
  EPISODE_IDLE,
  DGA_DEVICE_ID,
  EDGE_DEVICE_ID,
  type AlarmEvent,
  type AlarmSample,
  type Co2CoResult,
  type DeviceId,
  type DgaFrame,
  type DgaSample,
  type DgaStatus,
  type DuvalResult,
  type DuvalZone,
  type EdgeFrame,
  type EpisodeState,
  type ExplainContext,
  type GasPpm,
  type GasRates,
  type PdSample,
  type TxConfig,
} from '@twin/domain';

const MS_PER_SEC = 1000;
const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const PCT = 100;
const PD_COMPACT_AFTER = 4096;
const HISTORY_TRIM_BATCH = 512;

/** Quality channel names (config.quality.temperatureChannels) → edge frame field. */
const CHANNEL_FIELD: Readonly<Record<string, keyof EdgeFrame['ch']>> = {
  hotspot_fo: 'hotspot_fo_c',
  top_oil: 'top_oil_c',
  ambient: 'ambient_c',
};

export interface TwinCoreOptions {
  /** Sim speed, for the speed-scaled stale threshold (§4.6). */
  readonly speed: number;
  readonly nextAlarmId?: number;
  /** PD baseline in pC (learned at boot in P5); null → PD.LEVEL is not evaluated. */
  readonly pdBaselinePc?: number | null;
  /** Ageing hours at boot; default lifeConsumedAtBootPct of normalLifeH. */
  readonly lolHAtBoot?: number;
  /** Edge results kept in `history` (ring); default buffers.liveChartPoints. */
  readonly historyLimit?: number;
}

export interface ApplyOptions {
  readonly retrospective?: boolean;
}

export interface EdgeApplied {
  readonly tsMs: number;
  readonly model: { readonly hotSpotC: number; readonly topOilC: number };
  readonly residualK: number | null;
  readonly hotSpotSource: 'fo' | 'model';
  readonly hotSpotC: number;
  readonly ageingV: number;
  readonly lolH: number;
  /** Quality bitmask per channel name. */
  readonly quality: Readonly<Record<string, number>>;
  readonly events: readonly AlarmEvent[];
}

export interface DgaApplied {
  readonly tsMs: number;
  readonly status: DgaStatus;
  readonly rates: GasRates;
  readonly c2h2Rise: boolean;
  readonly episode: EpisodeState;
  readonly duval: DuvalResult;
  /** The gated zone: incremental while an episode is open, else cumulative; null when gated off. */
  readonly zone: DuvalZone | null;
  /** Cumulative classification without the gate (for the UI's hollow marker / diagnostics). */
  readonly duvalUngatedZone: DuvalZone | null;
  readonly co2co: Co2CoResult;
  readonly events: readonly AlarmEvent[];
}

export class TwinCore {
  readonly cfg: TxConfig;
  readonly alarms: AlarmEngine;
  /** Every alarm transition, in order (P5: alarm_events + SSE). */
  readonly events: AlarmEvent[] = [];
  readonly history: EdgeApplied[] = [];
  readonly stats = { outOfOrder: 0, heldInputs: 0 };

  readonly #model: ThermalModel;
  readonly #spike = new Map<string, SpikeDetector>();
  readonly #stuck = new Map<string, StuckDetector>();
  readonly #pd: PdSample[] = [];
  #pdHead = 0;
  #pdSum = 0;
  readonly #staleMs = new Map<DeviceId, number>();
  readonly #dgaHistory: DgaSample[] = [];
  readonly #historyLimit: number;
  readonly #maxStepSec: number;
  readonly #hsMax24h: RollingMax;
  readonly #loadAbove7d: TimeAboveCounter;
  #lastRho: number | null = null;
  #lastDga: DgaApplied | null = null;
  #lastDgaPpm: GasPpm | null = null;
  #lastC2h2SlopePerDay: number | null = null;
  #lastEdgeOut: EdgeApplied | null = null;
  #speed: number;
  #pdBaselinePc: number | null;
  #lolH: number;
  #lastEdge: EdgeFrame | null = null;
  #lastEdgePrev: EdgeFrame | null = null;
  /** FO quality of the last applied edge frame: the held θh source across a gap. */
  #lastFoGood = false;
  #lastEdgeTs: number | null = null;
  #lastDgaTs: number | null = null;
  #prevC2h2: number | null = null;
  #episode: EpisodeState = EPISODE_IDLE;
  #baseline: GasPpm | null = null;
  #coolSuspect = false;

  constructor(cfg: TxConfig, opts: TwinCoreOptions) {
    this.cfg = cfg;
    this.#speed = opts.speed;
    this.#pdBaselinePc = opts.pdBaselinePc ?? null;
    this.#lolH =
      opts.lolHAtBoot ?? (cfg.assumptions.lifeConsumedAtBootPct / PCT) * cfg.ageing.normalLifeH;
    this.#historyLimit = opts.historyLimit ?? cfg.buffers.liveChartPoints;
    this.#maxStepSec = cfg.sim.clock.maxStepSec;
    this.#hsMax24h = RollingMax.fromConfig(cfg);
    this.#loadAbove7d = TimeAboveCounter.fromConfig(cfg);
    this.#model = new ThermalModel(thermalParams(cfg, 'twin'));
    for (const ch of cfg.quality.temperatureChannels) {
      this.#spike.set(ch, new SpikeDetector(cfg));
      this.#stuck.set(ch, new StuckDetector(cfg));
    }
    this.alarms = new AlarmEngine(buildRuleDefs(cfg), {
      nextId: opts.nextAlarmId ?? 1,
      explain: (def, at, ctx) => buildExplanation(def, at, ctx, cfg),
    });
  }

  get model(): ThermalModel {
    return this.#model;
  }

  setSpeed(speed: number): void {
    this.#speed = speed;
    this.#staleMs.clear();
  }

  setPdBaseline(pc: number | null): void {
    this.#pdBaselinePc = pc;
  }

  get pdBaselinePc(): number | null {
    return this.#pdBaselinePc;
  }

  get speed(): number {
    return this.#speed;
  }

  get lolH(): number {
    return this.#lolH;
  }

  /** Last applied edge result / DGA result (P5 snapshot, HI). */
  get lastEdgeApplied(): EdgeApplied | null {
    return this.#lastEdgeOut;
  }

  get lastDgaApplied(): DgaApplied | null {
    return this.#lastDga;
  }

  get lastDgaFrame(): GasPpm | null {
    return this.#lastDgaPpm;
  }

  get lastRho(): number | null {
    return this.#lastRho;
  }

  /** Stale threshold (sim ms) for a device at the current speed. */
  staleThresholdMs(device: DeviceId): number {
    const cached = this.#staleMs.get(device);
    if (cached !== undefined) return cached;
    const periodMs =
      device === DGA_DEVICE_ID
        ? this.cfg.sim.clock.dgaPeriodMin * MS_PER_MIN
        : (this.#speed / Math.ceil(this.#speed / this.cfg.sim.clock.maxStepSec)) * MS_PER_SEC;
    const ms = staleThresholdMs(periodMs, this.#speed, this.cfg);
    this.#staleMs.set(device, ms);
    return ms;
  }

  apply(frame: EdgeFrame | DgaFrame, opts: ApplyOptions = {}): EdgeApplied | DgaApplied | null {
    return frame.kind === 'edge' ? this.applyEdge(frame, opts) : this.applyDga(frame, opts);
  }

  applyEdge(f: EdgeFrame, opts: ApplyOptions = {}): EdgeApplied | null {
    const ts = f.eventTs;
    if (this.#lastEdgeTs !== null && ts <= this.#lastEdgeTs) {
      this.stats.outOfOrder++;
      return null;
    }
    const dtSec = this.#lastEdgeTs === null ? 0 : (ts - this.#lastEdgeTs) / MS_PER_SEC;
    this.#lastEdgeTs = ts;
    this.#lastEdgePrev = this.#lastEdge;
    this.#lastEdge = f;
    const retrospective = opts.retrospective ?? f.buffered === true;
    const ch = f.ch;

    // Quality.
    const quality: Record<string, number> = {};
    for (const name of this.cfg.quality.temperatureChannels) {
      const field = CHANNEL_FIELD[name];
      if (field === undefined) throw new Error(`config: unknown quality channel ${name}`);
      const v = ch[field];
      let q = 0;
      if (this.#spike.get(name)?.check(ts, v)) q |= QUALITY.SPIKE;
      if (this.#stuck.get(name)?.check(v, ch.load_pu)) q |= QUALITY.STUCK;
      quality[name] = q;
    }
    const foGood = quality.hotspot_fo === 0;
    const topOilGood = quality.top_oil === 0;

    // Thermal model on the measured inputs. Across a gap > maxStepSec (§7.2 [revised 28 Nov]):
    // ⌈gap / maxStepSec⌉ substeps, the previous frame's inputs held on all but the last one.
    // Ageing integrates over the same substeps on the held θh source [D, AI choice, for review]:
    // the previous frame's FO hot spot if its quality was good, else the model θh.
    const prev = this.#lastEdgePrev;
    const prevFoGood = this.#lastFoGood;
    this.#lastFoGood = foGood;
    const nSub =
      prev !== null && dtSec > this.#maxStepSec ? Math.ceil(dtSec / this.#maxStepSec) : 1;
    const subSec = dtSec / nSub;
    const subH = subSec / (MS_PER_HOUR / MS_PER_SEC);
    for (let i = 1; i < nSub && prev !== null; i++) {
      const held = this.#model.step(this.#modelInputs(prev.ch), subSec);
      if (held.held) this.stats.heldInputs++;
      const heldHotSpotC = prevFoGood ? prev.ch.hotspot_fo_c : held.state.hotSpotC;
      this.#lolH = accumulate(this.#lolH, ageingRate(heldHotSpotC, this.cfg.ageing), subH);
    }
    const step = this.#model.step(this.#modelInputs(ch), subSec);
    if (step.held) this.stats.heldInputs++;
    const model = { hotSpotC: step.state.hotSpotC, topOilC: step.state.topOilC };
    const residualK = foGood ? ch.hotspot_fo_c - model.hotSpotC : null;

    // Ageing on the θh source (FO when good, else the model as virtual sensor).
    const hotSpotSource = foGood ? 'fo' : 'model';
    const hotSpotC = foGood ? ch.hotspot_fo_c : model.hotSpotC;
    const ageingV = ageingRate(hotSpotC, this.cfg.ageing);
    this.#lolH = accumulate(this.#lolH, ageingV, subH);
    this.#hsMax24h.push(ts, hotSpotC);
    this.#loadAbove7d.push(ts, ch.load_pu);

    // PD ratio over the trailing window.
    // ρ = mean over (ts − window, ts] / baseline (domain pdRatio), with a running sum so the
    // 1-s tier does not rescan 3,600 samples per frame.
    this.#pd.push({ tsMs: ts, pdMaxPc: ch.pd_max_pc });
    this.#pdSum += ch.pd_max_pc;
    const pdFrom = ts - this.cfg.pd.ratioMeanWindowH * MS_PER_HOUR;
    while (this.#pdHead < this.#pd.length && (this.#pd[this.#pdHead] as PdSample).tsMs <= pdFrom) {
      this.#pdSum -= (this.#pd[this.#pdHead] as PdSample).pdMaxPc;
      this.#pdHead++;
    }
    if (this.#pdHead > PD_COMPACT_AFTER) {
      this.#pd.splice(0, this.#pdHead);
      this.#pdHead = 0;
      this.#pdSum = this.#pd.reduce((a, p) => a + p.pdMaxPc, 0); // re-anchor against drift
    }
    const pdN = this.#pd.length - this.#pdHead;
    const base = this.#pdBaselinePc;
    const rho = base === null || !(base > 0) || pdN === 0 ? null : this.#pdSum / pdN / base;
    this.#lastRho = rho;

    // Alarms.
    const gapResetMs = this.staleThresholdMs(EDGE_DEVICE_ID);
    const ctx: ExplainContext = {
      ambientC: ch.ambient_c,
      loadPu: ch.load_pu,
      fanCmd: ch.fan_cmd,
      coolingSuspect: this.#coolSuspect,
    };
    const sample = (value: number | null): AlarmSample => ({
      tsMs: ts,
      value,
      retrospective,
      gapResetMs,
      ctx,
    });
    const events: AlarmEvent[] = [];
    const ev = (rule: string, value: number | null): void => {
      events.push(...this.alarms.evaluate(rule, sample(value)));
    };
    ev('COOL.RESIDUAL', residualK);
    this.#coolSuspect = this.#isActive('COOL.RESIDUAL');
    ev('THERM.HS', hotSpotC);
    ev('THERM.TO', topOilGood ? ch.top_oil_c : model.topOilC);
    ev('LOAD.OVER', ch.load_pu);
    ev('PD.LEVEL', rho);
    for (const name of this.cfg.quality.temperatureChannels)
      ev(`SENSOR.${name}`, quality[name] === 0 ? 0 : 1);
    this.events.push(...events);

    const out: EdgeApplied = {
      tsMs: ts,
      model,
      residualK,
      hotSpotSource,
      hotSpotC,
      ageingV,
      lolH: this.#lolH,
      quality,
      events,
    };
    // Ring of the last historyLimit results, trimmed in batches (shift() per frame is O(n)).
    this.history.push(out);
    if (this.history.length > this.#historyLimit + HISTORY_TRIM_BATCH)
      this.history.splice(0, this.history.length - this.#historyLimit);
    this.#lastEdgeOut = out;
    return out;
  }

  applyDga(f: DgaFrame, opts: ApplyOptions = {}): DgaApplied | null {
    const ts = f.eventTs;
    if (this.#lastDgaTs !== null && ts <= this.#lastDgaTs) {
      this.stats.outOfOrder++;
      return null;
    }
    this.#lastDgaTs = ts;
    const retrospective = opts.retrospective ?? f.buffered === true;
    const cfg = this.cfg;
    const ppm: GasPpm = { ...f.ppm };

    this.#dgaHistory.push({ tsMs: ts, ppm });
    // Baseline window (7 d before an onset that may lie a few samples back) + the OLS window.
    const keepMs =
      cfg.duval.baseline.windowDays * MS_PER_DAY + cfg.dga.rate.olsWindowH * MS_PER_HOUR;
    while ((this.#dgaHistory[0]?.tsMs ?? ts) < ts - keepMs) {
      this.#dgaHistory.shift();
    }

    const rates = gasRates(this.#dgaHistory, cfg.dga, ts);
    const rise = c2h2Check(this.#prevC2h2, ppm.c2h2, cfg.dga);
    this.#prevC2h2 = ppm.c2h2;
    const status = dgaStatus(ppm, rates, rise, cfg.dga);
    const rateExceeded = rateExceedances(rates, cfg.dga).length > 0;

    const wasOpen = this.#episode.open;
    this.#episode = episodeStep(this.#episode, { tsMs: ts, status, rateExceeded }, cfg.duval);
    if (!wasOpen && this.#episode.open && this.#episode.onsetMs !== null) {
      this.#baseline = baselineMedian(this.#dgaHistory, this.#episode.onsetMs, cfg.duval);
    } else if (!this.#episode.open) {
      this.#baseline = null;
    }

    const duval = evaluateDuval(
      {
        current: ppm,
        baseline: this.#episode.open ? this.#baseline : null,
        status,
        rateExceeded,
        abnormalRunSamples: this.#episode.abnormalRunSamples,
      },
      cfg.duval,
    );
    const zone = (this.#episode.open ? duval.incremental?.zone : duval.cumulative.zone) ?? null;
    const co2co = co2CoRatio(ppm, this.#episode.open ? this.#baseline : null, rates.co, cfg.dga);

    const gapResetMs = this.staleThresholdMs(DGA_DEVICE_ID);
    const sample = (value: number | null): AlarmSample => ({
      tsMs: ts,
      value,
      retrospective,
      gapResetMs,
    });
    const events: AlarmEvent[] = [];
    events.push(...this.alarms.evaluate('DGA.STATUS', sample(status)));
    for (const g of RATE_GASES)
      events.push(...this.alarms.evaluate(`DGA.RATE.${g}`, sample(rates[g])));
    events.push(...this.alarms.evaluate('DGA.C2H2', sample(rise ? 1 : 0)));
    this.events.push(...events);

    const dgaOut: DgaApplied = {
      tsMs: ts,
      status,
      rates,
      c2h2Rise: rise,
      episode: this.#episode,
      duval,
      zone,
      duvalUngatedZone: duvalClassify(ppm.ch4, ppm.c2h4, ppm.c2h2),
      co2co,
      events,
    };
    this.#lastDga = dgaOut;
    // C₂H₂ 24 h OLS slope for the HI "C₂H₂ > L4 and rising" test (§4.7); C₂H₂ has no rate rule.
    this.#lastC2h2SlopePerDay = olsSlopePerDay(
      this.#dgaHistory.map((s) => ({ tsMs: s.tsMs, ppm: s.ppm.c2h2 })),
      cfg.dga.rate,
      ts,
    );
    this.#lastDgaPpm = ppm;
    return dgaOut;
  }

  /**
   * COMMS.STALE.<device> at sim time `nowMs` (called once per tick by the server loop). Value 1
   * when nothing was applied for longer than the §4.6 threshold. Evaluated at nowMs, so it never
   * moves the rule's timestamp backwards relative to applied frames.
   */
  checkStale(nowMs: number): AlarmEvent[] {
    const events: AlarmEvent[] = [];
    for (const [device, last] of [
      [EDGE_DEVICE_ID, this.#lastEdgeTs],
      [DGA_DEVICE_ID, this.#lastDgaTs],
    ] as const) {
      const stale = isStale(last, nowMs, this.staleThresholdMs(device));
      events.push(
        ...this.alarms.evaluate(`COMMS.STALE.${device}`, { tsMs: nowMs, value: stale ? 1 : 0 }),
      );
    }
    this.events.push(...events);
    return events;
  }

  /**
   * Health index at sim time nowMs from the current core state (§4.7). restricted = any
   * COMMS.STALE or SENSOR.* instance active (RTN_UNACK does not count).
   */
  healthIndex(nowMs: number): HealthIndex {
    const cfg = this.cfg;
    const d = this.#lastDga;
    const restricted = this.alarms
      .instances()
      .some(
        (i) =>
          (i.ruleId.startsWith('COMMS.STALE') || i.ruleId.startsWith('SENSOR.')) &&
          i.state !== 'RTN_UNACK',
      );
    return computeHealthIndex(
      {
        dga:
          d === null || this.#lastDgaPpm === null
            ? null
            : {
                status: d.status,
                duvalZone: d.zone,
                c2h2Ppm: this.#lastDgaPpm.c2h2,
                c2h2SlopePerDay: this.#lastC2h2SlopePerDay,
                paperInvolved: d.co2co.code === 'PAPER_INVOLVED',
              },
        maxHotSpot24hC: this.#hsMax24h.max(nowMs),
        pdRatio: this.#lastRho,
        lifeConsumedPct: lolPct(this.#lolH, cfg.ageing),
        loadAbovePct7d: this.#loadAbove7d.pctAbove(nowMs),
        restricted,
        coolResidualActive: this.#coolSuspect,
        pdConfirmedByH2: pdConfirmedByH2(this.#lastRho, d?.rates.h2 ?? null, cfg),
      },
      cfg,
    );
  }

  /** Time to the THERM.HS warning/alarm/critical limits holding the last inputs (§4.3). */
  forecast(): LimitForecast[] | null {
    const f = this.#lastEdge;
    if (f === null || this.#model.state === null) return null;
    const lim = this.cfg.forecast.limitsC;
    return forecastTimeToLimits(this.#model, {
      loadPu: f.ch.load_pu,
      ambientC: f.ch.ambient_c,
      horizonMin: this.cfg.forecast.horizonMin,
      limitsC: [lim.warning, lim.alarm, lim.critical],
      dtSec: this.cfg.sim.clock.maxStepSec,
    });
  }

  #modelInputs(ch: EdgeFrame['ch']): { loadMva: number; ambientC: number; fanCmd: boolean } {
    return {
      loadMva: ch.load_pu * this.cfg.assumptions.puBaseMva,
      ambientC: ch.ambient_c,
      fanCmd: ch.fan_cmd === 1,
    };
  }

  /** Last applied edge frame (P5 snapshot). */
  get lastEdge(): EdgeFrame | null {
    return this.#lastEdge;
  }

  #isActive(ruleId: string): boolean {
    const inst = this.alarms.instance(ruleId);
    return inst !== null && inst.state !== 'RTN_UNACK';
  }
}
