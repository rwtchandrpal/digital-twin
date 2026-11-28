/**
 * TX-01 configuration schema and loader.
 *
 * Every numeric parameter in `config/tx-01.json` is written as `{ "value": x, "src": tag }`
 * (architecture §0 confidence tags). `loadConfig` validates the file, strips the tags into a
 * typed object of plain numbers, and keeps a path → tag index so the UI can label any value.
 *
 * Pure: takes already-parsed JSON. Reading the file is the caller's job.
 */
import { z } from 'zod';

// ---------------------------------------------------------------- tags

export const SRC_TAGS = ['verified', 'check', 'design'] as const;
export type SrcTag = (typeof SRC_TAGS)[number];

const tagged = z.strictObject({
  value: z.number().finite(),
  src: z.enum(SRC_TAGS),
});
type Tagged = z.infer<typeof tagged>;

/** A [min, max] range of tagged numbers, min ≤ max. */
const range = z
  .strictObject({ min: tagged, max: tagged })
  .refine((r) => r.min.value <= r.max.value, {
    message: 'min must be ≤ max',
    path: ['max'],
  });

/** Adds an issue at `basePath + key` for each entry that does not ascend from the one before. */
function requireAscending(
  ctx: z.RefinementCtx,
  entries: readonly (readonly [string | number, number])[],
  strict: boolean,
  basePath: (string | number)[] = [],
): void {
  let previous: readonly [string | number, number] | undefined;
  for (const [key, cur] of entries) {
    const before = previous;
    previous = [key, cur];
    if (before === undefined) continue;
    const [prevKey, prev] = before;
    if (strict ? cur <= prev : cur < prev) {
      ctx.addIssue({
        code: 'custom',
        message: `must be ${strict ? '>' : '≥'} ${String(prevKey)} (${prev}), got ${cur}`,
        path: [...basePath, key],
      });
    }
  }
}

// ---------------------------------------------------------------- §1.1 assumptions

const assumptions = z.strictObject({
  nameplate: z.strictObject({
    hvKv: tagged,
    lvKv: tagged,
    ratingOnanMva: tagged,
    ratingOnafMva: tagged,
    vectorGroup: z.string().min(1),
    preservation: z.string().min(1),
    paper: z.string().min(1),
  }),
  puBaseMva: tagged,
  site: z.strictObject({
    location: z.string().min(1),
    ambientMeanC: tagged,
    ambientDailyAmplitudeK: tagged,
    ambientPeakHour: tagged,
  }),
  serviceYears: tagged,
  lifeConsumedAtBootPct: tagged,
  dgaSamplePeriodMin: tagged,
  edgeSamplePeriod: z.string().min(1),
  operatorId: z.string().min(1),
});

// ---------------------------------------------------------------- §4.1 thermal

const oilStage = z.strictObject({ tauOMin: tagged, dThetaOrK: tagged });

const thermalParams = z.strictObject({
  x: tagged,
  y: tagged,
  R: tagged,
  k11: tagged,
  k21: tagged,
  k22: tagged,
  tauWMin: tagged,
  dThetaHrK: tagged,
  stages: z.strictObject({ onan: oilStage, onaf: oilStage }),
});

const thermal = z.strictObject({
  twin: thermalParams,
  plant: thermalParams,
  fanController: z
    .strictObject({ onTopOilC: tagged, offTopOilC: tagged })
    .refine((f) => f.onTopOilC.value > f.offTopOilC.value, {
      message: 'onTopOilC must be > offTopOilC (hysteresis)',
      path: ['onTopOilC'],
    }),
});

// ---------------------------------------------------------------- §4.2 ageing

const ageing = z.strictObject({
  refHotSpotC: tagged,
  doublingK: tagged,
  normalLifeH: tagged,
  dpNew: tagged,
  dpEndOfLife: tagged,
});

// ---------------------------------------------------------------- §4.4 DGA

const gasBand = z
  .strictObject({ l2From: tagged, l3From: tagged, l4Above: tagged })
  .superRefine((b, ctx) =>
    requireAscending(
      ctx,
      [
        ['l2From', b.l2From.value],
        ['l3From', b.l3From.value],
        ['l4Above', b.l4Above.value],
      ],
      true,
    ),
  );

const dga = z.strictObject({
  backgroundPpm: z.strictObject({
    h2: tagged,
    ch4: tagged,
    c2h6: tagged,
    c2h4: tagged,
    c2h2: tagged,
    co: tagged,
    co2: tagged,
  }),
  lossTimeConstantDays: tagged,
  thermalTermOnsetHotSpotC: tagged,
  measurementNoise: z.strictObject({ relativePct: tagged, c2h2FloorPpm: tagged }),
  bandsPpm: z.strictObject({
    h2: gasBand,
    ch4: gasBand,
    c2h6: gasBand,
    c2h4: gasBand,
    c2h2: gasBand,
  }),
  rate: z.strictObject({
    olsWindowH: tagged,
    olsMinSamples: tagged,
    limitsPpmPerDay: z.strictObject({
      h2: tagged,
      ch4: tagged,
      c2h6: tagged,
      c2h4: tagged,
      co: tagged,
    }),
  }),
  c2h2Rule: z.strictObject({ consecutiveRisePpm: tagged, absoluteAbovePpm: tagged }),
  paperInvolvementCo2CoBelow: tagged,
});

// ---------------------------------------------------------------- §4.5 PD

const pd = z.strictObject({
  sim: z.strictObject({ medianPc: tagged, logSigma: tagged, pulseRatePps: tagged }),
  baseline: z
    .strictObject({ fromDay: tagged, toDay: tagged, meanWindowH: tagged })
    .refine((b) => b.fromDay.value < b.toDay.value, {
      message: 'fromDay must be < toDay',
      path: ['toDay'],
    }),
  ratioMeanWindowH: tagged,
});

// ---------------------------------------------------------------- §4.6 quality (+ §6.2 bounds)

const quality = z.strictObject({
  rangeBounds: z.strictObject({
    ambientC: range,
    loadPu: range,
    temperatureC: range,
    pdMaxPc: range,
    gasPpm: range,
    co2Ppm: range,
    futureToleranceS: tagged,
  }),
  spike: z.strictObject({ maxDeltaKPerMin: tagged }),
  stuck: z.strictObject({ windowSamples: tagged, minLoadChangePu: tagged }),
  stale: z.strictObject({
    periodMultiplier: tagged,
    reorderWindowWallS: tagged,
    transportLatencyWallS: tagged,
  }),
});

// ---------------------------------------------------------------- §4.7 health index

const breakpoint = z.strictObject({ op: z.enum(['lt', 'lte']), limit: tagged });
const scoreLadder = { s4: breakpoint, s3: breakpoint, s2: breakpoint, s1: breakpoint };

function ascendingScores(
  f: { s4: { limit: Tagged }; s3: { limit: Tagged }; s2: { limit: Tagged }; s1: { limit: Tagged } },
  ctx: z.RefinementCtx,
): void {
  requireAscending(
    ctx,
    (['s4', 's3', 's2', 's1'] as const).map((k) => [k, f[k].limit.value] as const),
    true,
    [],
  );
}

const hi = z.strictObject({
  weights: z.strictObject({
    dga: tagged,
    thermal: tagged,
    pd: tagged,
    life: tagged,
    load: tagged,
  }),
  scores: z.strictObject({
    thermal: z
      .strictObject({ input: z.string(), windowH: tagged, ...scoreLadder })
      .superRefine(ascendingScores),
    pd: z.strictObject({ input: z.string(), ...scoreLadder }).superRefine(ascendingScores),
    life: z.strictObject({ input: z.string(), ...scoreLadder }).superRefine(ascendingScores),
    load: z
      .strictObject({ input: z.string(), windowDays: tagged, overPu: tagged, ...scoreLadder })
      .superRefine(ascendingScores),
  }),
  capIfAnyZero: tagged,
  bands: z
    .strictObject({ veryGoodFrom: tagged, goodFrom: tagged, fairFrom: tagged, poorFrom: tagged })
    .superRefine((b, ctx) =>
      requireAscending(
        ctx,
        [
          ['poorFrom', b.poorFrom.value],
          ['fairFrom', b.fairFrom.value],
          ['goodFrom', b.goodFrom.value],
          ['veryGoodFrom', b.veryGoodFrom.value],
        ],
        true,
      ),
    ),
});

// ---------------------------------------------------------------- §4.8 alarm rules

export const SEVERITIES = ['info', 'warning', 'alarm', 'critical', 'sensor'] as const;
export type Severity = (typeof SEVERITIES)[number];

const delay = z.strictObject({ unit: z.enum(['min', 'samples']), amount: tagged }).nullable();

const alarmRule = z
  .strictObject({
    id: z.string().regex(/^[A-Z0-9]+(\.[A-Z0-9_]+|\.<[a-z]+>)*$/, 'malformed rule id'),
    signal: z.string().min(1),
    unit: z.string().min(1),
    op: z.enum(['gt', 'gte', 'eq']),
    thresholdsFrom: z.string().min(1).optional(),
    ladder: z
      .array(z.strictObject({ severity: z.enum(SEVERITIES), setpoint: tagged.optional() }))
      .min(1),
    deadband: z.strictObject({ kind: z.enum(['abs', 'rel']), amount: tagged }).nullable(),
    onDelay: delay,
    offDelay: delay,
    standardRef: z.strictObject({
      id: z.string().min(1),
      clause: z.string().min(1).optional(),
      confidence: z.enum(SRC_TAGS),
    }),
  })
  .superRefine((rule, ctx) => {
    rule.ladder.forEach((rung, i) => {
      if (rule.thresholdsFrom === undefined && rung.setpoint === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'setpoint required (rule has no thresholdsFrom)',
          path: ['ladder', i, 'setpoint'],
        });
      }
      if (rule.thresholdsFrom !== undefined && rung.setpoint !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'setpoint not allowed when thresholdsFrom is set',
          path: ['ladder', i, 'setpoint'],
        });
      }
    });
    const pts = rule.ladder.flatMap((r, i) => (r.setpoint ? [[i, r.setpoint.value] as const] : []));
    requireAscending(ctx, pts, true, ['ladder']);
  });

const alarms = z.strictObject({
  rules: z
    .array(alarmRule)
    .min(1)
    .superRefine((rules, ctx) => {
      const seen = new Set<string>();
      rules.forEach((r, i) => {
        if (seen.has(r.id)) {
          ctx.addIssue({ code: 'custom', message: `duplicate rule id ${r.id}`, path: [i, 'id'] });
        }
        seen.add(r.id);
      });
    }),
});

// ---------------------------------------------------------------- §5 simulator

const ratio = z.strictObject({ ch4: tagged, c2h4: tagged, c2h2: tagged });

const sim = z.strictObject({
  load: z.strictObject({
    basePu: tagged,
    morningPeak: z.strictObject({ amplitudePu: tagged, centreHour: tagged, widthH: tagged }),
    eveningPeak: z.strictObject({ amplitudePu: tagged, centreHour: tagged, widthH: tagged }),
    weekendFactor: tagged,
    ar1Phi: tagged,
    ar1SigmaPct: tagged,
  }),
  sensorNoise: z.strictObject({ temperatureSigmaC: tagged, hotSpotFoSigmaC: tagged }),
  scenarios: z.strictObject({
    OVERLOAD: z.strictObject({ loadPu: range, durationH: range }),
    COOLING_DEGRADATION: z.strictObject({
      severity: range,
      onafStageMvaLossPerSeverity: tagged,
      fanCmdStillOn: z.boolean(),
    }),
    THERMAL_FAULT: z.strictObject({
      rampDays: tagged,
      totalRatePpmPerDay: range,
      stageRatios: z.array(ratio).length(3),
      optionalCoRise: z.boolean(),
    }),
    ARCING: z.strictObject({
      durationH: tagged,
      c2h2AddPpm: range,
      h2AddPpm: range,
      ratio,
    }),
    PD_ACTIVITY: z.strictObject({
      medianMultiplier: range,
      pulseRateMultiplier: tagged,
      h2RatePpmPerDay: range,
    }),
    SENSOR_STUCK: z.strictObject({ channel: z.string().min(1) }),
  }),
  chaos: z.strictObject({
    dupRate: tagged,
    reorderRate: tagged,
    reorderDelayTicks: tagged,
    lateRate: tagged,
    lateDelayTicks: range,
    outageMin: tagged,
  }),
});

// ---------------------------------------------------------------- root

export const configSchema = z
  .strictObject({
    asset: z.strictObject({ id: z.literal('TX-01'), name: z.string().min(1) }),
    assumptions,
    thermal,
    ageing,
    dga,
    pd,
    quality,
    hi,
    alarms,
    sim,
  })
  .superRefine((cfg, ctx) => {
    // Every thresholdsFrom must point at an object that exists in this config.
    cfg.alarms.rules.forEach((rule, i) => {
      if (rule.thresholdsFrom === undefined) return;
      const target = rule.thresholdsFrom
        .split('.')
        .reduce<unknown>(
          (node, key) =>
            node !== null && typeof node === 'object'
              ? (node as Record<string, unknown>)[key]
              : undefined,
          cfg,
        );
      if (target === null || typeof target !== 'object') {
        ctx.addIssue({
          code: 'custom',
          message: `thresholdsFrom "${rule.thresholdsFrom}" does not resolve to a config section`,
          path: ['alarms', 'rules', i, 'thresholdsFrom'],
        });
      }
    });
  });

export type RawConfig = z.infer<typeof configSchema>;

// ---------------------------------------------------------------- tag stripping

/** `RawConfig` with every `{ value, src }` replaced by its number, deeply readonly. */
export type Plain<T> = T extends Tagged
  ? number
  : T extends readonly (infer U)[]
    ? readonly Plain<U>[]
    : T extends object
      ? { readonly [K in keyof T]: Plain<T[K]> }
      : T;

export type TxConfig = Plain<RawConfig>;

export interface LoadedConfig {
  /** Validated config with tags stripped, deeply frozen. */
  readonly config: TxConfig;
  /** Every numeric value's path (e.g. `hi.weights.dga`, `alarms.rules[0].ladder[2].setpoint`) → tag. */
  readonly sources: ReadonlyMap<string, SrcTag>;
  /** Tag for one numeric value. Throws on a path that is not a tagged number. */
  srcOf(path: string): SrcTag;
}

export class ConfigError extends Error {
  readonly issues: readonly { path: string; message: string }[];
  constructor(issues: readonly { path: string; message: string }[]) {
    super(
      `Invalid TX-01 config (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n` +
        issues.map((i) => `  - ${i.path || '<root>'}: ${i.message}`).join('\n'),
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** `['a', 'b', 0, 'c']` → `a.b[0].c` */
export function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((acc, seg) => {
    if (typeof seg === 'number') return `${acc}[${seg}]`;
    const key = String(seg);
    return acc === '' ? key : `${acc}.${key}`;
  }, '');
}

function isTagged(node: unknown): node is Tagged {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
  const keys = Object.keys(node);
  return (
    keys.length === 2 &&
    typeof (node as Tagged).value === 'number' &&
    typeof (node as Tagged).src === 'string'
  );
}

function strip(node: unknown, path: string, sources: Map<string, SrcTag>): unknown {
  if (isTagged(node)) {
    sources.set(path, node.src);
    return node.value;
  }
  if (Array.isArray(node)) {
    return Object.freeze(node.map((item, i) => strip(item, `${path}[${i}]`, sources)));
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      out[key] = strip(value, path === '' ? key : `${path}.${key}`, sources);
    }
    return Object.freeze(out);
  }
  return node;
}

/**
 * Validate parsed `config/tx-01.json` and return plain numbers plus a tag index.
 * @throws ConfigError naming the exact path of every bad or missing field.
 */
export function loadConfig(json: unknown): LoadedConfig {
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.flatMap((issue) =>
        // Name the offending key itself, not just its parent object.
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((key) => ({
              path: formatPath([...issue.path, key]),
              message: 'unknown key',
            }))
          : [{ path: formatPath(issue.path), message: issue.message }],
      ),
    );
  }
  const sources = new Map<string, SrcTag>();
  const config = strip(parsed.data, '', sources) as TxConfig;
  return {
    config,
    sources,
    srcOf(path: string): SrcTag {
      const src = sources.get(path);
      if (src === undefined) throw new Error(`No tagged numeric config value at "${path}"`);
      return src;
    },
  };
}
