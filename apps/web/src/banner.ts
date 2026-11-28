/**
 * Playback banner counter (architecture §9.5 Playback; DECISIONS 28 Nov "P7 spec decisions" 2,
 * user decision: per transition). A live `alarm` event counts when it is a new instance (a
 * raise, retrospective included) or an escalation: severity rank up, or a move to ACTIVE_UNACK
 * from another state (escalation re-arm, REACTIVATE from RTN_UNACK). Acks, RTN,
 * de-escalations and clears never count.
 */
import type { AlarmJson } from './types.js';

export const SEVERITY_RANK: Readonly<Record<string, number>> = {
  info: 1,
  sensor: 2,
  warning: 3,
  alarm: 4,
  critical: 5,
};

export function countsAsNew(prev: AlarmJson | undefined, seen: boolean, next: AlarmJson): boolean {
  if (prev === undefined) return !seen;
  if ((SEVERITY_RANK[next.severity] ?? 0) > (SEVERITY_RANK[prev.severity] ?? 0)) return true;
  return next.state === 'ACTIVE_UNACK' && prev.state !== 'ACTIVE_UNACK';
}
