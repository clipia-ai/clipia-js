import { describe, expect, it } from 'vitest';

import { jitteredBackoff } from '../src/backoff.js';

describe('jitteredBackoff', () => {
  it('spreads the wait over the upper half of min(cap, base * 2^attempt)', () => {
    expect(jitteredBackoff(500, 0, 30_000, () => 0)).toBe(250);
    expect(jitteredBackoff(500, 0, 30_000, () => 1)).toBe(500);
    expect(jitteredBackoff(500, 1, 30_000, () => 1)).toBe(1_000);
    expect(jitteredBackoff(500, 3, 30_000, () => 0.5)).toBe(3_000);
  });

  it('never exceeds the cap, whatever the attempt', () => {
    expect(jitteredBackoff(500, 10, 30_000, () => 1)).toBe(30_000);
    expect(jitteredBackoff(1_000, 40, 30_000, () => 0)).toBe(15_000);
  });

  it('is zero for a zero base (retryDelayMs: 0 keeps immediate retries)', () => {
    expect(jitteredBackoff(0, 5, 30_000, () => 1)).toBe(0);
  });

  it('uses Math.random by default and stays inside the window', () => {
    for (let i = 0; i < 100; i += 1) {
      const wait = jitteredBackoff(500, 2, 30_000);
      expect(wait).toBeGreaterThanOrEqual(1_000);
      expect(wait).toBeLessThanOrEqual(2_000);
    }
  });
});
