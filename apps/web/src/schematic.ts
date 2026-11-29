/**
 * Schematic colouring (architecture §9.5 [revised 28 Nov]). Regions are coloured only when an
 * alarm that governs them is active (state <> 'NORMAL'); worst severity wins; info alerts are
 * neutral (ISA "alert"). LOAD.OVER only colours the load KPI border.
 */
import type { Severity } from '@twin/domain';
import type { AlarmJson } from './types.js';
import { RULE, RULE_PREFIX } from './ruleIds.js';

/** The fields the mapping reads: live AlarmJson and playback rows both satisfy it. */
type AlarmLike = Pick<AlarmJson, 'ruleId' | 'state' | 'severity'>;

export type RegionState = Exclude<Severity, 'info'> | null;
export type Region = 'windings' | 'oilTank' | 'radiators' | 'pdMarker' | 'foProbe';
export type RegionStates = Record<Region, RegionState>;

const RANK: Readonly<Record<string, number>> = { sensor: 1, warning: 2, alarm: 3, critical: 4 };
const THERMAL_ZONES = new Set(['T1', 'T2', 'T3']);

const isDgaDetect = (id: string): boolean =>
  id === RULE.dgaStatus || id.startsWith(RULE_PREFIX.dgaRate);

/** Regions governed by one rule, given the gated Duval zone. */
function regionsOf(ruleId: string, gatedZone: string | null): Region[] {
  if (ruleId === RULE.thermHs) return ['windings'];
  if (ruleId === RULE.coolResidual) return ['windings', 'radiators'];
  if (ruleId === RULE.thermTo || ruleId === RULE.dgaC2h2) return ['oilTank'];
  if (isDgaDetect(ruleId))
    return gatedZone !== null && THERMAL_ZONES.has(gatedZone)
      ? ['oilTank', 'windings']
      : ['oilTank'];
  if (ruleId === RULE.pdLevel) return ['pdMarker'];
  if (ruleId === RULE.sensorFo) return ['foProbe'];
  return [];
}

const worse = (a: RegionState, sev: Severity): RegionState => {
  const r = RANK[sev] ?? 0;
  if (r === 0) return a;
  return a === null || r > (RANK[a] ?? 0) ? (sev as RegionState) : a;
};

export function regionStates(alarms: readonly AlarmLike[], gatedZone: string | null): RegionStates {
  const out: RegionStates = {
    windings: null,
    oilTank: null,
    radiators: null,
    pdMarker: null,
    foProbe: null,
  };
  for (const al of alarms) {
    if (al.state === 'NORMAL') continue;
    for (const region of regionsOf(al.ruleId, gatedZone))
      out[region] = worse(out[region], al.severity);
  }
  return out;
}

/** The non-NORMAL alarms that govern one region (schematic tooltip; same mapping as above). */
export function alarmsForRegion<T extends AlarmLike>(
  alarms: readonly T[],
  region: Region,
  gatedZone: string | null,
): T[] {
  return alarms.filter(
    (al) => al.state !== 'NORMAL' && regionsOf(al.ruleId, gatedZone).includes(region),
  );
}

export function kpiLoadState(alarms: readonly AlarmLike[]): RegionState {
  let s: RegionState = null;
  for (const al of alarms)
    if (al.state !== 'NORMAL' && al.ruleId === RULE.loadOver) s = worse(s, al.severity);
  return s;
}

/** Saturated graphic colour (non-text) for a region state; neutral stroke when normal. */
export function statusToken(s: RegionState): string {
  switch (s) {
    case 'warning':
      return 'var(--warn)';
    case 'alarm':
    case 'critical':
      return 'var(--crit)';
    case 'sensor':
      return 'var(--offline)';
    default:
      return 'var(--border-strong)';
  }
}

/** Text-on-tint class suffix for badges: ok / warn / crit / off. */
export function tintOf(s: RegionState | 'ok'): 'ok' | 'warn' | 'crit' | 'off' {
  if (s === 'ok') return 'ok';
  if (s === 'warning') return 'warn';
  if (s === 'alarm' || s === 'critical') return 'crit';
  return 'off';
}
