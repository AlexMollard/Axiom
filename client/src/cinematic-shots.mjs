// Cinematic camera direction: what to frame, and when to change shot. Live touches are coalesced into at most one
// new shot per hold window, so a burst of 40 search excerpts is one camera move, not 40.
export const HOLD = 6000; // ms a shot holds before the next one may start
export const CUT = 8000; // reduced motion: ms between instant cuts
export const RETURN = 9000; // ms of quiet before the camera drifts back out to the idle orbit
const PATHS = 5; // the most recent notes of the agent's route a shot frames

export function createShots({ reduced = false } = {}) {
  const gap = reduced ? CUT : HOLD;
  let touches = [], shot = null, shotAt = -Infinity, agent = null;
  return {
    // A live touch: `source` is the agent (null for an unlogged change), `now` in ms.
    touch(source, path, now) {
      touches.push({ source, path, at: now });
      if (touches.length > 200) touches.shift();
    },
    // The shot to frame now ({ agent, paths }, newest path first, or null for the idle orbit), and whether it is new.
    next(now) {
      touches = touches.filter(item => now - item.at < RETURN);
      const newest = touches.at(-1)?.at ?? -Infinity;
      if (now - shotAt < gap) return { shot, changed: false };
      if (!touches.length) {
        const changed = shot !== null;
        if (changed) { shot = null; shotAt = now; } // reduced motion: going back out is a cut too
        return { shot, changed };
      }
      if (newest <= shotAt) return { shot, changed: false }; // nothing new since this shot began: hold it
      // Several agents at once: take turns, one shot each; one agent: the same agent, its route so far.
      const agents = [...new Set(touches.map(item => item.source))];
      agent = agents.length > 1 ? agents[(agents.indexOf(agent) + 1) % agents.length] : agents[0];
      const paths = [...new Set(touches.filter(item => item.source === agent).map(item => item.path).reverse())].slice(0, PATHS);
      shot = { agent, paths };
      shotAt = now;
      return { shot, changed: true };
    },
    // ms until next() could change the shot, for a timer when no frame loop is running (Infinity: nothing pending).
    due(now) {
      const newest = touches.at(-1)?.at;
      if (newest === undefined) return shot ? Math.max(0, shotAt + gap - now) : Infinity;
      return Math.max(0, shotAt + gap - now, Math.min(newest > shotAt ? 0 : Infinity, newest + RETURN - now));
    },
    // After a pause the next touch, or the current ones, start a fresh shot at once.
    reset() { shot = null; shotAt = -Infinity; },
  };
}
