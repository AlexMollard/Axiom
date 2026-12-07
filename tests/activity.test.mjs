import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {recordUsage, recordWrite, getActivity, getHeat, getNoteUsage} from '../src/note-usage.mjs';
import {writeNote, saveFromEditor} from '../src/memory.mjs';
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
const usageFile = config => path.join(path.dirname(config.configPath), '.state', `usage-${createHash('sha256').update(config.vault).digest('hex').slice(0, 16)}.sqlite`);
const shape = events => events.map(({path, kind, source}) => [path, kind, source]);

test('the activity log keeps one event per delivered note, in order, for seven days', async t => {
  const config = await fixture(t);
  await recordUsage(config, [n('a'), n('b')], 'excerpt', 'cli', {now: start});
  await recordUsage(config, [n('a')], 'read', 'claude', {now: start + minute});
  await recordWrite(config, 'Agents/c.md', 'omp', {now: start + 2 * minute});
  const all = await getActivity(config, null, {now: start + 3 * minute});
  assert.deepEqual(shape(all.events), [['Agents/a.md', 'excerpt', 'cli'], ['Agents/b.md', 'excerpt', 'cli'], ['Agents/a.md', 'read', 'claude'], ['Agents/c.md', 'write', 'omp']]);
  assert.equal(all.events[3].at, new Date(start + 2 * minute).toISOString());
  assert.equal(all.truncated, false);
  // since is exclusive and until inclusive, so replay windows tile without overlap.
  const slice = await getActivity(config, new Date(start).toISOString(), {now: start + 3 * minute, until: new Date(start + minute).toISOString()});
  assert.deepEqual(shape(slice.events), [['Agents/a.md', 'read', 'claude']]);
  // Reads clamp to the log's seven days even before a writer has pruned.
  assert.deepEqual((await getActivity(config, null, {now: start + 8 * 1440 * minute})).events, []);
  await recordUsage(config, [n('d')], 'read', 'cli', {now: start + 7 * 1440 * minute + 2 * minute}); // prunes events older than exactly seven days
  const state = await import('node:sqlite').then(({DatabaseSync}) => new DatabaseSync(usageFile(config), {readOnly: true}));
  try { assert.deepEqual(state.prepare('SELECT path, kind FROM events').all().map(row => [row.path, row.kind]), [['Agents/c.md', 'write'], ['Agents/d.md', 'read']]); }
  finally { state.close(); }
});

test('agent writes are logged with their source; editor, optimizer-style and failed logging are not', async t => {
  const config = await fixture(t);
  const before = await getNoteUsage(config, [], {now: start});
  const first = await writeNote(config, 'Agents/Memory/x.md', '# X\r\n', 'new', 'library', {source: 'claude'});
  await writeNote(config, first.path, '# X\r\nagain\r\n', first.revision); // optimizer path: no identity
  await saveFromEditor(config, 'Agents/Memory/y.md', '# Y\r\n', 'new');
  assert.deepEqual(shape((await getActivity(config, null)).events), [['Agents/Memory/x.md', 'write', 'claude']]);
  assert.deepEqual(await getNoteUsage(config, [], {now: start}), before, 'writes must not touch notes/daily');
  await assert.rejects(writeNote(config, 'Agents/Memory/z.md', '# Z\r\n', 'new', undefined, {source: 'nobody'}), /Invalid write source/);
  await assert.rejects(fs.access(path.join(config.vault, 'Agents/Memory/z.md')));
  // A broken log never fails the write and records no tracking gap.
  await fs.rm(usageFile(config));
  await fs.writeFile(usageFile(config), 'not a database');
  const warn = console.warn; console.warn = () => {};
  try { assert.equal((await writeNote(config, 'Agents/Memory/w.md', '# W\r\n', 'new', undefined, {source: 'cli'})).path, 'Agents/Memory/w.md'); }
  finally { console.warn = warn; }
  await assert.rejects(fs.access(`${usageFile(config)}.gap`));
});

test('heat counts deliveries per window from daily plus logged writes, read-only', async t => {
  const config = await fixture(t), day = 1440 * minute;
  await recordUsage(config, [n('a')], 'read', 'cli', {now: start - 20 * day});
  await recordUsage(config, [n('a'), n('b')], 'excerpt', 'cli', {now: start - 3 * day});
  await recordUsage(config, [n('a')], 'read', 'claude', {now: start});
  await recordWrite(config, 'Agents/b.md', 'omp', {now: start});
  await recordWrite(config, 'Agents/c.md', 'omp', {now: start - 2 * day});
  const heat = async window => new Map((await getHeat(config, window, {now: start + minute})).counts);
  assert.deepEqual(await heat('24h'), new Map([['Agents/a.md', 1], ['Agents/b.md', 1]]));
  assert.deepEqual(await heat('7d'), new Map([['Agents/a.md', 2], ['Agents/b.md', 2], ['Agents/c.md', 1]]));
  assert.deepEqual(await heat('30d'), new Map([['Agents/a.md', 3], ['Agents/b.md', 2], ['Agents/c.md', 1]]));
  await assert.rejects(getHeat(config, '1y'), {status: 400});
  await fs.rm(usageFile(config));
  await fs.writeFile(usageFile(config), 'not a database');
  const broken = await getHeat(config, '7d');
  assert.deepEqual([broken.healthy, broken.counts], [false, []]);
  await assert.rejects(fs.access(`${usageFile(config)}.gap`));
});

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
  assert.deepEqual([result.activity, result.events], [[], []]);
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
  assert.deepEqual(shape(body.events), [['Agents/live.md', 'read', 'copilot']]);
  const replay = await (await fetch(`${origin}/api/activity?until=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`)).json();
  assert.deepEqual(replay.events, []);
  const status = route => new Promise((resolve, reject) => http.get({hostname: '127.0.0.1', port: server.address().port, path: route, headers: {Host: 'evil.example'}}, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(await status('/api/activity'), 403);
  assert.equal(await status('/api/heat?window=7d'), 403);
  assert.deepEqual((await (await fetch(`${origin}/api/heat?window=24h`)).json()).counts, [['Agents/live.md', 1]]);
  assert.equal((await fetch(`${origin}/api/heat?window=forever`)).status, 400);
});
