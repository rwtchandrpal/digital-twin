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

export const SEVERITIES = ['info', 'warning', 'alarm', 'critical', 'sensor'] as const;
export type Severity = (typeof SEVERITIES)[number];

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

/** A [min, max] range with a default slider position, min ≤ default ≤ max. */
const rangeWithDefault = z
  .strictObject({ min: tagged, max: tagged, default: tagged })
  .superRefine((r, ctx) => {
    if (r.min.value > r.max.value) {
      ctx.addIssue({ code: 'custom', message: 'min must be ≤ max', path: ['max'] });
    }
    if (r.default.value < r.min.value || r.default.value > r.max.value) {
      ctx.addIssue({
        code: 'custom',
        message: 'default must lie in [min, max]',
        path: ['default'],
      });
    }
  });

/**
 * A reference to an alarm-rule setpoint, so a number is written once (e.g. forecast limits
 * reuse THERM.HS). The loader resolves it to the setpoint's number and tag.
 */
const setpointRef = z.strictObject({
  setpointOf: z.strictObject({
    rule: z.string().min(1),
    severity: z.enum(SEVERITIES),
  }),
});
type SetpointRef = z.infer<typeof setpointRef>;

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
    /** Site local time offset from UTC (min): load profile hours and weekends are local. */
    utcOffsetMin: tagged,
    /** IANA zone for SIM timestamps in the UI [revised 28 Nov]; must agree with utcOffsetMin. */
    timeZone: z.string().min(1),
  }),
  serviceYears: tagged,
  lifeConsumedAtBootPct: tagged,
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

// ---------------------------------------------------------------- §4.3 forecast + derate

const forecast = z.strictObject({
  horizonMin: tagged,
  recomputeEveryMin: tagged,
  loadChangeTriggerPu: tagged,
  limitsC: z.strictObject({ warning: setpointRef, alarm: setpointRef, critical: setpointRef }),
  derate: z.strictObject({ limitC: setpointRef, toleranceMva: tagged }),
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
  thermalTerm: z.strictObject({
    formula: z.string().min(1),
    onsetHotSpotC: tagged,
    scaleK: tagged,
    aPpmPerDay: z.strictObject({
      ch4: tagged,
      c2h6: tagged,
      c2h4: tagged,
      co: tagged,
      co2: tagged,
    }),
  }),
  bandsPpm: z.strictObject({
    h2: gasBand,
    ch4: gasBand,
    c2h6: gasBand,
    c2h4: gasBand,
    c2h2: gasBand,
  }),
  /** true → the boundary value itself belongs to the higher band (x ≥ l2From → L2). */
  bandBoundaryInclusive: z.strictObject({
    l2From: z.boolean(),
    l3From: z.boolean(),
    l4Above: z.boolean(),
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
  /** HI DGA score 0: C₂H₂ > L4 and 24 h OLS slope > this (ppm/day). DECISIONS 28 Nov. */
  c2h2RisingPpmPerDay: tagged,
  paperInvolvement: z.strictObject({
    co2CoBelow: tagged,
    coRisingAbovePpmPerDay: tagged,
    coSlope: z.string().min(1),
    ratioBasis: z.literal('incrementalWhenEpisodeOpen'),
  }),
});

const duval = z.strictObject({
  gate: z.strictObject({
    minSumPpm: tagged,
    /** Consecutive abnormal DGA samples before the gate (and the episode) open. */
    onDelaySamples: tagged,
    sumBasis: z.literal('perPoint'),
    sumBasisNote: z.string().min(1),
  }),
  baseline: z.strictObject({ windowDays: tagged, statistic: z.literal('median') }),
  episode: z.strictObject({
    openOnStatusAtLeast: tagged,
    openOnRateExceedance: z.boolean(),
    closeAfterNormalH: tagged,
    closeCondition: z.string().min(1),
  }),
  standardRef: z.strictObject({
    id: z.string().min(1),
    clause: z.string().min(1).optional(),
    confidence: z.enum(SRC_TAGS),
  }),
});

// ---------------------------------------------------------------- §4.5 PD

const pd = z.strictObject({
  sim: z.strictObject({
    medianPc: tagged,
    logSigma: tagged,
    pulseRatePps: tagged,
    noiseBurst: z.strictObject({
      probPerSimHour: tagged,
      durationMin: range,
      pdMaxMultiplier: tagged,
    }),
  }),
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
  /** Spike and stuck checks apply to these temperature channels only. */
  temperatureChannels: z.array(z.string().min(1)).min(1),
  rangeBounds: z.strictObject({
    ambientC: range,
    loadPu: range,
    temperatureC: range,
    pdMaxPc: range,
    pdRatePps: range,
    gasPpm: range,
    co2Ppm: range,
    futureToleranceS: tagged,
  }),
  /** Spike: |Δθ| vs the last non-spike sample > maxDeltaKPerMin × max(1, dtMin); re-baseline after N. */
  spike: z.strictObject({ maxDeltaKPerMin: tagged, rebaselineSamples: tagged }),
  stuck: z.strictObject({ windowSamples: tagged, minLoadChangePu: tagged }),
  stale: z.strictObject({
    periodMultiplier: tagged,
    transportLatencyWallS: tagged,
    floorFormula: z.string().min(1),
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

const hi = z
  .strictObject({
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
        .strictObject({
          input: z.string(),
          windowDays: tagged,
          overPu: tagged,
          /** A sample's duration is capped at this gap (s); longer gaps count as missing data. */
          maxSampleGapS: tagged,
          /** Bucket width for the bounded-memory 7-day counter. */
          bucketMin: tagged,
          ...scoreLadder,
        })
        .superRefine(ascendingScores),
    }),
    capIfAnyZero: tagged,
    /** Upper bound of each band; Very Good is everything above goodMax. */
    bands: z
      .strictObject({
        veryPoorMax: tagged,
        poorMax: tagged,
        fairMax: tagged,
        goodMax: tagged,
        upperInclusive: z.boolean(),
        veryGood: z.literal('above goodMax'),
      })
      .superRefine((b, ctx) =>
        requireAscending(
          ctx,
          [
            ['veryPoorMax', b.veryPoorMax.value],
            ['poorMax', b.poorMax.value],
            ['fairMax', b.fairMax.value],
            ['goodMax', b.goodMax.value],
          ],
          true,
        ),
      ),
  })
  .superRefine((h, ctx) => {
    // A capped HI must always read Very Poor (docs/DECISIONS.md, 28 Nov: band boundaries).
    const cap = h.capIfAnyZero.value;
    const vp = h.bands.veryPoorMax.value;
    if (h.bands.upperInclusive ? cap > vp : cap >= vp) {
      ctx.addIssue({
        code: 'custom',
        message: `cap ${cap} would not fall in Very Poor (veryPoorMax ${vp})`,
        path: ['capIfAnyZero'],
      });
    }
  });

// ---------------------------------------------------------------- §4.8 alarm rules

const delay = z.strictObject({ unit: z.enum(['min', 'samples']), amount: tagged }).nullable();

const alarmRule = z
  .strictObject({
    id: z.string().regex(/^[A-Z0-9]+(\.[A-Z0-9_]+|\.<[a-z]+>)*$/, 'malformed rule id'),
    /** For templated ids (`DGA.RATE.<gas>`): the literal instance list... */
    instances: z.array(z.string().min(1)).min(1).optional(),
    /** ...or a config path: an array of names, or an object whose keys are the names. */
    instancesFrom: z.string().min(1).optional(),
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
    const templated = rule.id.includes('<');
    const sources = Number(rule.instances !== undefined) + Number(rule.instancesFrom !== undefined);
    if (templated && sources !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'templated rule id needs exactly one of instances / instancesFrom',
        path: ['instances'],
      });
    }
    if (!templated && sources !== 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'instances only apply to templated rule ids',
        path: ['instances'],
      });
    }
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
  clock: z
    .strictObject({
      speeds: z.array(tagged).min(1),
      defaultSpeed: tagged,
      maxStepSec: tagged,
      dgaPeriodMin: tagged,
      seed: tagged,
    })
    .superRefine((c, ctx) => {
      requireAscending(
        ctx,
        c.speeds.map((s, i) => [i, s.value] as const),
        true,
        ['speeds'],
      );
      if (!c.speeds.some((s) => s.value === c.defaultSpeed.value)) {
        ctx.addIssue({
          code: 'custom',
          message: 'defaultSpeed must be one of speeds',
          path: ['defaultSpeed'],
        });
      }
    }),
  load: z.strictObject({
    basePu: tagged,
    morningPeak: z.strictObject({ amplitudePu: tagged, centreHour: tagged, widthH: tagged }),
    eveningPeak: z.strictObject({ amplitudePu: tagged, centreHour: tagged, widthH: tagged }),
    weekendFactor: tagged,
    ar1Phi: tagged,
    ar1SigmaPct: tagged,
    /** φ applies per this many sim-minutes; φ_dt = φ^(dt/ref). σ is the stationary σ. */
    ar1RefStepMin: tagged,
    ar1Note: z.string().min(1),
  }),
  /** Ambient weather perturbation on top of A3: additive AR(1), stationary σ. */
  ambient: z.strictObject({
    ar1Phi: tagged,
    ar1SigmaC: tagged,
    ar1RefStepMin: tagged,
    note: z.string().min(1),
  }),
  /**
   * DGA measurement noise, Gaussian. §4.4 "±3 % relative, 0.1 ppm floor for C₂H₂" read as ±2σ:
   * σ = dgaRelSigma × C, floored at c2h2FloorSigmaPpm for C₂H₂.
   */
  noise: z.strictObject({
    dgaRelSigma: tagged,
    c2h2FloorSigmaPpm: tagged,
    note: z.string().min(1),
  }),
  sensorNoise: z.strictObject({ temperatureSigmaC: tagged, hotSpotFoSigmaC: tagged }),
  scenarios: z.strictObject({
    OVERLOAD: z.strictObject({ loadPu: rangeWithDefault, durationH: rangeWithDefault }),
    COOLING_DEGRADATION: z.strictObject({
      severity: rangeWithDefault,
      onafStageMvaLossPerSeverity: tagged,
      tauOBlend: z.literal('linear'),
      tauOBlendNote: z.string().min(1),
      fanCmdStillOn: z.boolean(),
    }),
    THERMAL_FAULT: z.strictObject({
      totalRatePpmPerDay: rangeWithDefault,
      stageRatios: z.array(ratio).length(3),
      stage1Days: tagged,
      stage2Days: tagged,
      /** Stage 3 is open-ended: it runs until the fault is cleared. */
      stage3: z.string().min(1),
      paperInvolvement: z.strictObject({
        enabledByDefault: z.boolean(),
        coPpmPerDay: tagged,
        co2PpmPerDay: tagged,
      }),
    }),
    ARCING: z.strictObject({
      durationH: tagged,
      c2h2AddPpm: rangeWithDefault,
      h2AddPpm: rangeWithDefault,
      ratio,
    }),
    PD_ACTIVITY: z.strictObject({
      medianMultiplier: rangeWithDefault,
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

// ---------------------------------------------------------------- §3.2 boot seed

const seed = z.strictObject({
  tiers: z
    .array(
      z.strictObject({
        fromH: tagged,
        toH: tagged,
        stepSec: tagged,
        store: z.enum(['rollup15m', 'raw+rollup15m']),
      }),
    )
    .min(1)
    .superRefine((tiers, ctx) => {
      tiers.forEach((t, i) => {
        if (t.fromH.value >= t.toH.value) {
          ctx.addIssue({ code: 'custom', message: 'fromH must be < toH', path: [i, 'toH'] });
        }
        const next = tiers[i + 1];
        if (next && next.fromH.value !== t.toH.value) {
          ctx.addIssue({
            code: 'custom',
            message: `tiers must be contiguous: expected fromH ${t.toH.value}`,
            path: [i + 1, 'fromH'],
          });
        }
      });
      const last = tiers.at(-1);
      if (last && last.toH.value !== 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'last tier must end at t0 (toH 0)',
          path: [tiers.length - 1, 'toH'],
        });
      }
    }),
  rollupBucketMin: tagged,
  healthSnapshotEveryMin: tagged,
  budgetMs: tagged,
  /** Relaxed seed budget, used only with a logged reason (DECISIONS 28 Nov P5 (l)). */
  relaxedBudgetMs: tagged,
  incidents: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({
          type: z.literal('OVERLOAD'),
          day: tagged,
          startHour: tagged,
          endHour: tagged,
          loadPu: tagged,
        }),
        z.strictObject({
          type: z.literal('PD_ACTIVITY'),
          day: tagged,
          startHour: tagged,
          endHour: tagged,
          medianMultiplier: tagged,
        }),
      ]),
    )
    .superRefine((incidents, ctx) => {
      incidents.forEach((inc, i) => {
        const start = inc.startHour.value;
        const end = inc.endHour.value;
        if (!(start >= 0 && start < end && end <= 24)) {
          ctx.addIssue({
            code: 'custom',
            message: `need 0 ≤ startHour < endHour ≤ 24 (got ${start}–${end})`,
            path: [i, 'endHour'],
          });
        }
      });
    }),
});

// ---------------------------------------------------------------- §6.5 / §7 / §8 buffers

const buffers = z.strictObject({
  sseRing: tagged,
  liveChartPoints: tagged,
  reorderPerDevice: tagged,
  reorderTimeoutWallS: tagged,
  heartbeatS: tagged,
});

// ---------------------------------------------------------------- root

export const configSchema = z
  .strictObject({
    asset: z.strictObject({ id: z.literal('TX-01'), name: z.string().min(1) }),
    assumptions,
    thermal,
    ageing,
    forecast,
    dga,
    duval,
    pd,
    quality,
    hi,
    alarms,
    sim,
    seed,
    buffers,
  })
  .superRefine((cfg, ctx) => {
    cfg.alarms.rules.forEach((rule, i) => {
      // Every thresholdsFrom must point at an object that exists in this config.
      if (rule.thresholdsFrom !== undefined) {
        const target = resolveDotPath(cfg, rule.thresholdsFrom);
        if (target === null || typeof target !== 'object') {
          ctx.addIssue({
            code: 'custom',
            message: `thresholdsFrom "${rule.thresholdsFrom}" does not resolve to a config section`,
            path: ['alarms', 'rules', i, 'thresholdsFrom'],
          });
        }
      }
      // instancesFrom must be an array of strings or an object (its keys are the instances).
      if (rule.instancesFrom !== undefined) {
        const target = resolveDotPath(cfg, rule.instancesFrom);
        const ok = Array.isArray(target)
          ? target.length > 0 && target.every((t) => typeof t === 'string')
          : target !== null && typeof target === 'object';
        if (!ok) {
          ctx.addIssue({
            code: 'custom',
            message: `instancesFrom "${rule.instancesFrom}" must resolve to a string array or an object`,
            path: ['alarms', 'rules', i, 'instancesFrom'],
          });
        }
      }
    });

    // Every setpointOf reference must name an existing rule rung that has a setpoint.
    for (const [path, ref] of findSetpointRefs(cfg, [])) {
      if (lookupSetpoint(cfg.alarms.rules, ref) === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `no ${ref.setpointOf.severity} setpoint on rule ${ref.setpointOf.rule}`,
          path: [...path, 'setpointOf'],
        });
      }
    }

    // §3.1: explicit Euler needs dt ≤ τw/2 (twin and plant).
    for (const side of ['twin', 'plant'] as const) {
      const limitSec = (cfg.thermal[side].tauWMin.value * 60) / 2;
      if (cfg.sim.clock.maxStepSec.value > limitSec) {
        ctx.addIssue({
          code: 'custom',
          message: `maxStepSec must be ≤ τw/2 = ${limitSec} s (thermal.${side}.tauWMin)`,
          path: ['sim', 'clock', 'maxStepSec'],
        });
      }
    }
  });

function resolveDotPath(root: unknown, dotPath: string): unknown {
  return dotPath
    .split('.')
    .reduce<unknown>(
      (node, key) =>
        node !== null && typeof node === 'object'
          ? (node as Record<string, unknown>)[key]
          : undefined,
      root,
    );
}

function isSetpointRef(node: unknown): node is SetpointRef {
  return (
    node !== null &&
    typeof node === 'object' &&
    !Array.isArray(node) &&
    Object.keys(node).length === 1 &&
    'setpointOf' in node
  );
}

function findSetpointRefs(
  node: unknown,
  path: (string | number)[],
): [(string | number)[], SetpointRef][] {
  if (isSetpointRef(node)) return [[path, node]];
  if (Array.isArray(node)) return node.flatMap((n, i) => findSetpointRefs(n, [...path, i]));
  if (node !== null && typeof node === 'object') {
    return Object.entries(node).flatMap(([k, v]) => findSetpointRefs(v, [...path, k]));
  }
  return [];
}

function lookupSetpoint(
  rules: readonly { id: string; ladder: readonly { severity: string; setpoint?: Tagged }[] }[],
  ref: SetpointRef,
): Tagged | undefined {
  return rules
    .find((r) => r.id === ref.setpointOf.rule)
    ?.ladder.find((rung) => rung.severity === ref.setpointOf.severity)?.setpoint;
}

export type RawConfig = z.infer<typeof configSchema>;

// ---------------------------------------------------------------- tag stripping

/**
 * `RawConfig` with every `{ value, src }` and every `{ setpointOf }` reference replaced by its
 * number, deeply readonly.
 */
export type Plain<T> = T extends Tagged
  ? number
  : T extends SetpointRef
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

function strip(
  node: unknown,
  path: string,
  sources: Map<string, SrcTag>,
  rules: RawConfig['alarms']['rules'],
): unknown {
  if (isTagged(node)) {
    sources.set(path, node.src);
    return node.value;
  }
  if (isSetpointRef(node)) {
    // Validated by configSchema, so the target exists. It inherits the target's tag.
    const target = lookupSetpoint(rules, node);
    if (target === undefined) throw new Error(`unresolved setpointOf at ${path}`);
    sources.set(path, target.src);
    return target.value;
  }
  if (Array.isArray(node)) {
    return Object.freeze(node.map((item, i) => strip(item, `${path}[${i}]`, sources, rules)));
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      out[key] = strip(value, path === '' ? key : `${path}.${key}`, sources, rules);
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
  const config = strip(parsed.data, '', sources, parsed.data.alarms.rules) as TxConfig;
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
