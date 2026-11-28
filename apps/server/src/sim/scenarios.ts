/**
 * Scenario engine (architecture §5; DECISIONS 28 Nov THERMAL_FAULT timing and severity).
 *
 * A scenario is a parameter override with a severity, an optional duration and a start time.
 * It changes plant physics or the sensor layer through PlantEffects, never an output value.
 * Scheduled starts let the P5 seed replay the §3.2 incidents through this same engine.
 * Records map onto `scenario_events` (ts_start, ts_end, params_json, source).
 *
 * Severity per type (validated against the config preset range):
 *   OVERLOAD            load K (pu), duration 2–6 h (default 3 h)
 *   COOLING_DEGRADATION 0.5–1.0, open-ended unless a duration is given
 *   THERMAL_FAULT       total CH₄+C₂H₄+C₂H₂ generation 15–20 ppm/day, open-ended
 *   ARCING              C₂H₂ added over durationH (10–50 ppm); H₂ added = h2AddPpm (default)
 *   PD_ACTIVITY         PD median multiplier 2–10; H₂ rate interpolated over its range
 *   SENSOR_STUCK        no severity
 */
import type { TxConfig } from '@twin/domain';
import type { GasRatesPpmPerDay } from './gas.js';
import { NO_EFFECTS, type PlantEffects } from './plant.js';

const MS_PER_MIN = 60_000;
const MS_PER_DAY = 86_400_000;
const HOURS_PER_DAY = 24;
const MIN_PER_HOUR = 60;

export const SCENARIO_TYPES = [
  'OVERLOAD',
  'COOLING_DEGRADATION',
  'THERMAL_FAULT',
  'ARCING',
  'PD_ACTIVITY',
  'SENSOR_STUCK',
] as const;
export type ScenarioType = (typeof SCENARIO_TYPES)[number];
export type ScenarioSource = 'seed' | 'user';

export interface ScenarioRequest {
  readonly type: ScenarioType;
  readonly severity?: number;
  readonly durationMin?: number;
  /** Sim epoch ms; defaults to now. May be in the past relative to wall time (seed). */
  readonly startMs?: number;
  readonly source?: ScenarioSource;
  /** THERMAL_FAULT: CO/CO₂ paper term (default config enabledByDefault). */
  readonly paper?: boolean;
  /** ARCING: H₂ added (ppm), default config h2AddPpm.default. */
  readonly h2AddPpm?: number;
}

export interface ScenarioParams {
  readonly severity: number | null;
  readonly durationMin: number | null;
  readonly paper?: boolean;
  readonly h2AddPpm?: number;
}

export interface ScenarioRecord {
  readonly id: number;
  readonly type: ScenarioType;
  readonly tsStart: number;
  /** Scheduled or actual end; null = open-ended and not yet cleared. */
  readonly tsEnd: number | null;
  readonly params: ScenarioParams;
  readonly source: ScenarioSource;
}

export interface ScenarioEvent {
  readonly kind: 'start' | 'end';
  readonly id: number;
  readonly type: ScenarioType;
  readonly tsMs: number;
  readonly params: ScenarioParams;
  readonly source: ScenarioSource;
}

export class ScenarioError extends Error {
  readonly code: 'VALIDATION' | 'CONFLICT' | 'NOT_FOUND';
  constructor(code: ScenarioError['code'], message: string) {
    super(`${code}: ${message}`);
    this.name = 'ScenarioError';
    this.code = code;
  }
}

/** THERMAL_FAULT gas generation (ppm/day) at `elapsedMs` after onset. */
export function thermalFaultRates(
  cfg: TxConfig,
  totalPpmPerDay: number,
  elapsedMs: number,
  paper: boolean,
): GasRatesPpmPerDay {
  const tf = cfg.sim.scenarios.THERMAL_FAULT;
  const d = elapsedMs / MS_PER_DAY;
  const idx = d < tf.stage1Days ? 0 : d < tf.stage1Days + tf.stage2Days ? 1 : 2;
  const r = tf.stageRatios[idx];
  if (r === undefined) throw new Error('config: THERMAL_FAULT stage ratio missing');
  const sum = r.ch4 + r.c2h4 + r.c2h2;
  return {
    ch4: (totalPpmPerDay * r.ch4) / sum,
    c2h4: (totalPpmPerDay * r.c2h4) / sum,
    c2h2: (totalPpmPerDay * r.c2h2) / sum,
    ...(paper
      ? { co: tf.paperInvolvement.coPpmPerDay, co2: tf.paperInvolvement.co2PpmPerDay }
      : {}),
  };
}

interface Range {
  readonly min: number;
  readonly max: number;
}

interface Entry {
  id: number;
  type: ScenarioType;
  tsStart: number;
  tsEnd: number | null;
  params: ScenarioParams;
  source: ScenarioSource;
  started: boolean;
  ended: boolean;
}

export class ScenarioEngine {
  readonly events: ScenarioEvent[] = [];
  readonly #cfg: TxConfig;
  readonly #entries: Entry[] = [];
  #nextId: number;

  constructor(cfg: TxConfig, opts: { nextId?: number } = {}) {
    this.#cfg = cfg;
    this.#nextId = opts.nextId ?? 1;
  }

  records(): ScenarioRecord[] {
    return this.#entries.map(toRecord);
  }

  /** Scenarios whose window contains nowMs. */
  active(nowMs: number): ScenarioRecord[] {
    return this.#entries.filter((e) => isActive(e, nowMs)).map(toRecord);
  }

  schedule(req: ScenarioRequest, nowMs: number): ScenarioRecord {
    const tsStart = req.startMs ?? nowMs;
    const { params, durationMin } = this.#resolve(req);
    const tsEnd = durationMin === null ? null : tsStart + durationMin * MS_PER_MIN;
    const clash = this.#entries.find(
      (e) => e.type === req.type && !e.ended && overlaps(e.tsStart, e.tsEnd, tsStart, tsEnd),
    );
    if (clash)
      throw new ScenarioError(
        'CONFLICT',
        `${req.type} already scheduled or active (id ${clash.id})`,
      );
    const entry: Entry = {
      id: this.#nextId++,
      type: req.type,
      tsStart,
      tsEnd,
      params,
      source: req.source ?? 'user',
      started: false,
      ended: false,
    };
    this.#entries.push(entry);
    return toRecord(entry);
  }

  /** End a scenario now (DELETE /sim/scenarios/:id). */
  clear(id: number, nowMs: number): ScenarioRecord {
    const e = this.#entries.find((x) => x.id === id);
    if (e === undefined) throw new ScenarioError('NOT_FOUND', `scenario ${id} not found`);
    if (!e.ended) {
      if (!e.started && nowMs >= e.tsStart) this.#start(e);
      e.tsEnd = e.started ? nowMs : e.tsStart;
      if (e.started) this.#end(e, nowMs);
      else e.ended = true;
    }
    return toRecord(e);
  }

  /** Emit start/end events whose time has come (call before each plant step). */
  update(nowMs: number): ScenarioEvent[] {
    const out: ScenarioEvent[] = [];
    if (this.#entries.length === 0) return out;
    const pending = this.#entries
      .filter((e) => !e.ended)
      .sort((a, b) => a.tsStart - b.tsStart || a.id - b.id);
    for (const e of pending) {
      if (!e.started && nowMs >= e.tsStart) out.push(this.#start(e));
      if (e.started && e.tsEnd !== null && nowMs >= e.tsEnd) out.push(this.#end(e, e.tsEnd));
    }
    return out;
  }

  effects(nowMs: number): PlantEffects {
    if (this.#entries.length === 0) return NO_EFFECTS;
    const act = this.#entries.filter((e) => isActive(e, nowMs));
    if (act.length === 0) return NO_EFFECTS;
    const sc = this.#cfg.sim.scenarios;
    let loadOverridePu: number | null = null;
    let coolingSeverity = 0;
    let pdMedianMult = 1;
    let pdRateMult = 1;
    let foStuck = false;
    const gas: Record<string, number> = {};
    const addGas = (r: GasRatesPpmPerDay): void => {
      for (const [g, v] of Object.entries(r)) gas[g] = (gas[g] ?? 0) + v;
    };
    for (const e of act) {
      const sev = e.params.severity ?? 0;
      switch (e.type) {
        case 'OVERLOAD':
          loadOverridePu = sev;
          break;
        case 'COOLING_DEGRADATION':
          coolingSeverity = sev;
          break;
        case 'THERMAL_FAULT':
          addGas(thermalFaultRates(this.#cfg, sev, nowMs - e.tsStart, e.params.paper ?? false));
          break;
        case 'ARCING': {
          const days = sc.ARCING.durationH / HOURS_PER_DAY;
          const r = sc.ARCING.ratio;
          addGas({
            c2h2: sev / days,
            ch4: (sev * r.ch4) / r.c2h2 / days,
            c2h4: (sev * r.c2h4) / r.c2h2 / days,
            h2: (e.params.h2AddPpm ?? sc.ARCING.h2AddPpm.default) / days,
          });
          break;
        }
        case 'PD_ACTIVITY': {
          const m = sc.PD_ACTIVITY.medianMultiplier;
          const h = sc.PD_ACTIVITY.h2RatePpmPerDay;
          pdMedianMult = sev;
          pdRateMult = sc.PD_ACTIVITY.pulseRateMultiplier;
          addGas({ h2: h.min + ((sev - m.min) / (m.max - m.min)) * (h.max - h.min) });
          break;
        }
        case 'SENSOR_STUCK':
          foStuck = true;
          break;
      }
    }
    return {
      loadOverridePu,
      coolingSeverity,
      gasPpmPerDay: gas,
      pdMedianMult,
      pdRateMult,
      foStuck,
    };
  }

  #start(e: Entry): ScenarioEvent {
    e.started = true;
    return this.#emit('start', e, e.tsStart);
  }

  #end(e: Entry, tsMs: number): ScenarioEvent {
    e.ended = true;
    return this.#emit('end', e, tsMs);
  }

  #emit(kind: ScenarioEvent['kind'], e: Entry, tsMs: number): ScenarioEvent {
    const ev: ScenarioEvent = {
      kind,
      id: e.id,
      type: e.type,
      tsMs,
      params: e.params,
      source: e.source,
    };
    this.events.push(ev);
    return ev;
  }

  #resolve(req: ScenarioRequest): { params: ScenarioParams; durationMin: number | null } {
    const sc = this.#cfg.sim.scenarios;
    const sev = (r: Range & { default: number }, label: string): number => {
      const v = req.severity ?? r.default;
      checkRange(v, r, `${req.type} ${label}`);
      return v;
    };
    const optDuration = (): number | null => {
      if (req.durationMin === undefined) return null;
      if (!(req.durationMin > 0))
        throw new ScenarioError('VALIDATION', `${req.type} duration must be > 0`);
      return req.durationMin;
    };
    switch (req.type) {
      case 'OVERLOAD': {
        const d = sc.OVERLOAD.durationH;
        const durationMin = req.durationMin ?? d.default * MIN_PER_HOUR;
        checkRange(
          durationMin,
          { min: d.min * MIN_PER_HOUR, max: d.max * MIN_PER_HOUR },
          'OVERLOAD duration (min)',
        );
        return {
          params: { severity: sev(sc.OVERLOAD.loadPu, 'load (pu)'), durationMin },
          durationMin,
        };
      }
      case 'COOLING_DEGRADATION': {
        const durationMin = optDuration();
        return {
          params: { severity: sev(sc.COOLING_DEGRADATION.severity, 'severity'), durationMin },
          durationMin,
        };
      }
      case 'THERMAL_FAULT': {
        const durationMin = optDuration();
        const paper = req.paper ?? sc.THERMAL_FAULT.paperInvolvement.enabledByDefault;
        return {
          params: {
            severity: sev(sc.THERMAL_FAULT.totalRatePpmPerDay, 'rate (ppm/day)'),
            durationMin,
            paper,
          },
          durationMin,
        };
      }
      case 'ARCING': {
        const durationMin = sc.ARCING.durationH * MIN_PER_HOUR;
        const h2AddPpm = req.h2AddPpm ?? sc.ARCING.h2AddPpm.default;
        checkRange(h2AddPpm, sc.ARCING.h2AddPpm, 'ARCING H₂ (ppm)');
        return {
          params: { severity: sev(sc.ARCING.c2h2AddPpm, 'C₂H₂ (ppm)'), durationMin, h2AddPpm },
          durationMin,
        };
      }
      case 'PD_ACTIVITY': {
        const durationMin = optDuration();
        return {
          params: { severity: sev(sc.PD_ACTIVITY.medianMultiplier, 'multiplier'), durationMin },
          durationMin,
        };
      }
      case 'SENSOR_STUCK': {
        const durationMin = optDuration();
        return { params: { severity: null, durationMin }, durationMin };
      }
    }
  }
}

function checkRange(v: number, r: Range, label: string): void {
  if (!Number.isFinite(v) || v < r.min || v > r.max) {
    throw new ScenarioError('VALIDATION', `${label} ${v} outside range [${r.min}, ${r.max}]`);
  }
}

function overlaps(
  aStart: number,
  aEnd: number | null,
  bStart: number,
  bEnd: number | null,
): boolean {
  const aE = aEnd ?? Infinity;
  const bE = bEnd ?? Infinity;
  return aStart < bE && bStart < aE;
}

function isActive(e: Entry, nowMs: number): boolean {
  return e.started && !e.ended && nowMs >= e.tsStart && (e.tsEnd === null || nowMs < e.tsEnd);
}

function toRecord(e: Entry): ScenarioRecord {
  return {
    id: e.id,
    type: e.type,
    tsStart: e.tsStart,
    tsEnd: e.tsEnd,
    params: e.params,
    source: e.source,
  };
}
