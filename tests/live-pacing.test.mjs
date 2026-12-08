import test from 'node:test';
import assert from 'node:assert/strict';
import { paceBatch, SPREAD, STAGGER } from '../client/src/live-pacing.mjs';

const burst = (n, at = 1000, step = 0) => Array.from({ length: n }, (_, i) => ({ at: at + i * step }));

test('a same-instant context burst plays one stagger apart, in order', () => {
  assert.deepEqual(paceBatch(burst(4)), [0, STAGGER, 2 * STAGGER, 3 * STAGGER]);
  assert.deepEqual(paceBatch([]), []);
});

test('events that were apart keep their real spacing when it is wider than the stagger', () => {
  assert.deepEqual(paceBatch(burst(3, 0, 1000)), [0, 1000, 2000]);
  const mixed = paceBatch([{ at: 0 }, { at: 0 }, { at: 50 }, { at: 3000 }]);
  assert.deepEqual(mixed, [0, STAGGER, 2 * STAGGER, 3000]);
});

test('a large backlog still plays out within a few seconds, never out of order', () => {
  for (const events of [burst(300), burst(60, 0, 60000), [...burst(30), ...burst(30, 3600000)]]) {
    const delays = paceBatch(events);
    assert.equal(delays.length, events.length);
    for (let i = 1; i < delays.length; i++) assert.ok(delays[i] >= delays[i - 1]);
    assert.ok(delays.at(-1) <= 2 * SPREAD, `last delay ${delays.at(-1)}`);
  }
});
