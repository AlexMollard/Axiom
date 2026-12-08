import test from 'node:test';
import assert from 'node:assert/strict';
import { flyVector, clampPitch, PITCH_LIMIT, nextFlySpeed, speedLabel, isTypingTarget, cameraKey } from '../client/src/camera-controls.mjs';

test('held fly keys sum to a camera-space direction and opposite keys cancel', () => {
  assert.deepEqual(flyVector(new Set(['KeyW', 'KeyD', 'KeyE'])), { x: 1, y: 1, z: 1 });
  assert.deepEqual(flyVector(new Set(['KeyW', 'KeyS', 'KeyA', 'KeyQ'])), { x: -1, y: -1, z: 0 });
  assert.deepEqual(flyVector(new Set(['ShiftLeft', 'KeyX'])), { x: 0, y: 0, z: 0 });
});

test('pitch stops short of straight up or down', () => {
  assert.equal(clampPitch(3), PITCH_LIMIT);
  assert.equal(clampPitch(-3), -PITCH_LIMIT);
  assert.equal(clampPitch(0.4), 0.4);
  assert.ok(PITCH_LIMIT < Math.PI / 2);
});

test('the wheel steps fly speed up and down within its range', () => {
  assert.equal(nextFlySpeed(1, -100), 2);
  assert.equal(nextFlySpeed(1, 100), 0.5);
  assert.equal(nextFlySpeed(8, -100), 8);
  assert.equal(nextFlySpeed(0.25, 100), 0.25);
  assert.equal(nextFlySpeed(3, -1), 2); // an unknown speed restarts from 1×
  assert.equal(speedLabel(2), 'Fly speed 2×');
});

test('keys typed into a field never reach the camera', () => {
  assert.equal(isTypingTarget({ tagName: 'INPUT' }), true);
  assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTypingTarget({ tagName: 'SELECT' }), true);
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: false }), false);
  assert.equal(isTypingTarget(null), false);
  assert.equal(cameraKey({ code: 'KeyW', target: { tagName: 'INPUT' } }, true), null);
});

test('F and A frame only when not flying, and move keys only while flying', () => {
  const div = { tagName: 'DIV' };
  assert.equal(cameraKey({ code: 'KeyF', target: div }, false), 'frame');
  assert.equal(cameraKey({ code: 'KeyA', target: div }, false), 'frame-all');
  assert.equal(cameraKey({ code: 'KeyA', target: div }, true), 'fly');
  assert.equal(cameraKey({ code: 'KeyF', target: div }, true), null);
  assert.equal(cameraKey({ code: 'KeyW', target: div }, false), null);
  assert.equal(cameraKey({ code: 'KeyF', target: div, repeat: true }, false), null);
  assert.equal(cameraKey({ code: 'KeyA', target: div, ctrlKey: true }, false), null); // Ctrl+A stays select-all
  assert.equal(cameraKey({ code: 'KeyF', target: div, altKey: true }, false), null);
  assert.equal(cameraKey({ key: '[', code: 'BracketLeft', target: div }, false), 'burst-prev');
  assert.equal(cameraKey({ key: ']', code: 'BracketRight', target: div }, false), 'burst-next');
  assert.equal(cameraKey({ key: ']', target: div }, true), null); // not while flying
  assert.equal(cameraKey({ key: ']', target: { tagName: 'INPUT' } }, false), null);
});
