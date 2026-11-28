/**
 * Global keys (architecture §9.6; DECISIONS 28 Nov "P7 spec decisions" A1).
 *  - `Esc`: closes the confirm popover first (and only it); otherwise closes the drawer.
 *  - `L` / `l`: returns to Live from playback.
 *  - Neither fires while focus is in a text-entry field (textarea, select, contenteditable, an
 *    input other than range/checkbox/radio/button types), and `L` never with Ctrl/Meta/Alt
 *    (Ctrl+L is the browser's address bar). Range inputs (the scrubber) don't take text, so the
 *    keys still work there (AI choice, for review).
 */

export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  target: { tagName: string; type?: string; isContentEditable?: boolean } | null;
}

export interface KeyCtx {
  popoverOpen: boolean;
  drawerOpen: boolean;
  mode: 'live' | 'playback';
}

export type KeyAction = 'closePopover' | 'closeDrawer' | 'returnLive';

const NON_TEXT_INPUTS = new Set(['range', 'checkbox', 'radio', 'button', 'submit', 'reset']);

export function isTextEntry(t: KeyEventLike['target']): boolean {
  if (t === null) return false;
  if (t.isContentEditable === true) return true;
  const tag = t.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((t.type ?? 'text').toLowerCase());
  return false;
}

export function keyAction(e: KeyEventLike, ctx: KeyCtx): KeyAction | null {
  if (e.key === 'Escape') {
    if (ctx.popoverOpen) return 'closePopover';
    if (isTextEntry(e.target)) return null;
    return ctx.drawerOpen ? 'closeDrawer' : null;
  }
  if (e.key === 'l' || e.key === 'L') {
    if (e.ctrlKey || e.metaKey || e.altKey || isTextEntry(e.target)) return null;
    return ctx.mode === 'playback' ? 'returnLive' : null;
  }
  return null;
}
