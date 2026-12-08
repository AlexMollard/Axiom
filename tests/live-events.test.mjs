import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createServer } from '../src/server.mjs';

function openSse(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, res => {
      resolve({ req, res });
    });
    req.on('error', reject);
    req.end();
  });
}

test('SSE /api/events streams connected, detects vault edits, and closes cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-sse-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = {
    vault: path.join(root, 'vault'),
    backupDir: path.join(root, 'backups'),
    indexPath: path.join(root, '.state', 'index.json'),
    projects: [],
    port: 0,
  };
  await fs.mkdir(path.join(config.vault, 'Owner'), { recursive: true });
  await fs.writeFile(path.join(config.vault, 'Owner', 'Policies.md'), '# Rules\nOk');

  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.port = server.address().port;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));

  const rejected = await openSse(config.port, '/api/events', { Host: 'evil.example', Connection: 'close' });
  assert.equal(rejected.res.statusCode, 403);
  rejected.res.resume();

  const { req, res } = await openSse(config.port, '/api/events');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  res.setEncoding('utf8');

  let buffer = '';
  const waitFor = (pattern, timeoutMs = 4000) => new Promise((resolve, reject) => {
    if (pattern.test(buffer)) return resolve(buffer);
    const timer = setTimeout(() => {
      res.off('data', onData);
      reject(new Error(`Timed out waiting for ${pattern} in:\n${buffer}`));
    }, timeoutMs);
    function onData(chunk) {
      buffer += chunk;
      if (pattern.test(buffer)) {
        clearTimeout(timer);
        res.off('data', onData);
        resolve(buffer);
      }
    }
    res.on('data', onData);
  });

  await waitFor(/event: connected\r?\ndata: \{"ok":true\}/);
  await fs.writeFile(path.join(config.vault, 'Owner', 'NewNote.md'), '# New\nHello');
  const data = await waitFor(/event: catalog\r?\ndata: \{.*NewNote\.md/);
  assert.match(data, /event: catalog/);

  req.destroy();
  res.destroy();
});

test('POST /api/shutdown requires the loopback editor session and emits a server event', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-shutdown-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = {
    vault: path.join(root, 'vault'),
    backupDir: path.join(root, 'backups'),
    indexPath: path.join(root, '.state', 'index.json'),
    projects: [],
    port: 0,
  };
  await fs.mkdir(config.vault, { recursive: true });
  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.port = server.address().port;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const base = `http://127.0.0.1:${config.port}`;
  const denied = await fetch(`${base}/api/shutdown`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 403);
  const session = await (await fetch(`${base}/api/editor-session`)).json();
  const emitted = new Promise(resolve => server.once('axiom-shutdown', resolve));
  const accepted = await fetch(`${base}/api/shutdown`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Shared-Brain-CSRF': session.token },
    body: '{}',
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { shuttingDown: true });
  await emitted;
});

test('GET /api/graph?project=__all returns full-vault nodes with workspaceId', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-fullgraph-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = {
    vault: path.join(root, 'vault'),
    backupDir: path.join(root, 'backups'),
    indexPath: path.join(root, '.state', 'index.json'),
    projects: [{ id: 'alpha', root: path.join(root, 'alpha') }, { id: 'beta', root: path.join(root, 'beta') }],
    port: 0,
  };
  const put = async (rel, content) => {
    const file = path.join(config.vault, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  await put('Home.md', '# Home\n[[alpha-note]]');
  await put('Agents/Memory/Projects/alpha/alpha-note.md', '# Alpha\n[[beta-note]]');
  await put('Agents/Memory/Projects/beta/beta-note.md', '# Beta');
  await put('Agents/Memory/Imported/loose.md', '# Loose');

  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.port = server.address().port;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));

  const response = await fetch(`http://127.0.0.1:${config.port}/api/graph?project=__all`, { headers: { Connection: 'close' } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.project, '__all');
  assert.equal(body.nodes.length, 4);
  assert.equal(body.edges.length, 2);
  assert.equal(body.nodes.find(n => n.path === 'Home.md').workspaceId, 'global');
  assert.equal(body.nodes.find(n => n.path.endsWith('alpha-note.md')).workspaceId, 'alpha');
  assert.equal(body.nodes.find(n => n.path.endsWith('beta-note.md')).workspaceId, 'beta');
  assert.equal(body.nodes.find(n => n.path.endsWith('loose.md')).workspaceId, '__unmapped');
});

test('SSE retries stateDir watcher after delayed creation and emits usage events', { timeout: 10000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-sse-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'config.json');
  const config = {
    vault: path.join(root, 'vault'),
    backupDir: path.join(root, 'backups'),
    configPath,
    projects: [],
    port: 0,
  };
  await fs.mkdir(path.join(config.vault, 'Owner'), { recursive: true });
  await fs.writeFile(path.join(config.vault, 'Owner', 'Policies.md'), '# Rules\nOk');
  await fs.writeFile(configPath, JSON.stringify({ vault: config.vault, backupDir: config.backupDir }));

  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.port = server.address().port;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));

  const { req, res } = await openSse(config.port, '/api/events');
  assert.equal(res.statusCode, 200);
  res.setEncoding('utf8');

  let buffer = '';
  const waitFor = (pattern, timeoutMs = 5000) => new Promise((resolve, reject) => {
    if (pattern.test(buffer)) return resolve(buffer);
    const timer = setTimeout(() => {
      res.off('data', onData);
      reject(new Error(`Timed out waiting for ${pattern} in:\n${buffer}`));
    }, timeoutMs);
    function onData(chunk) {
      buffer += chunk;
      if (pattern.test(buffer)) {
        clearTimeout(timer);
        res.off('data', onData);
        resolve(buffer);
      }
    }
    res.on('data', onData);
  });

  await waitFor(/event: connected\r?\ndata: \{"ok":true\}/);
  const stateDir = path.join(root, '.state');
  await fs.mkdir(stateDir, { recursive: true });
  const usageEvent = await waitFor(/event: usage\r?\ndata: \{/, 4000);
  assert.match(usageEvent, /event: usage/);

  req.destroy();
  res.destroy();
});

test('SSE usage events follow committed writes, not SQLite sidecar churn from reads', { timeout: 10000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-sse-usage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { vault: path.join(root, 'vault'), backupDir: path.join(root, 'backups'), configPath: path.join(root, 'config.json'), projects: [], port: 0 };
  const stateDir = path.join(root, '.state');
  await fs.mkdir(path.join(config.vault, 'Owner'), { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(config.configPath, JSON.stringify({ vault: config.vault, backupDir: config.backupDir }));
  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const { req, res } = await openSse(server.address().port, '/api/events');
  t.after(() => { req.destroy(); res.destroy(); });
  res.setEncoding('utf8');
  let buffer = '';
  res.on('data', chunk => { buffer += chunk; });
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
  await settle(300);

  await fs.writeFile(path.join(stateDir, 'usage-0123456789abcdef.sqlite-wal'), 'x');
  await fs.writeFile(path.join(stateDir, 'usage-0123456789abcdef.sqlite-shm'), 'x');
  await fs.rm(path.join(stateDir, 'usage-0123456789abcdef.sqlite-wal'));
  await settle(900);
  assert.doesNotMatch(buffer, /event: usage/);

  await fs.writeFile(path.join(stateDir, 'usage-0123456789abcdef.sqlite'), 'x');
  await settle(900);
  assert.match(buffer, /event: usage/);
});

test('reading activity from a real usage database emits no usage event; a logged write does', { timeout: 10000 }, async t => {
  const { recordUsage, recordWrite } = await import('../src/note-usage.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-sse-reads-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { vault: path.join(root, 'vault'), backupDir: path.join(root, 'backups'), configPath: path.join(root, 'config.json'), projects: [], port: 0 };
  await fs.mkdir(path.join(config.vault, 'Owner'), { recursive: true });
  await fs.writeFile(config.configPath, JSON.stringify({ vault: config.vault, backupDir: config.backupDir }));
  await recordUsage(config, [{ path: 'Agents/a.md', revision: 'r' }], 'read', 'claude');
  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { req, res } = await openSse(server.address().port, '/api/events');
  t.after(() => { req.destroy(); res.destroy(); });
  res.setEncoding('utf8');
  let buffer = '';
  res.on('data', chunk => { buffer += chunk; });
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
  await settle(300);
  for (let i = 0; i < 3; i++) {
    assert.equal((await (await fetch(`${origin}/api/activity?since=`)).json()).events.length, 1);
    assert.equal((await (await fetch(`${origin}/api/heat?window=7d`)).json()).counts.length, 1);
  }
  await settle(900);
  assert.doesNotMatch(buffer, /event: usage/);
  await recordWrite(config, 'Agents/a.md', 'omp');
  await settle(900);
  assert.match(buffer, /event: usage/);
});

test('a usage receipt reaches live views promptly while another connection holds the database open', { timeout: 10000 }, async t => {
  const { recordUsage } = await import('../src/note-usage.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-sse-held-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { vault: path.join(root, 'vault'), backupDir: path.join(root, 'backups'), configPath: path.join(root, 'config.json'), projects: [], port: 0 };
  await fs.mkdir(path.join(config.vault, 'Owner'), { recursive: true });
  await fs.writeFile(config.configPath, JSON.stringify({ vault: config.vault, backupDir: config.backupDir }));
  await recordUsage(config, [{ path: 'Agents/a.md', revision: 'r' }], 'read', 'claude');
  const stateDir = path.join(root, '.state');
  const file = path.join(stateDir, (await fs.readdir(stateDir)).find(name => /^usage-[0-9a-f]+\.sqlite$/.test(name)));
  // Another agent process, or the server answering an activity poll, has the database open when this receipt commits.
  const held = new DatabaseSync(file, { readOnly: true });
  held.prepare('SELECT COUNT(*) FROM events').get();
  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const { req, res } = await openSse(server.address().port, '/api/events');
  t.after(() => { req.destroy(); res.destroy(); });
  res.setEncoding('utf8');
  let buffer = '';
  res.on('data', chunk => { buffer += chunk; });
  await new Promise(resolve => setTimeout(resolve, 300));
  try {
    await recordUsage(config, [{ path: 'Agents/b.md', revision: 'r' }], 'context', 'omp');
    await new Promise(resolve => setTimeout(resolve, 1500));
  } finally { held.close(); } // closed before the temporary folder is removed
  assert.match(buffer, /event: usage/);
});

test('catalog events name real vault changes only, not reads', { timeout: 15000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-sse-reads-only-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { vault: path.join(root, 'vault'), backupDir: path.join(root, 'backups'), configPath: path.join(root, 'config.json'), projects: [], port: 0 };
  const note = name => path.join(config.vault, 'Agents', name);
  await fs.mkdir(path.join(config.vault, 'Agents'), { recursive: true });
  await fs.writeFile(config.configPath, JSON.stringify({ vault: config.vault, backupDir: config.backupDir }));
  await fs.writeFile(note('Old.md'), '# Old\r\nUnchanged for a day.\r\n');
  const dayAgo = new Date(Date.now() - 86400000);
  await fs.utimes(note('Old.md'), dayAgo, dayAgo);
  const server = createServer(config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const { req, res } = await openSse(server.address().port, '/api/events');
  t.after(() => { req.destroy(); res.destroy(); });
  res.setEncoding('utf8');
  let frames = [];
  res.on('data', chunk => { for (const match of chunk.matchAll(/event: catalog\r?\ndata: (.*)/g)) frames.push(JSON.parse(match[1]).changedPaths); });
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
  const after = async action => { frames = []; await action(); await settle(700); return frames; };
  await settle(300);

  // A read: Windows reports last-access and attribute changes; this sets the access time only, as a read does.
  const read = await after(async () => { await fs.readFile(note('Old.md'), 'utf8'); await fs.utimes(note('Old.md'), new Date(), dayAgo); });
  assert.deepEqual(read, []);
  const stamp = new Date(); // whole milliseconds, so the read below can set the same mtime back exactly
  const edit = await after(async () => { await fs.appendFile(note('Old.md'), 'Edited.\r\n'); await fs.utimes(note('Old.md'), stamp, stamp); });
  assert.equal(edit.length, 1);
  assert.ok(edit[0].includes('Agents/Old.md'));
  const created = await after(() => fs.writeFile(note('New.md'), '# New\r\n'));
  assert.ok(created.flat().includes('Agents/New.md'));
  const renamed = await after(() => fs.rename(note('New.md'), note('Moved.md')));
  assert.ok(renamed.flat().includes('Agents/New.md') && renamed.flat().includes('Agents/Moved.md'));
  const deleted = await after(() => fs.rm(note('Moved.md')));
  assert.ok(deleted.flat().includes('Agents/Moved.md'));
  // Reading the note after its edit is still not a change.
  assert.deepEqual(await after(() => fs.utimes(note('Old.md'), new Date(Date.now() + 5000), stamp)), []);
});
