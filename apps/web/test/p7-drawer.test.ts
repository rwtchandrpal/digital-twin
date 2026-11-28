/**
 * P7 simulator drawer and keyboard logic (architecture §5, §6.4 /sim/*, §9.5 Simulator drawer,
 * §9.6; DECISIONS 28 Nov "P7 spec decisions" 8, A1).
 *
 * Expected values (config/tx-01.json sim.scenarios, read through GET /asset, never copied):
 *  - OVERLOAD: loadPu 1.2–1.5, default 1.4, unit pu; durationH 2–6, default 3 → durationMin 180.
 *  - COOLING_DEGRADATION: severity 0.5–1.0, default 1.0 (unitless severity).
 *  - THERMAL_FAULT: totalRatePpmPerDay 15–20, default 20, ppm/day.
 *  - ARCING: c2h2AddPpm 10–50, default 30, ppm.
 *  - PD_ACTIVITY: medianMultiplier 2–10, default 5, ×.
 *  - SENSOR_STUCK: no severity → body { type } only.
 *  - Out-of-range severity → an error message naming the range; the body is not built.
 *  - Outage: a warning while speed ≠ 60 (at ×3600 a 20-min outage never goes stale); none at ×60.
 *  - Keyboard map (A1): `Esc` with the confirm popover open → closePopover only; else, in a
 *    text-entry field (input other than range/checkbox/radio/button, textarea, select,
 *    contenteditable) → nothing; else drawer open → closeDrawer. `L`/`l` in playback →
 *    returnLive, never in a text-entry field, never with Ctrl/Meta/Alt, nothing in live mode.
 */
import { describe, expect, it } from 'vitest';
import { outageWarning, scenarioBody, scenarioSpecs } from '../src/scenarioCards.js';
import { keyAction, type KeyCtx, type KeyEventLike } from '../src/keymap.js';
import { config } from './support.js';

describe('scenarioSpecs from config', () => {
  const specs = scenarioSpecs(config());
  const by = (t: string) => {
    const s = specs.find((x) => x.type === t);
    if (s === undefined) throw new Error(t);
    return s;
  };

  it('ranges, defaults and units per type', () => {
    expect(specs.map((s) => s.type)).toEqual([
      'OVERLOAD',
      'COOLING_DEGRADATION',
      'THERMAL_FAULT',
      'ARCING',
      'PD_ACTIVITY',
      'SENSOR_STUCK',
    ]);
    expect(by('OVERLOAD').param).toMatchObject({ min: 1.2, max: 1.5, default: 1.4, unit: 'pu' });
    expect(by('OVERLOAD').durationH).toEqual({ min: 2, max: 6, default: 3 });
    expect(by('COOLING_DEGRADATION').param).toMatchObject({ min: 0.5, max: 1, default: 1 });
    expect(by('THERMAL_FAULT').param).toMatchObject({
      min: 15,
      max: 20,
      default: 20,
      unit: 'ppm/day',
    });
    expect(by('ARCING').param).toMatchObject({ min: 10, max: 50, default: 30, unit: 'ppm' });
    expect(by('PD_ACTIVITY').param).toMatchObject({ min: 2, max: 10, default: 5, unit: '×' });
    expect(by('SENSOR_STUCK').param).toBeNull();
  });

  it('request bodies: durationH → durationMin once; no severity for SENSOR_STUCK', () => {
    expect(scenarioBody(by('OVERLOAD'), 1.4, 3)).toEqual({
      ok: true,
      body: { type: 'OVERLOAD', severity: 1.4, durationMin: 180 },
    });
    expect(scenarioBody(by('THERMAL_FAULT'), 20)).toEqual({
      ok: true,
      body: { type: 'THERMAL_FAULT', severity: 20 },
    });
    expect(scenarioBody(by('SENSOR_STUCK'), null)).toEqual({
      ok: true,
      body: { type: 'SENSOR_STUCK' },
    });
  });

  it('out-of-range severity or duration → error, no body', () => {
    const r = scenarioBody(by('ARCING'), 60);
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error).toContain('10');
    expect(r.ok ? '' : r.error).toContain('50');
    expect(scenarioBody(by('OVERLOAD'), 1.4, 7).ok).toBe(false);
    expect(scenarioBody(by('OVERLOAD'), Number.NaN).ok).toBe(false);
  });

  it('outage warning unless ×60', () => {
    expect(outageWarning(60)).toBeNull();
    expect(outageWarning(3600)).toMatch(/×60/);
    expect(outageWarning(1)).toMatch(/×60/);
  });
});

describe('keyAction', () => {
  const body = { tagName: 'BODY' };
  const ev = (key: string, target: KeyEventLike['target'] = body, mods = {}): KeyEventLike => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    target,
    ...mods,
  });
  const ctx = (o: Partial<KeyCtx> = {}): KeyCtx => ({
    popoverOpen: false,
    drawerOpen: false,
    mode: 'live',
    ...o,
  });

  it('Esc: popover first, then drawer; nothing in text-entry fields', () => {
    expect(keyAction(ev('Escape'), ctx({ popoverOpen: true, drawerOpen: true }))).toBe(
      'closePopover',
    );
    expect(keyAction(ev('Escape'), ctx({ drawerOpen: true }))).toBe('closeDrawer');
    expect(keyAction(ev('Escape'), ctx())).toBeNull();
    expect(
      keyAction(ev('Escape', { tagName: 'INPUT', type: 'number' }), ctx({ drawerOpen: true })),
    ).toBeNull();
    expect(
      keyAction(
        ev('Escape', { tagName: 'INPUT', type: 'datetime-local' }),
        ctx({ drawerOpen: true }),
      ),
    ).toBeNull();
    expect(keyAction(ev('Escape', { tagName: 'SELECT' }), ctx({ drawerOpen: true }))).toBeNull();
    expect(keyAction(ev('Escape', { tagName: 'TEXTAREA' }), ctx({ drawerOpen: true }))).toBeNull();
    expect(
      keyAction(
        ev('Escape', { tagName: 'DIV', isContentEditable: true }),
        ctx({ drawerOpen: true }),
      ),
    ).toBeNull();
    expect(
      keyAction(ev('Escape', { tagName: 'INPUT', type: 'range' }), ctx({ drawerOpen: true })),
    ).toBe('closeDrawer');
    expect(keyAction(ev('Escape', { tagName: 'BUTTON' }), ctx({ drawerOpen: true }))).toBe(
      'closeDrawer',
    );
  });

  it('L: playback only, not in text entry, not with modifiers', () => {
    expect(keyAction(ev('l'), ctx({ mode: 'playback' }))).toBe('returnLive');
    expect(keyAction(ev('L'), ctx({ mode: 'playback' }))).toBe('returnLive');
    expect(keyAction(ev('l'), ctx())).toBeNull();
    expect(
      keyAction(ev('l', { tagName: 'INPUT', type: 'text' }), ctx({ mode: 'playback' })),
    ).toBeNull();
    expect(keyAction(ev('l', { tagName: 'INPUT' }), ctx({ mode: 'playback' }))).toBeNull();
    expect(keyAction(ev('l', { tagName: 'INPUT', type: 'range' }), ctx({ mode: 'playback' }))).toBe(
      'returnLive',
    );
    expect(keyAction(ev('l', body, { ctrlKey: true }), ctx({ mode: 'playback' }))).toBeNull();
    expect(keyAction(ev('l', body, { metaKey: true }), ctx({ mode: 'playback' }))).toBeNull();
    expect(keyAction(ev('l', body, { altKey: true }), ctx({ mode: 'playback' }))).toBeNull();
    expect(keyAction(ev('x'), ctx({ mode: 'playback' }))).toBeNull();
  });
});
