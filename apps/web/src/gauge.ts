/** HI gauge geometry (architecture §9.5): 180° arc, 0 at the left, 100 at the right. */
import type { HiBand, TxConfig } from '@twin/domain';

export interface Geo {
  cx: number;
  cy: number;
  r: number;
}

const HI_MAX = 100;
const clamp = (v: number): number => Math.min(HI_MAX, Math.max(0, v));

export function gaugePoint(value: number, g: Geo): { x: number; y: number } {
  const theta = Math.PI * (1 - clamp(value) / HI_MAX);
  return { x: g.cx + g.r * Math.cos(theta), y: g.cy - g.r * Math.sin(theta) };
}

/** SVG path of the arc from `from` to `to` (clockwise over the top; never more than 180°). */
export function arcPath(from: number, to: number, g: Geo): string {
  const a = gaugePoint(from, g);
  const b = gaugePoint(to, g);
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} A ${g.r} ${g.r} 0 0 1 ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
}

/** Band boundaries from config (§4.7): Very Poor | Poor | Fair | Good | Very Good. */
export function bandTicks(hi: TxConfig['hi']): number[] {
  const b = hi.bands;
  return [b.veryPoorMax, b.poorMax, b.fairMax, b.goodMax];
}

export function bandToken(band: HiBand | null): string {
  switch (band) {
    case 'Very Good':
    case 'Good':
      return 'var(--ok)';
    case 'Fair':
      return 'var(--warn)';
    case 'Poor':
    case 'Very Poor':
      return 'var(--crit)';
    default:
      return 'var(--offline)';
  }
}

/** Text-on-tint pair for the band label. */
export function bandTint(band: HiBand | null): 'ok' | 'warn' | 'crit' | 'off' {
  const t = bandToken(band);
  return t === 'var(--ok)'
    ? 'ok'
    : t === 'var(--warn)'
      ? 'warn'
      : t === 'var(--crit)'
        ? 'crit'
        : 'off';
}
