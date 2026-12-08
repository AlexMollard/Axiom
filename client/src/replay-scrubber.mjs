// Pure rules for the 3D graph's replay scrubber: the activity histogram, its tick labels and its bursts.
// Events are { at, source, kind }, oldest first, as the graph keeps them.
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

// A burst is one agent's touch moment: its events each within BURST_GAP of the one before, such as the notes one
// prompt hook pulls into context. A jump plays it through the live pacing, as a beam sweep and an orb tour.
export const BURST_GAP = 1000;

export const bucketSize = span => (span <= DAY ? 15 * MINUTE : 2 * HOUR);

// Counts per bucket, by source then kind, over [start, end). Buckets sit on whole multiples of `size`, so they
// stay put as the window slides.
export function bucketEvents(events, start, end, size = bucketSize(end - start)) {
  const first = Math.floor(start / size) * size, count = Math.max(1, Math.ceil((end - first) / size));
  const buckets = Array.from({ length: count }, (_, i) => ({ at: first + i * size, total: 0, sources: {} }));
  for (const event of events) {
    if (event.at < start || event.at >= end) continue;
    const bucket = buckets[Math.floor((event.at - first) / size)], kinds = (bucket.sources[event.source] ??= {});
    kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
    bucket.total++;
  }
  return { first, size, buckets };
}

const NOUNS = { context: ['context', 'context'], excerpt: ['excerpt', 'excerpts'], read: ['read', 'reads'], write: ['write', 'writes'] };
// "claude 4 context, omp 12 excerpts 1 read", for the hover tooltip.
export function describeBucket(bucket) {
  if (!bucket?.total) return 'no activity';
  return Object.entries(bucket.sources).map(([source, kinds]) => `${source} ${Object.entries(kinds).map(([kind, n]) => `${n} ${(NOUNS[kind] ?? [kind, kind])[n === 1 ? 0 : 1]}`).join(' ')}`).join(', ');
}

export function findBursts(events, gap = BURST_GAP) {
  const bursts = [], open = new Map();
  for (const event of events) {
    const burst = open.get(event.source);
    if (burst && event.at - burst.end <= gap) { burst.end = event.at; burst.count++; continue; }
    const fresh = { source: event.source, start: event.at, end: event.at, count: 1 };
    bursts.push(fresh);
    open.set(event.source, fresh);
  }
  return bursts;
}

// The burst to jump to from `cursor` (null when live): the next one starting after it, or the previous one. Just
// after a jump the cursor rests at that burst's end, so "previous" skips the burst it has just played.
export function burstFrom(bursts, cursor, direction) {
  if (direction > 0) return cursor === null ? null : bursts.find(burst => burst.start > cursor) ?? null;
  const before = cursor === null ? Infinity : cursor - 1500;
  return bursts.findLast(burst => burst.start < before) ?? null;
}

// Tick times on local hour or day boundaries, at most `maxTicks` of them.
export function timeTicks(start, end, maxTicks) {
  const days = end - start > DAY, steps = days ? [1, 2, 3] : [1, 2, 3, 6, 12];
  const unit = days ? DAY : HOUR, every = steps.find(step => (end - start) / (step * unit) <= maxTicks) ?? steps.at(-1);
  const ticks = [], t = new Date(start);
  if (days) t.setHours(24, 0, 0, 0); else t.setMinutes(60, 0, 0);
  for (let i = 0; t.getTime() < end; i++) {
    const keep = days ? i % every === 0 : t.getHours() % every === 0;
    if (keep && maxTicks > 0) ticks.push(t.getTime());
    if (days) t.setDate(t.getDate() + 1); else t.setHours(t.getHours() + 1);
  }
  return { ticks, days };
}
