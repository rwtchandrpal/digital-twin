/**
 * The "true" transformer (architecture §4.1, §4.4, §4.5, §5) and its sensor layer.
 *
 * Physics: the domain IEC 60076-7 step with the PLANT parameter set (thermal.plant), the 65/50 °C
 * fan controller, the gas ODE and the PD process. Scenario effects change physics or the sensor
 * layer only (§5 golden rule):
 *  - COOLING_DEGRADATION: S_stage,ONAF → ratingOnaf − loss·sev and τo,ONAF → τo,ONAF +
 *    sev·(τo,ONAN − τo,ONAF), oil equation only. fan_cmd keeps reporting the commanded state.
 *  - SENSOR_STUCK: the sensor layer freezes the FO channel at its last value.
 *
 * Step convention: a step from t to tsMs uses the load and ambient evaluated at tsMs, and the fan
 * stage decided from the top-oil at t. The frame stamped tsMs reports those same inputs, so the
 * twin integrates exactly the inputs the plant used.
 * Initialisation (§4.1 trap: never at ambient): steady state at t0. Fans start ON if the ONAN
 * steady top-oil would reach onTopOilC, else OFF [D].
 */
import {
  steadyState,
  step,
  thermalParams,
  type CoolingStage,
  type EdgeChannels,
  type GasPpm,
  type ThermalParams,
  type ThermalState,
  type TxConfig,
} from '@twin/domain';
import { AmbientModel, type AmbientSource } from './ambient.js';
import { GasModel, type GasRatesPpmPerDay } from './gas.js';
import { LoadModel, type LoadSource } from './load.js';
import { PdProcess } from './pd.js';
import { NormalSource, type Rng, type Streams } from './rng.js';

/** What active scenarios do to the plant this step (built by the ScenarioEngine). */
export interface PlantEffects {
  readonly loadOverridePu: number | null;
  /** COOLING_DEGRADATION severity, 0 = healthy. */
  readonly coolingSeverity: number;
  readonly gasPpmPerDay: GasRatesPpmPerDay;
  readonly pdMedianMult: number;
  readonly pdRateMult: number;
  readonly foStuck: boolean;
}

export const NO_EFFECTS: PlantEffects = Object.freeze({
  loadOverridePu: null,
  coolingSeverity: 0,
  gasPpmPerDay: Object.freeze({}),
  pdMedianMult: 1,
  pdRateMult: 1,
  foStuck: false,
});

/** Return path (ControlAdapter). */
export interface PlantControls {
  readonly fansForceOn: boolean;
  readonly loadCapPu: number | null;
}

export const NO_CONTROLS: PlantControls = Object.freeze({ fansForceOn: false, loadCapPu: null });

export interface PlantTruth {
  readonly tsMs: number;
  readonly loadPu: number;
  readonly ambientC: number;
  readonly topOilC: number;
  readonly hotSpotC: number;
  readonly fanCmd: 0 | 1;
  readonly pdMaxPc: number;
  readonly pdRatePps: number;
}

/** Plant thermal parameters with the COOLING_DEGRADATION change applied to the ONAF oil stage. */
export function degradedPlantParams(cfg: TxConfig, severity: number): ThermalParams {
  const p = thermalParams(cfg, 'plant');
  if (severity === 0) return p;
  const cd = cfg.sim.scenarios.COOLING_DEGRADATION;
  const { onan, onaf } = p.stages;
  return {
    ...p,
    stages: {
      onan,
      onaf: {
        dThetaOrK: onaf.dThetaOrK,
        tauOMin: onaf.tauOMin + severity * (onan.tauOMin - onaf.tauOMin),
        ratingMva: p.ratingMva.onaf - cd.onafStageMvaLossPerSeverity * severity,
      },
    },
  };
}

export interface PlantSources {
  readonly load?: LoadSource;
  readonly ambient?: AmbientSource;
}

export class Plant {
  readonly #cfg: TxConfig;
  readonly #load: LoadSource;
  readonly #ambient: AmbientSource;
  readonly #pd: PdProcess;
  readonly #gas: GasModel;
  readonly #healthy: ThermalParams;
  #degraded: { severity: number; params: ThermalParams } | null = null;
  #state: ThermalState;
  #fansOn: boolean;
  #truth: PlantTruth;

  constructor(
    cfg: TxConfig,
    streams: Pick<Streams, 'load' | 'ambient' | 'pd'>,
    t0Ms: number,
    sources: PlantSources = {},
  ) {
    this.#cfg = cfg;
    this.#load = sources.load ?? new LoadModel(cfg, streams.load);
    this.#ambient = sources.ambient ?? new AmbientModel(cfg, streams.ambient);
    this.#pd = new PdProcess(cfg, streams.pd);
    this.#gas = new GasModel(cfg);
    this.#healthy = thermalParams(cfg, 'plant');

    const loadPu = this.#load.next(t0Ms, cfg.sim.clock.maxStepSec, null);
    const ambientC = this.#ambient.next(t0Ms, cfg.sim.clock.maxStepSec);
    const mva = loadPu * cfg.assumptions.puBaseMva;
    const onanSs = steadyState(this.#healthy, mva, ambientC, 'onan');
    this.#fansOn = onanSs.topOilC >= cfg.thermal.fanController.onTopOilC;
    this.#state = this.#fansOn ? steadyState(this.#healthy, mva, ambientC, 'onaf') : onanSs;
    const pd = this.#pd.next(cfg.sim.clock.maxStepSec, { medianMult: 1, rateMult: 1 });
    this.#truth = this.#snapshot(t0Ms, loadPu, ambientC, this.#fansOn, pd.pdMaxPc, pd.pdRatePps);
  }

  get truth(): PlantTruth {
    return this.#truth;
  }

  /** True gas concentrations (the analyser adds noise). */
  get gasPpm(): GasPpm {
    return this.#gas.ppm;
  }

  step(dtSec: number, tsMs: number, fx: PlantEffects, ctl: PlantControls): PlantTruth {
    const c = this.#cfg;
    // Fan controller on the top-oil at the start of the step (hysteresis 65 / 50 °C).
    if (this.#state.topOilC >= c.thermal.fanController.onTopOilC) this.#fansOn = true;
    else if (this.#state.topOilC <= c.thermal.fanController.offTopOilC) this.#fansOn = false;
    const fanCmd = this.#fansOn || ctl.fansForceOn;
    const stage: CoolingStage = fanCmd ? 'onaf' : 'onan';

    const raw = this.#load.next(tsMs, dtSec, fx.loadOverridePu);
    const loadPu = ctl.loadCapPu === null ? raw : Math.min(raw, ctl.loadCapPu);
    const ambientC = this.#ambient.next(tsMs, dtSec);
    const mva = loadPu * c.assumptions.puBaseMva;

    this.#state = step(
      this.#state,
      { loadMva: mva, ambientC, stage },
      dtSec,
      this.#params(fx.coolingSeverity),
    );
    this.#gas.step(dtSec, this.#state.hotSpotC, fx.gasPpmPerDay);
    const pd = this.#pd.next(dtSec, { medianMult: fx.pdMedianMult, rateMult: fx.pdRateMult });
    this.#truth = this.#snapshot(tsMs, loadPu, ambientC, fanCmd, pd.pdMaxPc, pd.pdRatePps);
    return this.#truth;
  }

  #params(severity: number): ThermalParams {
    if (severity === 0) return this.#healthy;
    if (this.#degraded?.severity !== severity) {
      this.#degraded = { severity, params: degradedPlantParams(this.#cfg, severity) };
    }
    return this.#degraded.params;
  }

  #snapshot(
    tsMs: number,
    loadPu: number,
    ambientC: number,
    fanCmd: boolean,
    pdMaxPc: number,
    pdRatePps: number,
  ): PlantTruth {
    return {
      tsMs,
      loadPu,
      ambientC,
      topOilC: this.#state.topOilC,
      hotSpotC: this.#state.hotSpotC,
      fanCmd: fanCmd ? 1 : 0,
      pdMaxPc,
      pdRatePps,
    };
  }
}

/**
 * Sensor layer: Gaussian noise on the temperatures (σ from sim.sensorNoise); load, fan_cmd and
 * PD pass through. SENSOR_STUCK freezes hotspot_fo_c at its last output. Three normals are drawn
 * every call, stuck or not, so a stuck sensor never shifts the noise sequence.
 */
export class SensorLayer {
  readonly #cfg: TxConfig;
  readonly #normal: NormalSource;
  #lastFo: number | null = null;

  constructor(cfg: TxConfig, rng: Rng) {
    this.#cfg = cfg;
    this.#normal = new NormalSource(rng);
  }

  measure(t: PlantTruth, foStuck: boolean): EdgeChannels {
    const n = this.#cfg.sim.sensorNoise;
    const zA = this.#normal.next();
    const zO = this.#normal.next();
    const zH = this.#normal.next();
    const fo =
      foStuck && this.#lastFo !== null ? this.#lastFo : t.hotSpotC + n.hotSpotFoSigmaC * zH;
    this.#lastFo = fo;
    return {
      ambient_c: t.ambientC + n.temperatureSigmaC * zA,
      load_pu: t.loadPu,
      top_oil_c: t.topOilC + n.temperatureSigmaC * zO,
      hotspot_fo_c: fo,
      fan_cmd: t.fanCmd,
      pd_max_pc: t.pdMaxPc,
      pd_rate_pps: t.pdRatePps,
    };
  }
}
