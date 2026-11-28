/**
 * Seeded PRNG for the simulator (CLAUDE.md: mulberry32, one independent stream per subsystem,
 * same seed → byte-identical run).
 *
 * Stream seeds are derived from the master seed and the stream name (FNV-1a of the name, mixed
 * with the master through the murmur3 finaliser), so adding a draw in one subsystem never shifts
 * another subsystem's sequence. Chaos has its own stream: enabling it cannot change the physics.
 */

export type Rng = () => number;

export const STREAMS = ['load', 'ambient', 'gas', 'pd', 'sensor', 'chaos'] as const;
export type StreamName = (typeof STREAMS)[number];
export type Streams = Readonly<Record<StreamName, Rng>>;

/** mulberry32: 32-bit state, uniform in [0, 1). */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** murmur3 32-bit finaliser: a bijective avalanche mix. */
function fmix32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function deriveSeed(masterSeed: number, stream: string): number {
  return fmix32((masterSeed >>> 0) ^ fnv1a32(stream));
}

export function createStreams(masterSeed: number): Streams {
  const out = {} as Record<StreamName, Rng>;
  for (const s of STREAMS) out[s] = mulberry32(deriveSeed(masterSeed, s));
  return Object.freeze(out);
}

/**
 * Standard normal via Box–Muller, one value per call (the sine branch is discarded). Stateless,
 * so it works on any Rng; NormalSource is the faster stateful variant for hot loops.
 */
export function gaussian(rng: Rng): number {
  const u = 1 - rng(); // (0, 1], so log(u) is finite
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Stationary AR(1) process referenced to `refStepSec`:
 *   x' = φ_dt·x + σ·√(1 − φ_dt²)·z,  φ_dt = φ^(dtSec/refStepSec)
 * so the marginal σ and the autocorrelation per unit of sim time do not depend on dt. φ_dt and
 * √(1 − φ_dt²) are cached for the last dt (dt only changes with the speed). Starts in the
 * stationary distribution, so there is no warm-up transient.
 */
export class Ar1 {
  #x: number;
  #dtSec = Number.NaN;
  #a = 0;
  #b = 0;
  readonly #normal: NormalSource;

  constructor(
    rng: Rng,
    private readonly phi: number,
    private readonly sigma: number,
    private readonly refStepSec: number,
  ) {
    this.#normal = new NormalSource(rng);
    this.#x = sigma * this.#normal.next();
  }

  get value(): number {
    return this.#x;
  }

  next(dtSec: number): number {
    if (dtSec !== this.#dtSec) {
      this.#dtSec = dtSec;
      this.#a = this.phi ** (dtSec / this.refStepSec);
      this.#b = this.sigma * Math.sqrt(1 - this.#a * this.#a);
    }
    this.#x = this.#a * this.#x + this.#b * this.#normal.next();
    return this.#x;
  }
}

/** Standard normals from one stream, using both Box–Muller outputs (half the uniforms/logs). */
export class NormalSource {
  #spare = Number.NaN;
  constructor(private readonly rng: Rng) {}

  next(): number {
    const spare = this.#spare;
    if (!Number.isNaN(spare)) {
      this.#spare = Number.NaN;
      return spare;
    }
    const r = Math.sqrt(-2 * Math.log(1 - this.rng()));
    const theta = 2 * Math.PI * this.rng();
    this.#spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  }
}
