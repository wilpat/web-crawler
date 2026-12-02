import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { jitteredBackoffMs } from '../../src/pipeline/backoff.ts';
import { systemJitter } from '../../src/pipeline/jitter.ts';
import { jitterFraction } from './fakes.ts';

const OPTIONS = { baseMs: 100, maxMs: 1000 };

describe('jitteredBackoffMs', () => {
  test('the ceiling doubles after each try', () => {
    const top = jitterFraction(0.999999);
    assert.equal(jitteredBackoffMs(1, OPTIONS, top), 99);
    assert.equal(jitteredBackoffMs(2, OPTIONS, top), 199);
    assert.equal(jitteredBackoffMs(3, OPTIONS, top), 399);
  });

  test('the ceiling stops growing at the maximum', () => {
    const top = jitterFraction(0.999999);
    assert.equal(jitteredBackoffMs(20, OPTIONS, top), 999);
  });

  test('the wait is a point below the ceiling, not the ceiling', () => {
    assert.equal(jitteredBackoffMs(3, OPTIONS, jitterFraction(0.25)), 100);
    assert.equal(jitteredBackoffMs(3, OPTIONS, jitterFraction(0.5)), 200);
  });

  test('two messages that failed together are given different waits', () => {
    // Fifty messages that fail in one millisecond must not come back in one.
    const waits = new Set(
      Array.from({ length: 50 }, () => jitteredBackoffMs(4, OPTIONS, systemJitter)),
    );

    assert.ok(waits.size > 40, `${waits.size} different waits in 50`);
    assert.ok(Math.max(...waits) < 800);
  });
});
