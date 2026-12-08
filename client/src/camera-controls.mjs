// Pure rules for the 3D graph's Maya-style and fly camera controls. No three or DOM imports, so node tests them.

// Held fly keys, by physical key (event.code, so other layouts move the same way): axis and direction in camera
// space, x right, y up (world up, not the camera's), z forward.
export const FLY_KEYS = { KeyW: ['z', 1], KeyS: ['z', -1], KeyD: ['x', 1], KeyA: ['x', -1], KeyE: ['y', 1], KeyQ: ['y', -1] };

// The summed direction of the held fly keys; opposite keys cancel.
export function flyVector(held) {
  const move = { x: 0, y: 0, z: 0 };
  for (const code of held) {
    const key = FLY_KEYS[code];
    if (key) move[key[0]] += key[1];
  }
  return move;
}

// Mouse-look pitch stops just short of straight up or down, so the view never flips over.
export const PITCH_LIMIT = Math.PI / 2 - 0.05;
export const clampPitch = pitch => Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch));

// Fly speed multipliers the wheel steps through while the right button is held: wheel up is faster.
export const FLY_SPEEDS = [0.25, 0.5, 1, 2, 4, 8];
export function nextFlySpeed(speed, deltaY) {
  const at = FLY_SPEEDS.indexOf(speed), index = at < 0 ? FLY_SPEEDS.indexOf(1) : at;
  const next = deltaY < 0 ? index + 1 : deltaY > 0 ? index - 1 : index;
  return FLY_SPEEDS[Math.max(0, Math.min(FLY_SPEEDS.length - 1, next))];
}
export const speedLabel = speed => `Fly speed ${speed}×`;

// Keys typed into a field belong to the field, never the camera.
export function isTypingTarget(target) {
  if (!target) return false;
  return target.isContentEditable === true || ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName);
}

// What a key press does to the camera: 'fly' (a held move key while flying), 'frame' (F: the selection, or
// everything), 'frame-all' (A), 'burst-prev' or 'burst-next' ([ and ], by character: the replay jumps between
// bursts), or null to leave it alone. Shortcuts with Ctrl, Meta or Alt stay the browser's.
export function cameraKey(event, flying) {
  if (event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return null;
  if (flying) return FLY_KEYS[event.code] ? 'fly' : null;
  if (event.repeat) return null;
  if (event.key === '[' || event.key === ']') return event.key === '[' ? 'burst-prev' : 'burst-next';
  return event.code === 'KeyF' ? 'frame' : event.code === 'KeyA' ? 'frame-all' : null;
}
