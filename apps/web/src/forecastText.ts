/**
 * Hot-spot forecast readout (architecture §4.3 forecast, §9.5 hot-spot chart; HMI Pass 2,
 * DECISIONS 29 Nov). The forecast contract gives minutes to 110 / 120 / 140 °C (null = not
 * reached within the horizon). When the hot spot is already above a limit, the readout says so
 * instead of "no limit crossing", and lists only the higher limits.
 */
import type { ForecastJson } from './types.js';
import { fmtDurationMin, NBSP } from './format.js';

const LIMITS: readonly { c: number; key: keyof ForecastJson }[] = [
  { c: 110, key: 'to110Min' },
  { c: 120, key: 'to120Min' },
  { c: 140, key: 'to140Min' },
];

const deg = (c: number): string => `${c}${NBSP}°C`;

export function forecastText(fc: ForecastJson, nowC: number | null, horizonH: number): string {
  const head = 'Forecast at current load: ';
  const isAbove = (l: (typeof LIMITS)[number]): boolean =>
    (nowC !== null && Number.isFinite(nowC) && nowC > l.c) || fc[l.key] === 0;
  const above = LIMITS.filter(isAbove);
  const rest = LIMITS.filter((l) => !isAbove(l));
  const top = above.at(-1);

  if (top === undefined) {
    if (rest.every((l) => fc[l.key] === null))
      return `${head}no limit crossing within ${horizonH}${NBSP}h`;
    return head + rest.map((l) => `${deg(l.c)} in ${fmtDurationMin(fc[l.key])}`).join(' · ');
  }
  const parts = [`above ${deg(top.c)} now`];
  for (const l of rest)
    if (fc[l.key] !== null) parts.push(`${deg(l.c)} in ${fmtDurationMin(fc[l.key])}`);
  const unreached = rest.filter((l) => fc[l.key] === null);
  if (unreached.length > 0)
    parts.push(
      `${unreached.map((l) => deg(l.c)).join(', ')} not reached within ${horizonH}${NBSP}h`,
    );
  return head + parts.join(' · ');
}
