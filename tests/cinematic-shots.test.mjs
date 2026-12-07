import test from 'node:test';
import assert from 'node:assert/strict';
import { createShots, CUT, HOLD, RETURN } from '../client/src/cinematic-shots.mjs';

// Steps time in 100 ms frames, calling next() each frame, and returns the new shots taken.
function run(shots, from, to) {
  const taken = [];
  for (let now = from; now <= to; now += 100) {
    const { shot, changed } = shots.next(now);
    if (changed) taken.push({ now, shot });
  }
  return taken;
}

test('a burst of 40 search excerpts is one shot', () => {
  const shots = createShots();
  for (let i = 0; i < 40; i++) shots.touch('claude', `n${i}.md`, 0); // one search arrives as one batch of events
  const taken = run(shots, 0, RETURN - 100);
  assert.equal(taken.length, 1);
  assert.equal(taken[0].shot.agent, 'claude');
  assert.equal(taken[0].shot.paths.length, 5);
});

test('one agent walking a route gets a fresh shot of it at most once per hold', () => {
  const shots = createShots();
  const taken = [];
  for (let now = 0; now <= 20000; now += 100) {
    if (now % 1000 === 0) shots.touch('claude', `n${now / 1000}.md`, now);
    const { shot, changed } = shots.next(now);
    if (changed) taken.push({ now, shot });
  }
  assert.deepEqual(taken.map(item => item.now), [0, HOLD, 2 * HOLD, 3 * HOLD]);
  assert.equal(taken.at(-1).shot.paths[0], 'n18.md'); // newest first
});

test('two active agents take turns, each shot held at least the hold time', () => {
  const shots = createShots();
  const taken = [];
  for (let now = 0; now <= 24000; now += 100) {
    if (now % 500 === 0) { shots.touch('claude', 'a.md', now); shots.touch('omp', 'b.md', now); }
    const { shot, changed } = shots.next(now);
    if (changed) taken.push({ now, agent: shot.agent });
  }
  assert.deepEqual(taken.map(item => item.agent), ['claude', 'omp', 'claude', 'omp', 'claude']);
  for (let i = 1; i < taken.length; i++) assert.ok(taken[i].now - taken[i - 1].now >= HOLD);
});

test('quiet for the return time goes back to the idle orbit, once', () => {
  const shots = createShots();
  shots.touch('claude', 'a.md', 0);
  const taken = run(shots, 0, 20000);
  assert.equal(taken.length, 2);
  assert.equal(taken[1].shot, null);
  assert.ok(taken[1].now >= RETURN);
});

test('reduced motion cuts at most once per cut interval, the return included', () => {
  const shots = createShots({ reduced: true });
  const taken = [];
  for (let now = 0; now <= 40000; now += 100) {
    if (now < 20000 && now % 700 === 0) shots.touch(now % 1400 ? 'omp' : 'claude', `n${now}.md`, now);
    const { shot, changed } = shots.next(now);
    if (changed) taken.push({ now, shot });
  }
  for (let i = 1; i < taken.length; i++) assert.ok(taken[i].now - taken[i - 1].now >= CUT);
  assert.equal(taken.at(-1).shot, null);
});

test('due() says when to check again without a frame loop', () => {
  const shots = createShots({ reduced: true });
  assert.equal(shots.due(0), Infinity);
  shots.touch('claude', 'a.md', 0);
  assert.equal(shots.due(0), 0);
  shots.next(0);
  assert.equal(shots.due(1000), RETURN - 1000); // nothing new: next change is the return
  shots.touch('claude', 'b.md', 2000);
  assert.equal(shots.due(2000), CUT - 2000); // something new: next cut once the interval passes
  shots.reset();
  assert.equal(shots.due(2000), 0);
});
