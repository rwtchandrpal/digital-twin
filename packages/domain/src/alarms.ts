/**
 * ISA-18.2-style alarm engine (architecture §4.8, DECISIONS 28 Nov "P3 alarm-engine semantics").
 *
 * States NORMAL / ACTIVE_UNACK / ACTIVE_ACK / RTN_UNACK. Transitions emitted as events:
 * RAISE, ESCALATE, DEESCALATE, ACK, RTN, CLEAR, ACK_RTN, REACTIVATE. peak / last are in-place.
 *
 * Timing: the on-timer of each rung starts at the first sample whose raise condition holds;
 * any false sample resets it; the rung fires at the first sample with elapsed ≥ delay (sim
 * minutes) or count ≥ delay (samples of this rule's stream). The off-timer works the same way
 * on "value < setpoint − deadband". A null value, or a gap > gapResetMs, resets the timers;
 * active instances hold. Samples at or before the rule's last timestamp are ignored.
 *
 * Pure: every time is sim-time epoch ms on the inputs; ids come from the caller's nextId.
 */
import { RULE_CODES, thermalCodes, type Codes } from './codes.js';
import type { Severity, SrcTag, TxConfig } from './config.js';
import { recommendDerate } from './forecast.js';
import { thermalParams } from './thermal.js';

const MS_PER_MIN = 60_000;
/** Flag rules (condition computed upstream) are evaluated as value 1 / 0 against setpoint 1. */
const FLAG_SETPOINT = 1;
/** DERATE targets are rounded to 0.01 pu (DECISIONS 28 Nov "P3 alarm recommendations"). */
const DERATE_PU_DECIMALS = 2;

// ---------------------------------------------------------------- types

export type AlarmState = 'NORMAL' | 'ACTIVE_UNACK' | 'ACTIVE_ACK' | 'RTN_UNACK';
export type AlarmTransition =
  'RAISE' | 'ESCALATE' | 'DEESCALATE' | 'ACK' | 'RTN' | 'CLEAR' | 'ACK_RTN' | 'REACTIVATE';

export interface Rung {
  readonly severity: Severity;
  readonly setpoint: number;
}
export interface Delay {
  readonly unit: 'min' | 'samples';
  readonly amount: number;
}
export interface StandardRef {
  readonly id: string;
  readonly clause?: string;
  readonly confidence: SrcTag;
}
export interface RuleDef {
  /** Concrete id, e.g. `DGA.RATE.ch4`. */
  readonly id: string;
  /** Config rule id, e.g. `DGA.RATE.<gas>`. */
  readonly templateId: string;
  readonly signal: string;
  readonly unit: string;
  readonly op: 'gt' | 'gte' | 'eq';
  /** Condition computed upstream; value is 1 / 0 against setpoint 1. */
  readonly flag: boolean;
  /** Ascending by setpoint. */
  readonly rungs: readonly Rung[];
  readonly deadband: { readonly kind: 'abs' | 'rel'; readonly amount: number } | null;
  readonly onDelay: Delay | null;
  readonly offDelay: Delay | null;
  readonly standardRef: StandardRef;
}

export type RecommendedAction = { type: 'DERATE'; targetPu: number } | { type: 'FANS_FORCE_ON' };

export interface AlarmExplanation {
  readonly summary: string;
  readonly value: number;
  readonly unit: string;
  readonly setpoint: number;
  readonly deadbandAbs: number;
  readonly standardRef: StandardRef;
  readonly evidence: readonly { readonly label: string; readonly value: string }[];
  readonly codes: Codes;
  readonly recommendation?: { readonly text: string; readonly action?: RecommendedAction };
}

/** Context the caller attaches to a sample, used only to build explanations. */
export interface ExplainContext {
  readonly ambientC?: number;
  readonly loadPu?: number;
  readonly fanCmd?: 0 | 1;
  /** COOL.RESIDUAL active: assume ONAN oil parameters for the derate. */
  readonly coolingSuspect?: boolean;
  readonly evidence?: readonly { readonly label: string; readonly value: string }[];
}

export interface ExplainAt {
  readonly severity: Severity;
  readonly setpoint: number;
  readonly value: number | null;
  readonly tsMs: number;
}

export interface AlarmSample {
  readonly tsMs: number;
  readonly value: number | null;
  /** From a buffered (post-outage) frame. */
  readonly retrospective?: boolean;
  /** Gap longer than this (the stream's stale threshold) resets the timers. */
  readonly gapResetMs?: number;
  readonly ctx?: ExplainContext;
}

export interface AlarmInstance {
  readonly id: number;
  readonly ruleId: string;
  readonly state: AlarmState;
  readonly severity: Severity;
  readonly raisedAt: number;
  readonly ackedAt: number | null;
  readonly ackedBy: string | null;
  readonly clearedAt: number | null;
  readonly peakValue: number;
  readonly lastValue: number | null;
  readonly count: number;
  readonly retrospective: boolean;
  readonly explanation: AlarmExplanation | null;
}

/** One state transition: a row of `alarm_events`; `instance` is the SSE `alarm` payload. */
export interface AlarmEvent {
  readonly alarmId: number;
  readonly ruleId: string;
  readonly tsMs: number;
  readonly transition: AlarmTransition;
  readonly fromState: AlarmState;
  readonly toState: AlarmState;
  readonly severity: Severity;
  readonly value: number | null;
  /** 'seed': the boot seed's end-of-seed acknowledgement (DECISIONS 28 Nov P5 (i)). */
  readonly actor: AlarmActor;
  readonly actorId: string | null;
  readonly retrospective: boolean;
  readonly instance: AlarmInstance;
}

export type AlarmActor = 'engine' | 'operator' | 'seed';

export type AckResult =
  | { readonly ok: true; readonly event: AlarmEvent }
  | { readonly ok: false; readonly code: 'NOT_FOUND' | 'NOT_ACKABLE' | 'ALREADY_ACKED' };

export interface AlarmEngineOptions {
  /** First instance id (server: max(alarms.id) + 1). */
  readonly nextId: number;
  readonly explain?: (def: RuleDef, at: ExplainAt, ctx: ExplainContext) => AlarmExplanation;
}

// ---------------------------------------------------------------- rule definitions

function getPath(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => {
    if (node !== null && typeof node === 'object') return (node as Record<string, unknown>)[key];
    return undefined;
  }, root);
}

function instanceNames(
  rule: TxConfig['alarms']['rules'][number],
  cfg: TxConfig,
): readonly (string | null)[] {
  if (rule.instances !== undefined) return rule.instances;
  if (rule.instancesFrom === undefined) return [null];
  const src = getPath(cfg, rule.instancesFrom);
  if (Array.isArray(src)) return src.map(String);
  if (src !== null && typeof src === 'object') return Object.keys(src);
  throw new Error(`config: instancesFrom ${rule.instancesFrom} is not a list or object`);
}

/** Concrete rule definitions from config, with templates expanded and thresholds resolved. */
export function buildRuleDefs(cfg: TxConfig): RuleDef[] {
  return cfg.alarms.rules.flatMap((rule) =>
    instanceNames(rule, cfg).map((inst): RuleDef => {
      const id = inst === null ? rule.id : rule.id.replace(/<[a-z]+>/, inst);
      const from =
        rule.thresholdsFrom === undefined ? undefined : getPath(cfg, rule.thresholdsFrom);
      const perInstance =
        inst !== null && from !== null && typeof from === 'object'
          ? (from as Record<string, unknown>)[inst]
          : undefined;
      const flag = rule.thresholdsFrom !== undefined && typeof perInstance !== 'number';
      const rungs = rule.ladder.map((r): Rung => {
        if (r.setpoint !== undefined) return { severity: r.severity, setpoint: r.setpoint };
        const sp = typeof perInstance === 'number' ? perInstance : FLAG_SETPOINT;
        return { severity: r.severity, setpoint: sp };
      });
      return {
        id,
        templateId: rule.id,
        signal: rule.signal,
        unit: rule.unit,
        op: rule.op,
        flag,
        rungs: [...rungs].sort((a, b) => a.setpoint - b.setpoint),
        deadband: rule.deadband,
        onDelay: rule.onDelay,
        offDelay: rule.offDelay,
        standardRef: rule.standardRef,
      };
    }),
  );
}

/** Absolute deadband for one rung. */
export function deadbandAbs(def: RuleDef, setpoint: number): number {
  const db = def.deadband;
  if (db === null) return 0;
  return db.kind === 'abs' ? db.amount : (setpoint * db.amount) / 100;
}

// ---------------------------------------------------------------- engine

interface Timer {
  startMs: number | null;
  count: number;
}
const idle = (): Timer => ({ startMs: null, count: 0 });

interface Instance {
  id: number;
  ruleId: string;
  state: AlarmState;
  level: number; // rung index
  severity: Severity;
  raisedAt: number;
  ackedAt: number | null;
  ackedBy: string | null;
  clearedAt: number | null;
  peakValue: number;
  lastValue: number | null;
  count: number;
  retrospective: boolean;
  explanation: AlarmExplanation | null;
}

interface RuleState {
  readonly def: RuleDef;
  lastTsMs: number | null;
  on: Timer[]; // per rung
  off: Timer;
  inst: Instance | null;
}

function advance(t: Timer, tsMs: number): void {
  if (t.startMs === null) {
    t.startMs = tsMs;
    t.count = 1;
  } else {
    t.count++;
  }
}

function elapsed(t: Timer, tsMs: number, delay: Delay | null): boolean {
  if (t.startMs === null) return false;
  if (delay === null) return true;
  return delay.unit === 'min'
    ? tsMs - t.startMs >= delay.amount * MS_PER_MIN
    : t.count >= delay.amount;
}

export class AlarmEngine {
  private readonly rules = new Map<string, RuleState>();
  private readonly byId = new Map<number, RuleState>();
  private readonly firstId: number;
  private nextId: number;
  private readonly explain: AlarmEngineOptions['explain'];
  readonly stats = { outOfOrder: 0 };

  constructor(defs: readonly RuleDef[], opts: AlarmEngineOptions) {
    for (const def of defs) {
      this.rules.set(def.id, {
        def,
        lastTsMs: null,
        on: def.rungs.map(idle),
        off: idle(),
        inst: null,
      });
    }
    this.firstId = opts.nextId;
    this.nextId = opts.nextId;
    this.explain = opts.explain;
  }

  /** Open instance (state ≠ NORMAL) for a rule, or null. */
  instance(ruleId: string): AlarmInstance | null {
    const inst = this.rules.get(ruleId)?.inst;
    return inst ? snapshot(inst) : null;
  }

  /** All open instances. */
  instances(): AlarmInstance[] {
    return [...this.rules.values()].flatMap((r) => (r.inst ? [snapshot(r.inst)] : []));
  }

  evaluate(ruleId: string, sample: AlarmSample): AlarmEvent[] {
    const rs = this.rules.get(ruleId);
    if (rs === undefined) throw new Error(`unknown alarm rule ${ruleId}`);
    const { tsMs, value } = sample;
    if (rs.lastTsMs !== null && tsMs <= rs.lastTsMs) {
      this.stats.outOfOrder++;
      return [];
    }
    const gapped =
      rs.lastTsMs !== null &&
      sample.gapResetMs !== undefined &&
      tsMs - rs.lastTsMs > sample.gapResetMs;
    rs.lastTsMs = tsMs;
    if (gapped) resetTimers(rs);
    if (value === null) {
      resetTimers(rs);
      return [];
    }

    const { def } = rs;
    const inst = rs.inst;
    if (inst) {
      inst.lastValue = value;
      if (inst.state !== 'RTN_UNACK') inst.peakValue = Math.max(inst.peakValue, value);
    }
    const active = inst !== null && inst.state !== 'RTN_UNACK';
    const level = active ? inst.level : -1;
    const retro = sample.retrospective ?? false;
    const ctx = sample.ctx ?? {};

    // Raise / escalate: rungs above the current level.
    let target = -1;
    def.rungs.forEach((rung, j) => {
      const timer = rs.on[j] as Timer;
      if (j <= level) {
        Object.assign(timer, idle());
        return;
      }
      const held = def.op === 'gt' && !def.flag ? value > rung.setpoint : value >= rung.setpoint;
      if (!held) {
        Object.assign(timer, idle());
        return;
      }
      advance(timer, tsMs);
      if (elapsed(timer, tsMs, def.onDelay)) target = j;
    });

    if (target >= 0) {
      rs.on.forEach((t, j) => {
        if (j <= target) Object.assign(t, idle());
      });
      rs.off = idle();
      return [this.raiseOrEscalate(rs, target, tsMs, value, retro, ctx)];
    }

    // De-escalate / return: below the current rung's setpoint − deadband for the off-delay.
    if (!active) return [];
    const stillHeld = (j: number): boolean => {
      const sp = (def.rungs[j] as Rung).setpoint;
      return value >= sp - deadbandAbs(def, sp);
    };
    if (stillHeld(level)) {
      rs.off = idle();
      return [];
    }
    advance(rs.off, tsMs);
    if (!elapsed(rs.off, tsMs, def.offDelay)) return [];
    rs.off = idle();
    let newLevel = -1;
    for (let j = level - 1; j >= 0; j--) {
      if (stillHeld(j)) {
        newLevel = j;
        break;
      }
    }
    if (newLevel >= 0) {
      const from = inst.state;
      inst.level = newLevel;
      inst.severity = (def.rungs[newLevel] as Rung).severity;
      this.rebuildExplanation(rs, inst, tsMs, value, ctx);
      return [this.event(rs, inst, 'DEESCALATE', from, tsMs, value, retro)];
    }
    const from = inst.state;
    inst.clearedAt = tsMs;
    if (from === 'ACTIVE_UNACK') {
      inst.state = 'RTN_UNACK';
      return [this.event(rs, inst, 'RTN', from, tsMs, value, retro)];
    }
    inst.state = 'NORMAL';
    const ev = this.event(rs, inst, 'CLEAR', from, tsMs, value, retro);
    this.close(rs);
    return [ev];
  }

  ack(
    alarmId: number,
    by: string,
    tsMs: number,
    actor: 'operator' | 'seed' = 'operator',
  ): AckResult {
    const rs = this.byId.get(alarmId);
    const inst = rs?.inst;
    if (rs === undefined || !inst || inst.id !== alarmId) {
      const known = alarmId >= this.firstId && alarmId < this.nextId;
      return { ok: false, code: known ? 'NOT_ACKABLE' : 'NOT_FOUND' };
    }
    if (inst.state === 'ACTIVE_ACK') return { ok: false, code: 'ALREADY_ACKED' };
    const from = inst.state;
    inst.ackedAt = tsMs;
    inst.ackedBy = by;
    if (from === 'ACTIVE_UNACK') {
      inst.state = 'ACTIVE_ACK';
      return {
        ok: true,
        event: this.event(rs, inst, 'ACK', from, tsMs, inst.lastValue, false, by, actor),
      };
    }
    inst.state = 'NORMAL';
    const event = this.event(rs, inst, 'ACK_RTN', from, tsMs, inst.lastValue, false, by, actor);
    this.close(rs);
    return { ok: true, event };
  }

  // -------------------------------------------------------------- internals

  private raiseOrEscalate(
    rs: RuleState,
    target: number,
    tsMs: number,
    value: number,
    retro: boolean,
    ctx: ExplainContext,
  ): AlarmEvent {
    const existing = rs.inst;
    if (existing === null) {
      const inst: Instance = {
        id: this.nextId++,
        ruleId: rs.def.id,
        state: 'ACTIVE_UNACK',
        level: target,
        severity: (rs.def.rungs[target] as Rung).severity,
        raisedAt: tsMs,
        ackedAt: null,
        ackedBy: null,
        clearedAt: null,
        peakValue: value,
        lastValue: value,
        count: 1,
        retrospective: retro,
        explanation: null,
      };
      rs.inst = inst;
      this.byId.set(inst.id, rs);
      this.rebuildExplanation(rs, inst, tsMs, value, ctx);
      return this.event(rs, inst, 'RAISE', 'NORMAL', tsMs, value, retro);
    }
    const from = existing.state;
    const transition: AlarmTransition = from === 'RTN_UNACK' ? 'REACTIVATE' : 'ESCALATE';
    if (transition === 'REACTIVATE') {
      existing.count++;
      existing.clearedAt = null;
      existing.peakValue = Math.max(existing.peakValue, value);
    }
    existing.state = 'ACTIVE_UNACK';
    existing.level = target;
    existing.severity = (rs.def.rungs[target] as Rung).severity;
    this.rebuildExplanation(rs, existing, tsMs, value, ctx);
    return this.event(rs, existing, transition, from, tsMs, value, retro);
  }

  private rebuildExplanation(
    rs: RuleState,
    inst: Instance,
    tsMs: number,
    value: number,
    ctx: ExplainContext,
  ): void {
    if (this.explain === undefined) return;
    const rung = rs.def.rungs[inst.level] as Rung;
    inst.explanation = this.explain(
      rs.def,
      { severity: rung.severity, setpoint: rung.setpoint, value, tsMs },
      ctx,
    );
  }

  private close(rs: RuleState): void {
    if (rs.inst) this.byId.delete(rs.inst.id);
    rs.inst = null;
    resetTimers(rs);
  }

  private event(
    rs: RuleState,
    inst: Instance,
    transition: AlarmTransition,
    fromState: AlarmState,
    tsMs: number,
    value: number | null,
    retrospective: boolean,
    operator?: string,
    actor: 'operator' | 'seed' = 'operator',
  ): AlarmEvent {
    return Object.freeze({
      alarmId: inst.id,
      ruleId: rs.def.id,
      tsMs,
      transition,
      fromState,
      toState: inst.state,
      severity: inst.severity,
      value,
      actor: operator === undefined ? 'engine' : actor,
      actorId: operator ?? null,
      retrospective,
      instance: snapshot(inst),
    });
  }
}

function resetTimers(rs: RuleState): void {
  rs.on = rs.def.rungs.map(idle);
  rs.off = idle();
}

function snapshot(inst: Instance): AlarmInstance {
  return Object.freeze({
    id: inst.id,
    ruleId: inst.ruleId,
    state: inst.state,
    severity: inst.severity,
    raisedAt: inst.raisedAt,
    ackedAt: inst.ackedAt,
    ackedBy: inst.ackedBy,
    clearedAt: inst.clearedAt,
    peakValue: inst.peakValue,
    lastValue: inst.lastValue,
    count: inst.count,
    retrospective: inst.retrospective,
    explanation: inst.explanation,
  });
}

// ---------------------------------------------------------------- explanations

function fmt(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

function derateTargetPu(cfg: TxConfig, ambientC: number, conservative: boolean): number {
  const mva = recommendDerate(thermalParams(cfg, 'twin'), {
    ambientC,
    limitC: cfg.forecast.derate.limitC,
    conservative,
    toleranceMva: cfg.forecast.derate.toleranceMva,
  });
  const scale = 10 ** DERATE_PU_DECIMALS;
  return Math.round((mva / cfg.assumptions.puBaseMva) * scale) / scale;
}

function derate(
  cfg: TxConfig,
  ctx: ExplainContext,
  conservative: boolean,
  why: string,
): AlarmExplanation['recommendation'] {
  if (ctx.ambientC === undefined) return { text: why };
  const targetPu = derateTargetPu(cfg, ctx.ambientC, conservative);
  const basis = conservative ? ' (ONAN oil parameters: cooling suspect)' : '';
  const text = `${why}: keep load ≤ ${fmt(targetPu)} pu for hot spot ≤ ${cfg.forecast.derate.limitC} °C at ${fmt(ctx.ambientC)} °C ambient${basis}`;
  if (ctx.loadPu === undefined || targetPu >= ctx.loadPu) return { text };
  return { text, action: { type: 'DERATE', targetPu } };
}

function recommend(
  def: RuleDef,
  ctx: ExplainContext,
  cfg: TxConfig,
): AlarmExplanation['recommendation'] {
  const suspect = ctx.coolingSuspect === true;
  switch (def.templateId) {
    case 'THERM.HS':
      return derate(cfg, ctx, suspect, 'Reduce load');
    case 'COOL.RESIDUAL':
      return derate(cfg, ctx, true, 'Inspect cooling; meanwhile reduce load');
    case 'THERM.TO':
      if (suspect) return derate(cfg, ctx, true, 'Cooling not effective; reduce load');
      if (ctx.fanCmd === 0) return { text: 'Force fans on', action: { type: 'FANS_FORCE_ON' } };
      return { text: 'Fans are on; monitor top-oil and reduce load if it keeps rising' };
    default:
      return { text: RULE_CODES[def.templateId]?.remedial ?? 'Investigate' };
  }
}

/** AlarmExplanation (§4.8) for a rule at a severity. Pure: thermal params come from cfg. */
export function buildExplanation(
  def: RuleDef,
  at: ExplainAt,
  ctx: ExplainContext,
  cfg: TxConfig,
): AlarmExplanation {
  const base = RULE_CODES[def.templateId];
  if (base === undefined) throw new Error(`no codes for rule ${def.templateId}`);
  const thermal = def.templateId === 'THERM.HS' || def.templateId === 'THERM.TO';
  const codes = thermal ? thermalCodes(base, ctx.coolingSuspect === true) : base;
  const value = at.value ?? at.setpoint;
  const summary = def.flag
    ? `${def.id}: ${def.signal} (${at.severity})`
    : `${def.signal} ${fmt(value)} ${def.unit} exceeds ${fmt(at.setpoint)} ${def.unit} ${at.severity} limit`;
  const evidence = [
    { label: 'value', value: `${fmt(value)} ${def.unit}` },
    { label: `${at.severity} setpoint`, value: `${fmt(at.setpoint)} ${def.unit}` },
    ...(ctx.loadPu === undefined ? [] : [{ label: 'load', value: `${fmt(ctx.loadPu)} pu` }]),
    ...(ctx.ambientC === undefined ? [] : [{ label: 'ambient', value: `${fmt(ctx.ambientC)} °C` }]),
    ...(ctx.evidence ?? []),
  ];
  const recommendation = recommend(def, ctx, cfg);
  return {
    summary,
    value,
    unit: def.unit,
    setpoint: at.setpoint,
    deadbandAbs: deadbandAbs(def, at.setpoint),
    standardRef: def.standardRef,
    evidence,
    codes,
    ...(recommendation === undefined ? {} : { recommendation }),
  };
}
