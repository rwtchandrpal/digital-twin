/**
 * Seeded PRNG (CLAUDE.md: mulberry32, one stream per subsystem; same seed → byte-identical run).
 */
import { describe, expect, it } from 'vitest';
import { at } from '../support.js';
import {
  Ar1,
  NormalSource,
  STREAMS,
  createStreams,
  deriveSeed,
  gaussian,
  mulberry32,
} from '../../src/sim/rng.js';

describe('mulberry32', () => {
  it('matches the reference sequence for seed 42 (same algorithm as the P1–P3 test copies)', () => {
    // Reference values from the domain test-support copy of mulberry32 (packages/domain/test).
    const ref = (seed: number): (() => number) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    const a = mulberry32(42);
    const b = ref(42);
    for (let i = 0; i < 1000; i++) expect(a()).toBe(b());
  });

  it('values lie in [0, 1)', () => {
    const r = mulberry32(7);
    for (let i = 0; i < 10_000; i++) {
      const x = r();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it('gaussian has mean ≈ 0 and σ ≈ 1 (100k draws)', () => {
    const r = mulberry32(1);
    let s = 0;
    let s2 = 0;
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const z = gaussian(r);
      s += z;
      s2 += z * z;
    }
    expect(Math.abs(s / n)).toBeLessThan(0.02);
    expect(Math.abs(Math.sqrt(s2 / n) - 1)).toBeLessThan(0.02);
  });
});

describe('NormalSource and Ar1', () => {
  it('NormalSource (both Box–Muller outputs): mean ≈ 0, σ ≈ 1, lag-1 correlation ≈ 0', () => {
    const n = new NormalSource(mulberry32(2));
    const xs = Array.from({ length: 100_000 }, () => n.next());
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
    let c = 0;
    for (let i = 1; i < xs.length; i++) c += (at(xs, i) - m) * (at(xs, i - 1) - m);
    expect(Math.abs(m)).toBeLessThan(0.02);
    expect(Math.abs(sd - 1)).toBeLessThan(0.02);
    expect(Math.abs(c / (xs.length - 1) / sd ** 2)).toBeLessThan(0.02);
  });

  it('Ar1 with σ = 0 stays at 0 (noise-free configs are exactly deterministic)', () => {
    const a = new Ar1(mulberry32(1), 0.95, 0, 60);
    for (let i = 0; i < 100; i++) expect(a.next(60)).toBe(0);
  });
});

describe('streams', () => {
  it('has the six subsystem streams', () => {
    expect([...STREAMS].sort()).toEqual(['ambient', 'chaos', 'gas', 'load', 'pd', 'sensor']);
  });

  it('stream seeds are deterministic and pairwise distinct', () => {
    const seeds = STREAMS.map((s) => deriveSeed(42, s));
    expect(STREAMS.map((s) => deriveSeed(42, s))).toEqual(seeds);
    expect(new Set(seeds).size).toBe(STREAMS.length);
    expect(deriveSeed(43, 'load')).not.toBe(deriveSeed(42, 'load'));
  });

  it('streams are independent: drawing from chaos does not shift load', () => {
    const a = createStreams(42);
    const b = createStreams(42);
    for (let i = 0; i < 500; i++) b.chaos();
    for (let i = 0; i < 100; i++) expect(a.load()).toBe(b.load());
  });

  it('first draws differ across streams (no shared state)', () => {
    const s = createStreams(42);
    const first = STREAMS.map((k) => s[k]());
    expect(new Set(first).size).toBe(STREAMS.length);
  });
});
