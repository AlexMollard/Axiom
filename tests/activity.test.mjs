import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {recordUsage, getActivity} from '../src/note-usage.mjs';
import {createServer} from '../src/server.mjs';

const minute = 60000, start = Date.parse('2025-01-01T12:00:00Z');
const n = name => ({path: `Agents/${name}.md`, revision: 'r'});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-activity-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const config = {vault: path.join(root, 'vault'), backupDir: path.join(root, 'backup'), configPath: path.join(root, 'config.json'), indexPath: path.join(root, 'index.json'), projects: [], workspacePins: {}};
  await fs.mkdir(config.vault);
  return config;
}

test('activity returns notes used after since with the kind and source that set last_used', async t => {
  const config = await fixture(t);
  await recordUsage(config, [n('a')], 'read', 'claude', {now: start});
  await recordUsage(config, [n('b')], 'excerpt', 'cli', {now: start + minute});
  await recordUsage(config, [n('c')], 'context', 'omp', {now: start + 2 * minute});
  await recordUsage(config, [n('a')], 'excerpt', 'mcp', {now: start + 3 * minute});
  const since = new Date(start + minute).toISOString();
  const result = await getActivity(config, since, {now: start + 10 * minute});
  assert.equal(result.healthy, true);
  assert.deepEqual(result.activity.map(({path, source, kind}) => [path, source, kind]), [['Agents/c.md', 'omp', 'context'], ['Agents/a.md', 'mcp', 'excerpt']]);
  assert.equal(result.now, new Date(start + 10 * minute).toISOString());
  assert.equal((await getActivity(config, 'garbage', {now: start + 10 * minute})).activity.length, 3);
  assert.deepEqual((await getActivity(config, result.now, {now: start + 11 * minute})).activity, []);
});

test('activity is non-fatal when the usage database is unreadable and records no tracking gap', async t => {
  const config = await fixture(t);
  assert.deepEqual((await getActivity(config, null)).activity, []);
  const state = path.join(path.dirname(config.configPath), '.state');
  const file = path.join(state, `usage-${createHash('sha256').update(config.vault).digest('hex').slice(0, 16)}.sqlite`);
  await fs.mkdir(state);
  await fs.writeFile(file, 'not a database');
  const result = await getActivity(config, null);
  assert.equal(result.healthy, false);
  assert.deepEqual(result.activity, []);
  await assert.rejects(fs.access(`${file}.gap`));
});

test('GET /api/activity serves receipts and rejects foreign hosts', async t => {
  const config = await fixture(t);
  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  await recordUsage(config, [n('live')], 'read', 'copilot');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const body = await (await fetch(`${origin}/api/activity?since=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`)).json();
  assert.deepEqual(body.activity.map(({path, source, kind}) => [path, source, kind]), [['Agents/live.md', 'copilot', 'read']]);
  const status = await new Promise((resolve, reject) => http.get({hostname: '127.0.0.1', port: server.address().port, path: '/api/activity', headers: {Host: 'evil.example'}}, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(status, 403);
});
