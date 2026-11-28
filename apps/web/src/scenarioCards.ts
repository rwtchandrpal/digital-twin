/**
 * Simulator drawer scenario cards (architecture §5, §6.4 POST /sim/scenarios; DECISIONS 28 Nov
 * "P4 simulator conventions" severity meaning, "P7 spec decisions" 8).
 * Ranges and defaults come from GET /asset config (sim.scenarios); only the config key per
 * type and the unit label live here (labels, not physics values). OVERLOAD's duration is set in
 * hours (config durationH) and sent as durationMin: the one conversion point.
 */
import type { TxConfig } from '@twin/domain';

const MIN_PER_H = 60;
/** The outage demo speed (§5: at ×3600 a 20-min outage never goes stale). */
const OUTAGE_DEMO_SPEED = 60;

export type ScenarioType =
  'OVERLOAD' | 'COOLING_DEGRADATION' | 'THERMAL_FAULT' | 'ARCING' | 'PD_ACTIVITY' | 'SENSOR_STUCK';

interface Range3 {
  min: number;
  max: number;
  default: number;
}

export interface ScenarioSpec {
  type: ScenarioType;
  title: string;
  /** What the twin should show (§5 "expected twin response", abridged). */
  hint: string;
  param: (Range3 & { label: string; unit: string; step: number }) | null;
  durationH: Range3 | null;
}

export function scenarioSpecs(cfg: TxConfig): ScenarioSpec[] {
  const sc = cfg.sim.scenarios;
  return [
    {
      type: 'OVERLOAD',
      title: 'Overload',
      hint: 'THERM.HS, LOAD.OVER, LoL step, derate recommendation',
      param: { ...sc.OVERLOAD.loadPu, label: 'Load', unit: 'pu', step: 0.05 },
      durationH: { ...sc.OVERLOAD.durationH },
    },
    {
      type: 'COOLING_DEGRADATION',
      title: 'Cooling degradation',
      hint: 'COOL.RESIDUAL ~45 min after onset at 85 MVA',
      param: { ...sc.COOLING_DEGRADATION.severity, label: 'Severity', unit: '', step: 0.05 },
      durationH: null,
    },
    {
      type: 'THERMAL_FAULT',
      title: 'Thermal fault (DGA)',
      hint: 'DGA rates → Status 2 → 3; Duval T1 → T2 → T3 over days',
      param: {
        ...sc.THERMAL_FAULT.totalRatePpmPerDay,
        label: 'Gas rate',
        unit: 'ppm/day',
        step: 1,
      },
      durationH: null,
    },
    {
      type: 'ARCING',
      title: 'Arcing',
      hint: 'DGA.C2H2 critical at the first sample; Duval D2 at +2 h',
      param: { ...sc.ARCING.c2h2AddPpm, label: 'C₂H₂ added', unit: 'ppm', step: 1 },
      durationH: null,
    },
    {
      type: 'PD_ACTIVITY',
      title: 'Partial discharge',
      hint: 'PD.LEVEL warning → alarm; H₂ corroboration',
      param: { ...sc.PD_ACTIVITY.medianMultiplier, label: 'PD multiplier', unit: '×', step: 0.5 },
      durationH: null,
    },
    {
      type: 'SENSOR_STUCK',
      title: 'FO sensor stuck',
      hint: 'SENSOR.hotspot_fo_c (slate), model fallback, HI restricted, no asset alarm',
      param: null,
      durationH: null,
    },
  ];
}

export type ScenarioBody = { type: ScenarioType; severity?: number; durationMin?: number };

const inRange = (v: number, r: Range3): boolean => Number.isFinite(v) && v >= r.min && v <= r.max;

export function scenarioBody(
  spec: ScenarioSpec,
  severity: number | null,
  durationH?: number,
): { ok: true; body: ScenarioBody } | { ok: false; error: string } {
  const body: ScenarioBody = { type: spec.type };
  if (spec.param !== null) {
    const p = spec.param;
    if (severity === null || !inRange(severity, p))
      return {
        ok: false,
        error: `${p.label} must be ${p.min}–${p.max}${p.unit ? ` ${p.unit}` : ''}`,
      };
    body.severity = severity;
  }
  if (spec.durationH !== null && durationH !== undefined) {
    if (!inRange(durationH, spec.durationH))
      return { ok: false, error: `Duration must be ${spec.durationH.min}–${spec.durationH.max} h` };
    body.durationMin = durationH * MIN_PER_H;
  }
  return { ok: true, body };
}

export function outageWarning(speed: number): string | null {
  return speed === OUTAGE_DEMO_SPEED
    ? null
    : `Run the outage demo at ×${OUTAGE_DEMO_SPEED}: at other speeds the outage does not show COMMS.STALE as intended (at ×3600 a 20-min outage is shorter than the stale threshold).`;
}
