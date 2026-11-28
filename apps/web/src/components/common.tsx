/** Small shared presentational pieces: tags, severity badge, stale note, skeleton. */
import type { ReactNode } from 'react';
import type { SrcTag } from '@twin/domain';
import { fmtHm } from '../format.js';

export function Tag({
  kind,
  children,
  title,
}: {
  kind?: 'ok' | 'warn' | 'crit' | 'off';
  children: ReactNode;
  title?: string;
}) {
  return (
    <span className={`tag${kind ? ` ${kind}` : ''}`} title={title}>
      {children}
    </span>
  );
}

/** `Check` tag for values whose config src is "check" (§9.1 honest numbers). */
export function SrcBadge({ src }: { src: SrcTag | undefined }) {
  if (src !== 'check') return null;
  return (
    <Tag title="Standard value not verified against the paywalled source (config src: check)">
      Check
    </Tag>
  );
}

/** Severity icon + text, never colour alone (§9.2). */
export const SEV_ICON: Readonly<Record<string, string>> = {
  ok: '●',
  warning: '▲',
  alarm: '◆',
  critical: '■',
  sensor: '⊘',
  info: '○',
};

export function StaleNote({ sinceMs, timeZone }: { sinceMs: number | null; timeZone: string }) {
  if (sinceMs === null) return null;
  return <span className="stale-note">stale since {fmtHm(sinceMs, timeZone)}</span>;
}

export function Skeleton({ width = '6ch' }: { width?: string }) {
  return (
    <span className="skeleton" style={{ display: 'inline-block', width }} aria-hidden="true">
      0
    </span>
  );
}

export function PanelTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <h2 className="panel-title">
      <span>{children}</span>
      {right}
    </h2>
  );
}
