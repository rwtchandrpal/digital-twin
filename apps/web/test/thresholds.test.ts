/**
 * Threshold-line styles (architecture §9.5 [revised 28 Nov]; DECISIONS 28 Nov "P6 threshold
 * lines"). Pure function (rule, activeAlarms) → one style per ladder rung.
 *
 * Expected behaviour:
 *  - Neutral (healthy) styles tell rungs apart by line style and weight, never hue:
 *    info 98 grey dotted (never coloured), warning 110 grey dashed, alarm 120 grey solid,
 *    critical 140 grey solid and thicker. Labels `--text-muted`, "value °C · source [C]".
 *  - Colour comes only from the CURRENT severity of an ACTIVE instance of the rule
 *    (ACTIVE_UNACK / ACTIVE_ACK): warning → 110 `--warn`, alarm → 120 `--crit`,
 *    critical → 140 `--crit`, label in the matching `-fg`. Every other rung stays grey.
 *  - Driven by the alarm, never by the measured value: no active alarm → all grey, whatever
 *    the hot spot reads (on-delay still running). RTN_UNACK / NORMAL → grey.
 *  - Same rule for PD.LEVEL (2× warning dashed, 5× alarm solid).
 */
import { describe, expect, it } from 'vitest';
import { thresholdStyles } from '../src/thresholds.js';
import type { AlarmJson } from '../src/types.js';
import { config } from './support.js';

const rules = config().alarms.rules;
const HS = rules.find((r) => r.id === 'THERM.HS');
const PD = rules.find((r) => r.id === 'PD.LEVEL');
if (HS === undefined || PD === undefined) throw new Error('rules missing');

function a(
  ruleId: string,
  severity: AlarmJson['severity'],
  state: AlarmJson['state'] = 'ACTIVE_UNACK',
): AlarmJson {
  return {
    id: 1,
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

const NEUTRAL_HS = [
  {
    value: 98,
    type: 'dotted',
    width: 1,
    color: '--text-muted',
    labelColor: '--text-muted',
    active: false,
  },
  {
    value: 110,
    type: 'dashed',
    width: 1,
    color: '--text-muted',
    labelColor: '--text-muted',
    active: false,
  },
  {
    value: 120,
    type: 'solid',
    width: 1,
    color: '--text-muted',
    labelColor: '--text-muted',
    active: false,
  },
  {
    value: 140,
    type: 'solid',
    width: 2,
    color: '--text-muted',
    labelColor: '--text-muted',
    active: false,
  },
];
const pick = (s: ReturnType<typeof thresholdStyles>) =>
  s.map(({ value, type, width, color, labelColor, active }) => ({
    value,
    type,
    width,
    color,
    labelColor,
    active,
  }));

describe('THERM.HS lines', () => {
  it('no active alarms → every line neutral, styles differ by dash and weight', () => {
    expect(pick(thresholdStyles(HS, []))).toEqual(NEUTRAL_HS);
  });

  it('labels carry value, unit and source with confidence', () => {
    expect(thresholdStyles(HS, []).map((s) => s.label)).toEqual([
      '98 °C · IEC 60076-7 [C]',
      '110 °C · IEC 60076-7 [C]',
      '120 °C · IEC 60076-7 [C]',
      '140 °C · IEC 60076-7 [C]',
    ]);
  });

  it('warning colours only the 110 line', () => {
    const s = pick(thresholdStyles(HS, [a('THERM.HS', 'warning')]));
    expect(s).toEqual([
      NEUTRAL_HS[0],
      { ...NEUTRAL_HS[1], color: '--warn', labelColor: '--warn-fg', active: true },
      NEUTRAL_HS[2],
      NEUTRAL_HS[3],
    ]);
  });

  it('escalation to alarm moves the colour to 120; 110 back to grey', () => {
    const s = pick(thresholdStyles(HS, [a('THERM.HS', 'alarm', 'ACTIVE_ACK')]));
    expect(s).toEqual([
      NEUTRAL_HS[0],
      NEUTRAL_HS[1],
      { ...NEUTRAL_HS[2], color: '--crit', labelColor: '--crit-fg', active: true },
      NEUTRAL_HS[3],
    ]);
  });

  it('critical colours only 140', () => {
    const s = pick(thresholdStyles(HS, [a('THERM.HS', 'critical')]));
    expect(s.filter((x) => x.active).map((x) => [x.value, x.color])).toEqual([[140, '--crit']]);
  });

  it('info (98 reference) is never coloured', () => {
    expect(pick(thresholdStyles(HS, [a('THERM.HS', 'info')]))).toEqual(NEUTRAL_HS);
  });

  it('returned to normal (RTN_UNACK) or cleared (NORMAL) → grey', () => {
    expect(pick(thresholdStyles(HS, [a('THERM.HS', 'alarm', 'RTN_UNACK')]))).toEqual(NEUTRAL_HS);
    expect(pick(thresholdStyles(HS, [a('THERM.HS', 'alarm', 'NORMAL')]))).toEqual(NEUTRAL_HS);
  });

  it('other rules do not colour THERM.HS lines (value above 120, on-delay still running)', () => {
    // The function takes no measured value: with no active THERM.HS instance, the lines stay grey
    // even while the hot spot reads above 120 °C during the 5-min on-delay.
    expect(
      pick(thresholdStyles(HS, [a('THERM.TO', 'alarm'), a('COOL.RESIDUAL', 'alarm')])),
    ).toEqual(NEUTRAL_HS);
  });
});

describe('PD.LEVEL lines (scaled by the learned baseline)', () => {
  it('neutral: 2× dashed, 5× solid; values = ratio × baseline', () => {
    const s = thresholdStyles(PD, [], { scale: 20, unit: 'pC', ratio: true });
    expect(s.map((x) => [x.value, x.type, x.color])).toEqual([
      [40, 'dashed', '--text-muted'],
      [100, 'solid', '--text-muted'],
    ]);
    expect(s[0]?.label).toBe('ρ 2× · TX-01 design [D]');
  });

  it('PD.LEVEL warning colours only 2×; alarm only 5×', () => {
    const w = thresholdStyles(PD, [a('PD.LEVEL', 'warning')], {
      scale: 20,
      unit: 'pC',
      ratio: true,
    });
    expect(w.map((x) => x.color)).toEqual(['--warn', '--text-muted']);
    const al = thresholdStyles(PD, [a('PD.LEVEL', 'alarm')], {
      scale: 20,
      unit: 'pC',
      ratio: true,
    });
    expect(al.map((x) => x.color)).toEqual(['--text-muted', '--crit']);
  });
});
