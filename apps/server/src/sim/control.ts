/**
 * ControlAdapter: the simulated return path (architecture §1, §5, §6.4 POST /control/actions).
 *   FANS_FORCE_ON      overrides the fan controller (fan_cmd = 1)
 *   DERATE {targetPu}  caps the plant load ("transfer load to a parallel unit")
 *   CLEAR              removes both
 * Each accepted command is an event (P5 persists it to control_actions, issued_by 'operator').
 */
import type { TxConfig } from '@twin/domain';
import { NO_CONTROLS, type PlantControls } from './plant.js';

export type ControlCommand =
  | { readonly type: 'FANS_FORCE_ON' }
  | { readonly type: 'DERATE'; readonly targetPu: number }
  | { readonly type: 'CLEAR' };

export interface ControlEvent {
  readonly id: number;
  readonly tsMs: number;
  readonly type: ControlCommand['type'];
  readonly params: { readonly targetPu: number } | null;
  readonly issuedBy: string;
}

export class ControlAdapter {
  readonly events: ControlEvent[] = [];
  readonly #maxPu: number;
  readonly #operator: string;
  #controls: PlantControls = NO_CONTROLS;
  #nextId: number;

  constructor(cfg: TxConfig, opts: { nextId?: number } = {}) {
    this.#maxPu = cfg.quality.rangeBounds.loadPu.max;
    this.#operator = cfg.assumptions.operatorId;
    this.#nextId = opts.nextId ?? 1;
  }

  get controls(): PlantControls {
    return this.#controls;
  }

  apply(cmd: ControlCommand, tsMs: number, issuedBy?: string): ControlEvent {
    switch (cmd.type) {
      case 'FANS_FORCE_ON':
        this.#controls = { ...this.#controls, fansForceOn: true };
        break;
      case 'DERATE':
        if (!Number.isFinite(cmd.targetPu) || cmd.targetPu <= 0 || cmd.targetPu > this.#maxPu) {
          throw new RangeError(`DERATE targetPu ${cmd.targetPu} must be in (0, ${this.#maxPu}]`);
        }
        this.#controls = { ...this.#controls, loadCapPu: cmd.targetPu };
        break;
      case 'CLEAR':
        this.#controls = NO_CONTROLS;
        break;
    }
    const ev: ControlEvent = {
      id: this.#nextId++,
      tsMs,
      type: cmd.type,
      params: cmd.type === 'DERATE' ? { targetPu: cmd.targetPu } : null,
      issuedBy: issuedBy ?? this.#operator,
    };
    this.events.push(ev);
    return ev;
  }
}
