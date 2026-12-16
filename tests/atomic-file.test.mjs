import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../src/atomic-file.mjs';

test('atomicWrite creates, replaces and cleans up its temp file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-atomic-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const target = path.join(root, 'state.json');

  await atomicWrite(target, 'one');
  assert.equal(await fs.readFile(target, 'utf8'), 'one');

  await atomicWrite(target, 'two');
  assert.equal(await fs.readFile(target, 'utf8'), 'two');
  assert.deepEqual(await fs.readdir(root), ['state.json'], 'no temp file may survive');

  // A failed write must reject, leave the target untouched and drop the temp file.
  await assert.rejects(atomicWrite(target, undefined));
  assert.equal(await fs.readFile(target, 'utf8'), 'two');
  assert.deepEqual(await fs.readdir(root), ['state.json']);

  const nested = path.join(root, 'a', 'b', 'state.json');
  await atomicWrite(nested, 'three', {mkdir: true});
  assert.equal(await fs.readFile(nested, 'utf8'), 'three');
});
