/**
 * Threshold-line styles (architecture §9.5 [revised 28 Nov]; DECISIONS 28 Nov "P6 threshold
 * lines", user decision). Healthy: every line neutral grey, told apart by dash and weight only.
 * A line is coloured only while an ACTIVE instance of its rule has that rung's severity, so the
 * chart follows the alarm engine (on-delay, deadband), never a raw value-vs-limit comparison.
 * Colours are CSS custom-property names (canvas charts resolve them with cssVar).
 */
import type { AlarmJson } from './types.js';
import { NBSP } from './format.js';

type Rule = {
  readonly id: string;
  readonly unit: string;
  readonly ladder: readonly { readonly severity: string; readonly setpoint?: number | undefined }[];
  readonly standardRef: { readonly id: string; readonly confidence: string };
};

export interface LineStyle {
  value: number;
  severity: string;
  type: 'dotted' | 'dashed' | 'solid';
  width: number;
  color: string;
  labelColor: string;
  active: boolean;
  label: string;
}

export interface LineOptions {
  /** Multiply setpoints (PD: ratio × learned baseline in pC). */
  readonly scale?: number;
  readonly unit?: string;
  /** Label as a ratio ("ρ 2×") instead of "value unit". */
  readonly ratio?: boolean;
}

const NEUTRAL = '--text-muted';
const NEUTRAL_STYLE: Readonly<Record<string, { type: LineStyle['type']; width: number }>> = {
  info: { type: 'dotted', width: 1 },
  warning: { type: 'dashed', width: 1 },
  alarm: { type: 'solid', width: 1 },
  critical: { type: 'solid', width: 2 },
};
const ACTIVE_COLOR: Readonly<Record<string, { color: string; label: string }>> = {
  warning: { color: '--warn', label: '--warn-fg' },
  alarm: { color: '--crit', label: '--crit-fg' },
  critical: { color: '--crit', label: '--crit-fg' },
};
const CONF: Readonly<Record<string, string>> = { check: '[C]', design: '[D]', verified: '[V]' };
const UNIT: Readonly<Record<string, string>> = { degC: '°C' };

const isActive = (a: Pick<AlarmJson, 'state'>): boolean =>
  a.state === 'ACTIVE_UNACK' || a.state === 'ACTIVE_ACK';

export function thresholdStyles(
  rule: Rule,
  alarms: readonly Pick<AlarmJson, 'ruleId' | 'state' | 'severity'>[],
  opts: LineOptions = {},
): LineStyle[] {
  const current = alarms.find((a) => a.ruleId === rule.id && isActive(a))?.severity ?? null;
  const unit = opts.unit ?? UNIT[rule.unit] ?? rule.unit;
  const src = `${rule.standardRef.id} ${CONF[rule.standardRef.confidence] ?? ''}`.trim();
  return rule.ladder.flatMap((rung) => {
    const sp = rung.setpoint;
    if (sp === undefined) return [];
    const base = NEUTRAL_STYLE[rung.severity] ?? { type: 'solid' as const, width: 1 };
    const hit =
      current !== null && current === rung.severity ? ACTIVE_COLOR[rung.severity] : undefined;
    const label = opts.ratio === true ? `ρ ${sp}× · ${src}` : `${sp}${NBSP}${unit} · ${src}`;
    const line: LineStyle = {
      value: sp * (opts.scale ?? 1),
      severity: rung.severity,
      type: base.type,
      width: base.width,
      color: hit?.color ?? NEUTRAL,
      labelColor: hit?.label ?? NEUTRAL,
      active: hit !== undefined,
      label,
    };
    return [line];
  });
}
