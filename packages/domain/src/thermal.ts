/**
 * IEC 60076-7 differential thermal model, two-stage cooling (architecture §4.1).
 *
 *   k11·τo · dθo/dt     = Δθo,ss(S) − (θo − θa)
 *   k22·τw · dΔθh1/dt   = k21·Δθhr·K^y − Δθh1
 *   (τo/k22)·dΔθh2/dt   = (k21−1)·Δθhr·K^y − Δθh2
 *   θh = θo + Δθh1 − Δθh2
 *   Δθo,ss(S) = Δθor,stage · [(1 + R·Ks²)/(1 + R)]^x,   Ks = S / S_stage
 *   K = S / S_ONAF  (winding gradient always referenced to the ONAF rating)
 *
 * Two-stage simplification [D]: only the oil equation (S_stage, τo, Δθor) follows the active
 * cooling stage. The winding-gradient terms always use K against the ONAF rating.
 *
 * Units: τ in config is in minutes; step() takes dtSec and converts to minutes in exactly one
 * place (`dtMin`). Pure: no I/O, no clock, no randomness.
 */
import type { TxConfig } from './config.js';

export type CoolingStage = 'onan' | 'onaf';

export interface OilStageParams {
  readonly tauOMin: number;
  readonly dThetaOrK: number;
  /**
   * Oil-side stage rating S_stage (MVA) when it differs from the nameplate rating. Used only by
   * the plant's COOLING_DEGRADATION (§5: S_stage,ONAF → 100 − 40·sev). The winding gradient
   * still uses K against the nameplate ONAF rating.
   */
  readonly ratingMva?: number;
}

export interface ThermalParams {
  readonly x: number;
  readonly y: number;
  readonly R: number;
  readonly k11: number;
  readonly k21: number;
  readonly k22: number;
  readonly tauWMin: number;
  /** Hot-spot-to-top-oil gradient at the ONAF rating. */
  readonly dThetaHrK: number;
  readonly stages: { readonly onan: OilStageParams; readonly onaf: OilStageParams };
  /** Stage ratings from the nameplate. `onaf` is also the reference for K. */
  readonly ratingMva: { readonly onan: number; readonly onaf: number };
  /** Per-unit base for loads given in pu (config.assumptions.puBaseMva). */
  readonly puBaseMva: number;
}

export interface ThermalState {
  readonly topOilC: number;
  readonly dThetaH1K: number;
  readonly dThetaH2K: number;
  readonly hotSpotC: number;
}

export interface ThermalInputs {
  readonly loadMva: number;
  readonly ambientC: number;
  readonly stage: CoolingStage;
}

/** Twin or plant parameter set from config, with stage ratings from the nameplate. */
export function thermalParams(cfg: TxConfig, side: 'twin' | 'plant'): ThermalParams {
  const t = cfg.thermal[side];
  return {
    x: t.x,
    y: t.y,
    R: t.R,
    k11: t.k11,
    k21: t.k21,
    k22: t.k22,
    tauWMin: t.tauWMin,
    dThetaHrK: t.dThetaHrK,
    stages: { onan: { ...t.stages.onan }, onaf: { ...t.stages.onaf } },
    ratingMva: {
      onan: cfg.assumptions.nameplate.ratingOnanMva,
      onaf: cfg.assumptions.nameplate.ratingOnafMva,
    },
    puBaseMva: cfg.assumptions.puBaseMva,
  };
}

/** Steady-state top-oil rise over ambient for the active stage. */
function topOilRiseSsK(p: ThermalParams, loadMva: number, stage: CoolingStage): number {
  const ks = loadMva / (p.stages[stage].ratingMva ?? p.ratingMva[stage]);
  return p.stages[stage].dThetaOrK * ((1 + p.R * ks * ks) / (1 + p.R)) ** p.x;
}

/** Δθhr · K^y, with K always against the ONAF rating. */
function windingGradientK(p: ThermalParams, loadMva: number): number {
  const k = loadMva / p.ratingMva.onaf;
  return p.dThetaHrK * k ** p.y;
}

function withHotSpot(topOilC: number, dThetaH1K: number, dThetaH2K: number): ThermalState {
  return { topOilC, dThetaH1K, dThetaH2K, hotSpotC: topOilC + dThetaH1K - dThetaH2K };
}

export function steadyState(
  p: ThermalParams,
  loadMva: number,
  ambientC: number,
  stage: CoolingStage,
): ThermalState {
  const g = windingGradientK(p, loadMva);
  return withHotSpot(ambientC + topOilRiseSsK(p, loadMva, stage), p.k21 * g, (p.k21 - 1) * g);
}

/** One explicit-Euler step of `dtSec` seconds. */
export function step(
  s: ThermalState,
  inputs: ThermalInputs,
  dtSec: number,
  p: ThermalParams,
): ThermalState {
  const dtMin = dtSec / 60;
  const { loadMva, ambientC, stage } = inputs;
  const tauOMin = p.stages[stage].tauOMin;
  const g = windingGradientK(p, loadMva);

  const dTopOil =
    (dtMin / (p.k11 * tauOMin)) * (topOilRiseSsK(p, loadMva, stage) - (s.topOilC - ambientC));
  const dH1 = (dtMin / (p.k22 * p.tauWMin)) * (p.k21 * g - s.dThetaH1K);
  const dH2 = (dtMin / (tauOMin / p.k22)) * ((p.k21 - 1) * g - s.dThetaH2K);

  return withHotSpot(s.topOilC + dTopOil, s.dThetaH1K + dH1, s.dThetaH2K + dH2);
}

export interface ThermalModelInputs {
  readonly loadMva: number;
  readonly ambientC: number;
  /** Commanded fan state from the edge frame: true → ONAF, false → ONAN. */
  readonly fanCmd: boolean;
}

export interface ThermalStepResult {
  readonly state: ThermalState;
  /**
   * Quality flag (§8): true when the inputs were non-finite and the previous state was held.
   * The caller logs it and sets the quality bit.
   */
  readonly held: boolean;
}

/** Placeholder returned by a held step before the model has ever been initialised. */
const UNINITIALISED: ThermalState = Object.freeze({
  topOilC: Number.NaN,
  dThetaH1K: Number.NaN,
  dThetaH2K: Number.NaN,
  hotSpotC: Number.NaN,
});

/**
 * Stateful twin model. Initialises at steady state on the first valid sample, selects the oil
 * stage from fan_cmd without resetting state, and holds state on non-finite inputs (§8).
 */
export class ThermalModel {
  readonly params: ThermalParams;
  #state: ThermalState | null = null;
  #stage: CoolingStage = 'onaf';

  constructor(params: ThermalParams, state?: ThermalState, stage?: CoolingStage) {
    this.params = params;
    if (state !== undefined) this.#state = state;
    if (stage !== undefined) this.#stage = stage;
  }

  get state(): ThermalState | null {
    return this.#state;
  }

  get stage(): CoolingStage {
    return this.#stage;
  }

  step(inputs: ThermalModelInputs, dtSec: number): ThermalStepResult {
    if (
      !Number.isFinite(inputs.loadMva) ||
      !Number.isFinite(inputs.ambientC) ||
      !Number.isFinite(dtSec)
    ) {
      return { state: this.#state ?? UNINITIALISED, held: true };
    }
    // Stage switch changes only which oil parameters the next step uses; state is kept.
    this.#stage = inputs.fanCmd ? 'onaf' : 'onan';
    const stepInputs: ThermalInputs = {
      loadMva: inputs.loadMva,
      ambientC: inputs.ambientC,
      stage: this.#stage,
    };
    this.#state =
      this.#state === null
        ? steadyState(this.params, inputs.loadMva, inputs.ambientC, this.#stage)
        : step(this.#state, stepInputs, dtSec, this.params);
    return { state: this.#state, held: false };
  }

  /** Independent copy, for forecasting without touching the live model. */
  clone(): ThermalModel {
    return new ThermalModel(this.params, this.#state ?? undefined, this.#stage);
  }
}
