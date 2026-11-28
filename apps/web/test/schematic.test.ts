/**
 * Schematic colouring as a pure function (architecture §9.5 [revised 28 Nov]; DECISIONS 28 Nov
 * P6 "Schematic mapping").
 *
 * Expected mapping:
 *  - windings ← THERM.HS, COOL.RESIDUAL, and DGA thermal = DGA.STATUS / DGA.RATE.* while the gated
 *    Duval zone is T1/T2/T3
 *  - oilTank ← THERM.TO, DGA.STATUS, DGA.RATE.*, DGA.C2H2
 *  - radiators ← COOL.RESIDUAL
 *  - pdMarker ← PD.LEVEL
 *  - foProbe ← SENSOR.hotspot_fo_c
 *  - worst severity wins (critical > alarm > warning > sensor); info is an ISA alert → neutral;
 *    active = state <> 'NORMAL'
 *  - LOAD.OVER colours no region, only the load KPI border
 *  - no active alarms → every region neutral (null)
 */
import { describe, expect, it } from 'vitest';
import { kpiLoadState, regionStates, statusToken } from '../src/schematic.js';
import type { AlarmJson } from '../src/types.js';

let nextId = 1;
function a(
  ruleId: string,
  severity: AlarmJson['severity'],
  state: AlarmJson['state'] = 'ACTIVE_UNACK',
): AlarmJson {
  return {
    id: nextId++,
    ruleId,
    state,
    severity,
    raisedAt: 0,
    ackedAt: null,
    ackedBy: null,
    clearedAt: null,
    peakValue: null,
    lastValue: null,
    count: 1,
    retrospective: false,
    explanation: null,
  };
}

const NEUTRAL = { windings: null, oilTank: null, radiators: null, pdMarker: null, foProbe: null };

describe('regionStates', () => {
  it('no active alarms → every region neutral', () => {
    expect(regionStates([], null)).toEqual(NEUTRAL);
    expect(regionStates([], 'T3')).toEqual(NEUTRAL);
  });

  it('NORMAL instances and info alerts do not colour', () => {
    expect(regionStates([a('THERM.HS', 'alarm', 'NORMAL'), a('THERM.HS', 'info')], null)).toEqual(
      NEUTRAL,
    );
  });

  it('THERM.HS → windings only', () => {
    expect(regionStates([a('THERM.HS', 'warning')], null)).toEqual({
      ...NEUTRAL,
      windings: 'warning',
    });
  });

  it('COOL.RESIDUAL → windings and radiators', () => {
    expect(regionStates([a('COOL.RESIDUAL', 'alarm')], null)).toEqual({
      ...NEUTRAL,
      windings: 'alarm',
      radiators: 'alarm',
    });
  });

  it('THERM.TO → oil/tank', () => {
    expect(regionStates([a('THERM.TO', 'critical')], null)).toEqual({
      ...NEUTRAL,
      oilTank: 'critical',
    });
  });

  it('DGA.STATUS → oil/tank; plus windings only when the gated zone is thermal', () => {
    const al = [a('DGA.STATUS', 'warning')];
    expect(regionStates(al, null)).toEqual({ ...NEUTRAL, oilTank: 'warning' });
    expect(regionStates(al, 'D1')).toEqual({ ...NEUTRAL, oilTank: 'warning' });
    for (const z of ['T1', 'T2', 'T3'])
      expect(regionStates(al, z)).toEqual({ ...NEUTRAL, oilTank: 'warning', windings: 'warning' });
  });

  it('DGA.RATE.<gas> behaves like DGA.STATUS; DGA.C2H2 → oil/tank only', () => {
    expect(regionStates([a('DGA.RATE.c2h4', 'warning')], 'T2')).toEqual({
      ...NEUTRAL,
      oilTank: 'warning',
      windings: 'warning',
    });
    expect(regionStates([a('DGA.C2H2', 'critical')], 'T3')).toEqual({
      ...NEUTRAL,
      oilTank: 'critical',
    });
  });

  it('PD.LEVEL → PD marker; SENSOR.hotspot_fo_c → FO probe', () => {
    expect(regionStates([a('PD.LEVEL', 'warning')], null)).toEqual({
      ...NEUTRAL,
      pdMarker: 'warning',
    });
    expect(regionStates([a('SENSOR.hotspot_fo_c', 'sensor')], null)).toEqual({
      ...NEUTRAL,
      foProbe: 'sensor',
    });
    expect(regionStates([a('SENSOR.top_oil_c', 'sensor')], null)).toEqual(NEUTRAL);
  });

  it('worst severity wins per region', () => {
    const al = [a('THERM.HS', 'warning'), a('COOL.RESIDUAL', 'alarm'), a('DGA.STATUS', 'critical')];
    expect(regionStates(al, 'T2')).toEqual({
      ...NEUTRAL,
      windings: 'critical',
      radiators: 'alarm',
      oilTank: 'critical',
    });
  });

  it('LOAD.OVER colours no region', () => {
    expect(regionStates([a('LOAD.OVER', 'alarm')], null)).toEqual(NEUTRAL);
  });
});

describe('kpiLoadState and statusToken', () => {
  it('LOAD.OVER alarm → load KPI border state; info → none', () => {
    expect(kpiLoadState([a('LOAD.OVER', 'alarm')])).toBe('alarm');
    expect(kpiLoadState([a('LOAD.OVER', 'info')])).toBeNull();
    expect(kpiLoadState([])).toBeNull();
  });
  it('severity → saturated graphic token', () => {
    expect(statusToken('warning')).toBe('var(--warn)');
    expect(statusToken('alarm')).toBe('var(--crit)');
    expect(statusToken('critical')).toBe('var(--crit)');
    expect(statusToken('sensor')).toBe('var(--offline)');
    expect(statusToken(null)).toBe('var(--border-strong)');
  });
});
