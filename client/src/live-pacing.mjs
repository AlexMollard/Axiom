// When each event of one live batch plays, in ms after the batch arrives (events oldest first).
// A prompt hook delivers several notes at the same instant; they play STAGGER apart, so the harness sweeps
// its beams across them and its orb tours them in order. Events that really were apart keep their spacing,
// squeezed so that even a backlog plays out within a few seconds.
export const STAGGER = 200, SPREAD = 4000;

export function paceBatch(events) {
  if (!events.length) return [];
  const first = events[0].at, span = events.at(-1).at - first;
  const squeeze = span > SPREAD ? SPREAD / span : 1, gap = Math.min(STAGGER, SPREAD / Math.max(1, events.length - 1));
  let last = -Infinity;
  return events.map(event => (last = Math.max((event.at - first) * squeeze, last + gap)));
}
