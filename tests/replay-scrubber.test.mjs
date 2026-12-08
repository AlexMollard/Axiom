import test from 'node:test';
import assert from 'node:assert/strict';
import { bucketEvents, bucketSize, burstFrom, describeBucket, findBursts, timeTicks } from '../client/src/replay-scrubber.mjs';

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const at = (t, source = 'claude', kind = 'context') => ({ at: t, source, kind });

test('the bucket size follows the window: 15 minutes for a day, 2 hours for a week', () => {
  assert.equal(bucketSize(DAY), 15 * MIN);
  assert.equal(bucketSize(7 * DAY), 2 * HOUR);
});

test('events land in whole-size buckets by source and kind, and outside the window they are left out', () => {
  const start = 100 * DAY + 7 * MIN, end = start + DAY;
  const { first, size, buckets } = bucketEvents([at(start - 1), at(start), at(start + 1, 'omp', 'excerpt'), at(start + 2, 'omp', 'excerpt'), at(start + 20 * MIN, 'cli', 'write'), at(end)], start, end);
  assert.equal(size, 15 * MIN);
  assert.equal(first % size, 0);
  assert.equal(buckets.length, 97); // 24 h starting 7 minutes into a bucket
  assert.deepEqual(buckets[0], { at: first, total: 3, sources: { claude: { context: 1 }, omp: { excerpt: 2 } } });
  assert.deepEqual(buckets[1].sources, { cli: { write: 1 } });
  assert.equal(buckets.reduce((sum, bucket) => sum + bucket.total, 0), 4);
  assert.equal(describeBucket(buckets[0]), 'claude 1 context, omp 2 excerpts');
  assert.equal(describeBucket(buckets[1]), 'cli 1 write');
  assert.equal(describeBucket(buckets[5]), 'no activity');
});

test('a burst is one agent\'s events each within a second of the last; other agents and gaps start new ones', () => {
  const events = [at(0), at(0), at(0), at(900), at(950, 'omp'), at(1800), at(5000), at(5000, 'omp'), at(70000, 'omp', 'excerpt')];
  assert.deepEqual(findBursts(events), [
    { source: 'claude', start: 0, end: 1800, count: 5 },
    { source: 'omp', start: 950, end: 950, count: 1 },
    { source: 'claude', start: 5000, end: 5000, count: 1 },
    { source: 'omp', start: 5000, end: 5000, count: 1 },
    { source: 'omp', start: 70000, end: 70000, count: 1 },
  ]);
});

test('jumping goes to the next burst after the cursor, or back past the one just played', () => {
  const bursts = findBursts([at(10000), at(10000), at(60000), at(120000)]);
  assert.equal(burstFrom(bursts, 0, 1).start, 10000);
  assert.equal(burstFrom(bursts, 10000, 1).start, 60000); // resting at a burst's end, next is the one after
  assert.equal(burstFrom(bursts, 120000, 1), null);
  assert.equal(burstFrom(bursts, null, 1), null); // live: nothing ahead
  assert.equal(burstFrom(bursts, null, -1).start, 120000); // live: back to the latest
  assert.equal(burstFrom(bursts, 60000, -1).start, 10000); // just played 60000: back to the one before
  assert.equal(burstFrom(bursts, 5000, -1), null);
});

test('ticks sit on local hour or day boundaries and never exceed the room for them', () => {
  const start = new Date(2026, 11, 7, 9, 41).getTime();
  for (const [span, room] of [[DAY, 8], [DAY, 2], [7 * DAY, 7], [7 * DAY, 3]]) {
    const { ticks, days } = timeTicks(start, start + span, room);
    assert.equal(days, span > DAY);
    assert.ok(ticks.length >= 1 && ticks.length <= room, `${ticks.length} ticks for room ${room}`);
    for (const tick of ticks) {
      const d = new Date(tick);
      assert.ok(tick > start && tick < start + span);
      assert.equal(d.getMinutes(), 0);
      if (days) assert.equal(d.getHours(), 0);
    }
  }
  assert.deepEqual(timeTicks(start, start + DAY, 0).ticks, []);
});
