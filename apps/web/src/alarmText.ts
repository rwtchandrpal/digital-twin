/**
 * Alarm copy hygiene (HMI Pass 2, DECISIONS 29 Nov). Display-only: the stored explanation and
 * the rule catalogue are unchanged; the web rewrites engineering shorthand for operators.
 *  - `degC` → `°C`, `<=` → `≤`, `>=` → `≥`.
 *  - A summary with no "number + unit" gets the alarm's value appended, with the rule limit when
 *    the web knows it (DGA.C2H2's thresholds come from config dga.c2h2Rule, not the ladder).
 */
import { NBSP } from './format.js';

export function cleanCopy(s: string): string {
  return s
    .replace(/\bdegC\b/g, '°C')
    .replace(/<=/g, '≤')
    .replace(/>=/g, '≥');
}

const VALUE_WITH_UNIT = /\d+(?:\.\d+)?\s?(?:ppm|°C|degC|K|pu|pC|%|×|status)/;

/** True when the text already states a value with its unit. */
export const hasValue = (s: string): boolean => VALUE_WITH_UNIT.test(s);

/** "27.8 ppm (> 3 ppm critical or ≥ 1 ppm step)" for DGA.C2H2. */
export function c2h2Clause(
  valuePpm: number,
  rule: { absoluteAbovePpm: number; consecutiveRisePpm: number },
): string {
  return `${valuePpm.toFixed(1)}${NBSP}ppm (> ${rule.absoluteAbovePpm}${NBSP}ppm critical or ≥ ${rule.consecutiveRisePpm}${NBSP}ppm step)`;
}
