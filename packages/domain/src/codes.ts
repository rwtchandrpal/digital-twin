/**
 * Reason-code catalogue (architecture §4.7 "findings" codes, §4.8 explanation codes).
 * One entry per alarm-rule template in config, plus the HI factor findings. Context-dependent
 * overrides (cooling suspect, Duval zone, paper, PD confirmed by H₂) live in the functions.
 * Reviewed with the P3 tests (DECISIONS 28 Nov).
 */
import type { DgaStatus } from './dga.js';
import type { DuvalZone } from './duval.js';

export type RecoveryClass = 'surveillance' | 'slowing' | 'restorative' | 'replacement';

export interface Codes {
  readonly diagnostic: string;
  readonly cause: string;
  readonly failureAtRisk: string;
  readonly remedial: string;
  readonly recoveryClass: RecoveryClass;
}

const c = (
  diagnostic: string,
  cause: string,
  failureAtRisk: string,
  remedial: string,
  recoveryClass: RecoveryClass,
): Codes => Object.freeze({ diagnostic, cause, failureAtRisk, remedial, recoveryClass });

/** Base codes per config rule id (templates as written in config). */
export const RULE_CODES: Readonly<Record<string, Codes>> = Object.freeze({
  'THERM.HS': c('THERM.HS_HIGH', 'OVERLOAD', 'WINDING_INSULATION', 'REDUCE_LOAD', 'slowing'),
  'THERM.TO': c('THERM.TO_HIGH', 'OVERLOAD', 'WINDING_INSULATION', 'INSPECT_COOLING', 'slowing'),
  'LOAD.OVER': c('LOAD.OVER', 'OVERLOAD', 'WINDING_INSULATION', 'REDUCE_LOAD', 'slowing'),
  'COOL.RESIDUAL': c(
    'COOL.RESIDUAL',
    'COOLING_DEGRADED',
    'WINDING_INSULATION',
    'INSPECT_COOLING',
    'restorative',
  ),
  'DGA.STATUS': c(
    'DGA.STATUS',
    'GAS_ABNORMAL',
    'CORE_OR_CONNECTIONS',
    'CONFIRM_LAB_DGA',
    'slowing',
  ),
  'DGA.RATE.<gas>': c(
    'DGA.RATE',
    'GAS_RISING',
    'CORE_OR_CONNECTIONS',
    'INCREASE_DGA_RATE',
    'surveillance',
  ),
  'DGA.C2H2': c('DGA.C2H2', 'ARCING', 'MAJOR_INSULATION', 'PLAN_OUTAGE', 'restorative'),
  'PD.LEVEL': c(
    'PD.ELEVATED',
    'DIELECTRIC_ACTIVITY_SUSPECTED',
    'MAJOR_INSULATION',
    'CONFIRM_PD_SOURCE',
    'surveillance',
  ),
  'COMMS.STALE.<device>': c('COMMS.STALE', 'COMMS_LOSS', 'NONE', 'CHECK_COMMS', 'surveillance'),
  'SENSOR.<channel>': c('SENSOR.FAULT', 'SENSOR_FAULT', 'NONE', 'INSPECT_SENSOR', 'restorative'),
});

/** Cause per Duval zone (IEC 60599 fault types). */
const ZONE_CAUSE: Readonly<Record<DuvalZone, string>> = Object.freeze({
  PD: 'DIELECTRIC_ACTIVITY',
  T1: 'THERMAL_FAULT_LT300C',
  T2: 'THERMAL_FAULT_300_700C',
  T3: 'THERMAL_FAULT_GT700C',
  D1: 'DISCHARGE_LOW_ENERGY',
  D2: 'DISCHARGE_HIGH_ENERGY',
  DT: 'THERMAL_AND_ELECTRICAL',
});

/** DGA codes from status, gated Duval zone and paper involvement. */
export function dgaCodes(status: DgaStatus, zone: DuvalZone | null, paperInvolved: boolean): Codes {
  const discharge = zone === 'D1' || zone === 'D2' || zone === 'PD';
  const failureAtRisk = paperInvolved
    ? 'WINDING_INSULATION'
    : discharge
      ? 'MAJOR_INSULATION'
      : 'CORE_OR_CONNECTIONS';
  const severe = status === 3 && zone === 'D2';
  return c(
    zone === null ? `DGA.STATUS_${status}` : `DGA.${zone}`,
    paperInvolved ? 'PAPER_INVOLVED' : zone === null ? 'GAS_ABNORMAL' : ZONE_CAUSE[zone],
    failureAtRisk,
    severe ? 'PLAN_OUTAGE' : status === 3 ? 'CONFIRM_LAB_DGA' : 'INCREASE_DGA_RATE',
    severe ? 'restorative' : status === 3 ? 'slowing' : 'surveillance',
  );
}

/** Thermal codes: COOLING_DEGRADED replaces OVERLOAD while COOL.RESIDUAL is active. */
export function thermalCodes(base: Codes, coolingSuspect: boolean): Codes {
  return coolingSuspect
    ? c(
        base.diagnostic,
        'COOLING_DEGRADED',
        base.failureAtRisk,
        'INSPECT_COOLING',
        base.recoveryClass,
      )
    : base;
}

/** PD codes: DIELECTRIC_ACTIVITY once the H₂ trend confirms the PD. */
export function pdCodes(confirmedByH2: boolean): Codes {
  const base = RULE_CODES['PD.LEVEL'] as Codes;
  return confirmedByH2
    ? c(base.diagnostic, 'DIELECTRIC_ACTIVITY', base.failureAtRisk, base.remedial, 'slowing')
    : base;
}

export const LIFE_CODES: Codes = c(
  'LIFE.CONSUMED',
  'INSULATION_AGEING',
  'WINDING_INSULATION',
  'PLAN_OUTAGE',
  'replacement',
);
export const LOAD_HISTORY_CODES: Codes = c(
  'LOAD.HISTORY',
  'OVERLOAD',
  'WINDING_INSULATION',
  'REDUCE_LOAD',
  'slowing',
);
