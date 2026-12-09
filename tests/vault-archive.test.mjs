import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {zipSync, unzipSync} from 'fflate';
import {exportVaultArchive, previewVaultArchive, importVaultArchive, ARCHIVE_LIMITS} from '../src/vault-archive.mjs';
import {createServer} from '../src/server.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, label = 'axiom-archive-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), label));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const config = {
    vault: path.join(root, 'vault'), backupDir: path.join(root, 'backup'),
    configPath: path.join(root, 'config.json'), indexPath: path.join(root, 'index.json'),
    projects: [], workspaceNames: {}, workspaceGroups: {}, workspacePins: {},
  };
  await fs.mkdir(config.vault);
  await fs.writeFile(config.configPath, JSON.stringify(config, null, 2));
  const write = async (name, content) => {
    const file = path.join(config.vault, name);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, content);
  };
  return {root, config, write};
}

async function craft(sourceArchive, mutate) {
  const files = unzipSync(await fs.readFile(sourceArchive));
  await mutate(files);
  const target = `${sourceArchive}.crafted.zip`;
  await fs.writeFile(target, Buffer.from(zipSync(files, {level: 6})));
  return target;
}

test('export then import round-trips exact bytes and re-import skips identical', async t => {
  const source = await fixture(t);
  const bytes = {
    'Owner/Policies.md': Buffer.from('---\r\nstatus: current\r\n---\r\n# Policies\r\n\r\nGuarded writes only.\r\n', 'utf8'),
    'Agents/Memory/General/note.md': Buffer.from('# Note\n\nUse the vault.\n', 'utf8'),
    'Agents/Memory/Projects/deep/nested.md': Buffer.from('# Nested\n', 'utf8'),
    'Assets/data.bin': Buffer.from([0xef, 0x00, 0x11, 0xff, 0x33]),
    'empty.md': Buffer.alloc(0),
  };
  for (const [name, content] of Object.entries(bytes)) await source.write(name, content);
  const archivePath = path.join(source.root, 'portable.zip');
  const exported = await exportVaultArchive(source.config, archivePath);
  assert.equal(exported.entries, 5);
  assert.equal(exported.sha256, sha256(await fs.readFile(archivePath)));
  assert.equal(exported.size, (await fs.stat(archivePath)).size);
  assert.match(exported.archiveId, /^[a-f0-9]{8}$/);

  const target = await fixture(t);
  const preview = await previewVaultArchive(target.config, archivePath);
  assert.equal(preview.archiveSha256, exported.sha256);
  assert.deepEqual(preview.counts, {entries: 5, additions: 5, identical: 0, conflicts: 0});
  assert.deepEqual(preview.conflicts, []);
  assert.equal(preview.identical.length, 0);
  assert.deepEqual([...preview.additions].sort(), Object.keys(bytes).sort());

  const applied = await importVaultArchive(target.config, archivePath);
  assert.equal(applied.applied, 5);
  assert.equal(applied.skipped, 0);
  assert.equal(applied.conflictsResolved, 0);
  await fs.access(path.join(applied.snapshot, 'manifest.json'));
  for (const [name, content] of Object.entries(bytes)) {
    assert.deepEqual(await fs.readFile(path.join(target.config.vault, name)), content, name);
  }

  const again = await importVaultArchive(target.config, archivePath);
  assert.deepEqual({applied: again.applied, skipped: again.skipped, conflictsResolved: again.conflictsResolved}, {applied: 0, skipped: 5, conflictsResolved: 0});
});

test('import adds only missing notes and leaves identical files alone', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  await source.write('Owner/b.md', '# B\n');
  await source.write('Owner/c.md', '# C\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);

  const target = await fixture(t);
  await target.write('Owner/a.md', '# A\n');
  const preview = await previewVaultArchive(target.config, archivePath);
  assert.deepEqual(preview.counts, {entries: 3, additions: 2, identical: 1, conflicts: 0});
  const applied = await importVaultArchive(target.config, archivePath);
  assert.equal(applied.applied, 2);
  assert.equal(applied.skipped, 1);
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/a.md'), 'utf8'), '# A\n');
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/b.md'), 'utf8'), '# B\n');
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/c.md'), 'utf8'), '# C\n');
});

test('owner and agent Markdown conflicts merge through the injected model', async t => {
  const source = await fixture(t);
  await source.write('Owner/Decisions.md', '---\nstatus: current\n---\n# Decisions\n\nShip on Friday.\n');
  await source.write('Agents/Memory/General/guide.md', '# Guide\n\nUse guarded tools.\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);

  const target = await fixture(t);
  await target.write('Owner/Decisions.md', '---\nstatus: current\n---\n# Decisions\n\nShip on Monday.\n');
  await target.write('Agents/Memory/General/guide.md', '# Guide\n\nUse guarded tools carefully.\n');
  const preview = await previewVaultArchive(target.config, archivePath);
  assert.deepEqual(preview.counts, {entries: 2, additions: 0, identical: 0, conflicts: 2});
  assert.deepEqual(new Set(preview.conflicts.map(conflict => `${conflict.owner}:${conflict.kind}`)), new Set(['owner:markdown', 'agent:markdown']));
  for (const conflict of preview.conflicts) {
    assert.match(conflict.localSha, /^[a-f0-9]{64}$/);
    assert.match(conflict.incomingSha, /^[a-f0-9]{64}$/);
    assert.notEqual(conflict.localSha, conflict.incomingSha);
    assert.ok(conflict.size > 0);
  }

  const calls = [];
  const merged = {
    'Owner/Decisions.md': '---\nstatus: current\n---\n# Decisions\n\nShip on Friday or Monday; owner decides.\n',
    'Agents/Memory/General/guide.md': '# Guide\n\nUse guarded tools carefully.\n',
  };
  const result = await importVaultArchive(target.config, archivePath, {
    provider: 'fake-provider',
    model: 'merge-model',
    invokeModel: async (prompt, overrides) => {
      calls.push({prompt, overrides});
      const note = Object.keys(merged).find(name => prompt.includes(`Note path: ${name}`));
      const payload = {mergedContent: merged[note], rationale: 'Combined both versions.'};
      return calls.length === 1
        ? {text: '```json\n' + JSON.stringify(payload) + '\n```'}
        : {text: JSON.stringify(payload)};
    },
  });
  assert.equal(result.conflictsResolved, 2);
  assert.equal(result.applied, 2);
  assert.equal(calls.length, 2);
  const decisionsCall = calls.find(call => call.prompt.includes('Note path: Owner/Decisions.md'));
  assert.equal(decisionsCall.overrides.provider, 'fake-provider');
  assert.equal(decisionsCall.overrides.model, 'merge-model');
  assert.ok(decisionsCall.prompt.includes('Ship on Monday.'), 'prompt carries the local version');
  assert.ok(decisionsCall.prompt.includes('Ship on Friday.'), 'prompt carries the incoming version');
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/Decisions.md'), 'utf8'), '---\r\nstatus: current\r\n---\r\n# Decisions\r\n\r\nShip on Friday or Monday; owner decides.\r\n');
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Agents/Memory/General/guide.md'), 'utf8'), merged['Agents/Memory/General/guide.md'].replace(/\n/g, '\r\n'));
});

test('non-Markdown conflicts keep both files, and resolveConflicts false never calls the model', async t => {
  const source = await fixture(t);
  await source.write('Assets/logo.bin', Buffer.from([1, 2, 3]));
  await source.write('Owner/plan.md', '# Plan\n\nArchive first.\n');
  const archivePath = path.join(source.root, 'portable.zip');
  const exported = await exportVaultArchive(source.config, archivePath);

  const target = await fixture(t);
  await target.write('Assets/logo.bin', Buffer.from([9, 9, 9]));
  await target.write('Owner/plan.md', '# Plan\n\nLive first.\n');
  const result = await importVaultArchive(target.config, archivePath, {
    resolveConflicts: false,
    invokeModel: () => { throw new Error('model must not be called'); },
  });
  assert.equal(result.applied, 2);
  assert.equal(result.conflictsResolved, 0);
  assert.deepEqual(await fs.readFile(path.join(target.config.vault, 'Assets/logo.bin')), Buffer.from([9, 9, 9]));
  assert.deepEqual(await fs.readFile(path.join(target.config.vault, `Assets/logo.imported-${exported.archiveId}.bin`)), Buffer.from([1, 2, 3]));
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/plan.md'), 'utf8'), '# Plan\n\nLive first.\n');
  assert.equal(await fs.readFile(path.join(target.config.vault, `Owner/plan.imported-${exported.archiveId}.md`), 'utf8'), '# Plan\n\nArchive first.\n');
});

test('a model failure leaves the vault and config untouched with no partial writes', async t => {
  const source = await fixture(t);
  await source.write('Owner/Decisions.md', '# Decisions\n\nShip on Friday.\n');
  await source.write('Agents/Memory/General/new.md', '# New\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);

  const target = await fixture(t);
  await target.write('Owner/Decisions.md', '# Decisions\n\nShip on Monday.\n');
  const beforeConfig = await fs.readFile(target.config.configPath);
  await assert.rejects(importVaultArchive(target.config, archivePath, {
    invokeModel: () => { throw new Error('model down'); },
  }), /model down/);
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/Decisions.md'), 'utf8'), '# Decisions\n\nShip on Monday.\n');
  await assert.rejects(fs.access(path.join(target.config.vault, 'Agents/Memory/General/new.md')));
  assert.deepEqual(await fs.readFile(target.config.configPath), beforeConfig);
  await assert.rejects(fs.access(path.join(target.config.backupDir, 'snapshots')));
});

test('corrupt entry bytes, corrupt settings and traversal or extra members are rejected', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);

  const corruptEntry = await craft(archivePath, files => { files['vault/Owner/a.md'] = Buffer.from('# tampered\n'); });
  await assert.rejects(previewVaultArchive(source.config, corruptEntry), /checksum mismatch/);
  await assert.rejects(importVaultArchive(source.config, corruptEntry), /checksum mismatch/);

  const corruptSettings = await craft(archivePath, files => { files['workspace-settings.json'] = Buffer.from('{"version":1,"workspaceNames":{"x":"y"}}'); });
  await assert.rejects(previewVaultArchive(source.config, corruptSettings), /checksum mismatch: workspace settings/);

  const traversal = await craft(archivePath, files => {
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    manifest.entries[0].path = '../evil.md';
    delete files['vault/Owner/a.md'];
    files['vault/../evil.md'] = Buffer.from('# evil\n');
    files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2));
  });
  await assert.rejects(previewVaultArchive(source.config, traversal), /Unsafe archive entry/);

  const extra = await craft(archivePath, files => { files['evil.txt'] = Buffer.from('outside payload'); });
  await assert.rejects(previewVaultArchive(source.config, extra), /Unexpected archive member/);

  const nonPortable = await craft(archivePath, files => {
    const settings = JSON.parse(Buffer.from(files['workspace-settings.json']).toString('utf8'));
    settings.projects = [{id: 'p', root: 'C:/secret/root'}];
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    files['workspace-settings.json'] = Buffer.from(JSON.stringify(settings, null, 2) + '\r\n');
    manifest.settingsSha256 = sha256(files['workspace-settings.json']);
    files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2));
  });
  await assert.rejects(previewVaultArchive(source.config, nonPortable), /non-portable keys/);
});

test('hidden segments and .trash never enter the archive', async t => {
  const source = await fixture(t);
  await source.write('Keep/note.md', '# Kept\n');
  await source.write('.gitignore', 'ignored');
  await source.write('Secret/.hidden.md', '# hidden\n');
  await source.write('Vault/.trash/inner.md', '# trashed\n');
  const archivePath = path.join(source.root, 'portable.zip');
  const exported = await exportVaultArchive(source.config, archivePath);
  assert.equal(exported.entries, 1);
  const files = unzipSync(await fs.readFile(archivePath));
  const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
  assert.deepEqual(manifest.entries.map(entry => entry.path), ['Keep/note.md']);
  assert.equal(manifest.entryTotal, 1);
});

test('settings export only portable keys and import merges without clobbering local values', async t => {
  const source = await fixture(t);
  const raw = JSON.parse(await fs.readFile(source.config.configPath, 'utf8'));
  raw.projects = [{id: 'proj', root: path.join(source.root, 'proj'), name: 'Proj'}];
  raw.apiKey = 'secret-key-material';
  raw.workspaceNames = {global: 'Brain', extra: 'Team'};
  raw.workspaceGroups = {extra: 'home'};
  raw.workspacePins = {global: ['Owner/a.md', 'Owner/b.md'], personal: ['Owner/c.md']};
  await fs.writeFile(source.config.configPath, JSON.stringify(raw, null, 2));
  await source.write('Owner/a.md', '# A\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);
  const files = unzipSync(await fs.readFile(archivePath));
  const settingsText = Buffer.from(files['workspace-settings.json']).toString('utf8');
  const settings = JSON.parse(settingsText);
  assert.deepEqual(Object.keys(settings).sort(), ['version', 'workspaceGroups', 'workspaceNames', 'workspacePins']);
  assert.ok(!('projects' in settings));
  assert.ok(!settingsText.includes('secret-key-material'));
  assert.ok(!settingsText.includes(path.join(source.root, 'proj')));

  const target = await fixture(t);
  const targetRaw = JSON.parse(await fs.readFile(target.config.configPath, 'utf8'));
  targetRaw.projects = [{id: 'localproj', root: path.join(target.root, 'localproj')}];
  targetRaw.workspaceNames = {global: 'LocalBrain'};
  targetRaw.workspacePins = {global: ['Owner/a.md']};
  await fs.writeFile(target.config.configPath, JSON.stringify(targetRaw, null, 2));
  await target.write('Owner/a.md', '# A\n');
  await importVaultArchive(target.config, archivePath);
  assert.ok((await fs.readFile(target.config.configPath)).includes(Buffer.from('\r\n')), 'config JSON is written with CRLF');
  const mergedRaw = JSON.parse(await fs.readFile(target.config.configPath, 'utf8'));
  assert.equal(mergedRaw.workspaceNames.global, 'LocalBrain', 'local scalar stays local');
  assert.equal(mergedRaw.workspaceNames.extra, 'Team');
  assert.equal(mergedRaw.workspaceGroups.extra, 'home');
  assert.deepEqual(mergedRaw.workspacePins.global, ['Owner/a.md', 'Owner/b.md'], 'pin arrays union');
  assert.deepEqual(mergedRaw.workspacePins.personal, ['Owner/c.md']);
  assert.equal(mergedRaw.projects[0].id, 'localproj', 'projects untouched');
  assert.ok(!('apiKey' in mergedRaw));
});

test('archive limits are the documented fixture constants', () => {
  assert.deepEqual({...ARCHIVE_LIMITS}, {maxEntries: 20000, maxExtractedBytes: 512 * 1024 * 1024, maxCompressedBytes: 256 * 1024 * 1024});
});

// Rewrite one central-directory declared size: the filter sees the declared bytes without decompressing.
async function patchDeclaredSize(archivePath, member, declaredSize) {
  const z = Buffer.from(await fs.readFile(archivePath));
  const eocd = z.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdOffset = z.readUInt32LE(eocd + 16);
  let p = cdOffset;
  while (p + 46 <= z.length && z.readUInt32LE(p) === 0x02014b50) {
    const nameLen = z.readUInt16LE(p + 28), extraLen = z.readUInt16LE(p + 30), commentLen = z.readUInt16LE(p + 32);
    const localOffset = z.readUInt32LE(p + 42);
    if (z.slice(p + 46, p + 46 + nameLen).toString() === member) {
      z.writeUInt32LE(declaredSize, p + 24);
      z.writeUInt32LE(declaredSize, localOffset + 22);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  const out = `${archivePath}.oversize.zip`;
  await fs.writeFile(out, z);
  return out;
}

test('declared oversized entries are rejected before decompression', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);
  // The payload bytes stay tiny while both local and central headers lie about the
  // extracted size. The pre-count or the ZIP validator must reject it without inflating it.
  const oversized = await patchDeclaredSize(archivePath, 'vault/Owner/a.md', 600 * 1024 * 1024);
  await assert.rejects(previewVaultArchive(source.config, oversized), /exceeds the 512 MiB extracted limit|invalid zip data/);
  await assert.rejects(importVaultArchive(source.config, oversized), /exceeds the 512 MiB extracted limit|invalid zip data/);
});

test('an oversized central directory is rejected before decompression', async t => {
  const source = await fixture(t);
  const members = Object.fromEntries(Array.from({length: ARCHIVE_LIMITS.maxEntries + 3}, (_, i) => [`f${i}`, Uint8Array.of(1)]));
  const bomb = path.join(source.root, 'count-bomb.zip');
  await fs.writeFile(bomb, Buffer.from(zipSync(members, {level: 0})));
  await assert.rejects(previewVaultArchive(source.config, bomb), /more than 20000 entries/);
});

test('vault drift after AI resolution aborts before any write or snapshot', async t => {
  const source = await fixture(t);
  await source.write('Owner/Decisions.md', '# Decisions\n\nShip on Friday.\n');
  await source.write('Owner/new.md', '# New\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);

  const target = await fixture(t);
  await target.write('Owner/Decisions.md', '# Decisions\n\nShip on Monday.\n');
  await assert.rejects(importVaultArchive(target.config, archivePath, {
    invokeModel: async () => {
      // Simulate an external writer that ignores the rule-level lock.
      await target.write('Owner/new.md', '# New\n');
      await target.write('Owner/Decisions.md', '# Decisions\n\nShip on Wednesday.\n');
      return {text: JSON.stringify({mergedContent: '# Decisions\n\nMerged.\n', rationale: 'Combined.'})};
    },
  }), /Vault changed during import preparation/);
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/Decisions.md'), 'utf8'), '# Decisions\n\nShip on Wednesday.\n', 'merged content never lands');
  await assert.rejects(fs.access(path.join(target.config.backupDir, 'snapshots')), {code: 'ENOENT'});
});

test('desktop archive endpoints require a human session and preview before apply', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);
  const target = await fixture(t);
  const server = createServer(target.config);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(`${base}/api/editor-session`)).json()).token;
  const post = (route, body) => fetch(base + route, {method: 'POST', headers: {origin: base, 'content-type': 'application/json', 'x-shared-brain-csrf': token}, body: JSON.stringify(body)});
  const denied = await post('/api/archive/import/apply', {archivePath, aiResolve: false});
  assert.equal(denied.status, 400);
  const preview = await post('/api/archive/import/preview', {archivePath});
  assert.equal(preview.status, 200);
  const previewData = await preview.json();
  assert.equal(previewData.counts.additions, 1);
  const applied = await post('/api/archive/import/apply', {archivePath, archiveSha256: previewData.archiveSha256, aiResolve: true});
  assert.equal(applied.status, 200);

  assert.equal((await applied.json()).applied, 1);
  assert.equal(await fs.readFile(path.join(target.config.vault, 'Owner/a.md'), 'utf8'), '# A\n');
});

test('case-colliding manifest paths are rejected before import', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);
  const colliding = await craft(archivePath, files => {
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    const original = manifest.entries[0];
    manifest.entries.push({path: 'OWNER/A.MD', sha256: original.sha256, size: original.size});
    manifest.entryTotal = manifest.entries.length;
    files['vault/OWNER/A.MD'] = files[`vault/${original.path}`];
    files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2));
  });
  await assert.rejects(previewVaultArchive(source.config, colliding), /case-colliding path/);
  await assert.rejects(importVaultArchive(source.config, colliding), /case-colliding path/);
});

test('Markdown entries larger than 2 MiB are rejected at verification', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  const archivePath = path.join(source.root, 'portable.zip');
  await exportVaultArchive(source.config, archivePath);
  const oversized = await craft(archivePath, files => {
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 0x61);
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    manifest.entries.push({path: 'Owner/big.md', sha256: sha256(bytes), size: bytes.length});
    manifest.entryTotal = manifest.entries.length;
    files['vault/Owner/big.md'] = bytes;
    files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2));
  });
  await assert.rejects(previewVaultArchive(source.config, oversized), /2 MiB Markdown limit: Owner\/big\.md/);
  await assert.rejects(importVaultArchive(source.config, oversized), /2 MiB Markdown limit: Owner\/big\.md/);
  await assert.rejects(fs.access(path.join(source.config.vault, 'Owner/big.md')), {code: 'ENOENT'});
});

test('an archive file over the compressed limit is rejected by stat before reading', async t => {
  const source = await fixture(t);
  const huge = path.join(source.root, 'huge.zip');
  await fs.writeFile(huge, Buffer.alloc(0));
  // Sparse length far above Node's max Buffer: only the stat gate can answer, so a
  // readFile-first implementation would fail with ERR_FS_FILE_TOO_LARGE instead.
  await fs.truncate(huge, ARCHIVE_LIMITS.maxCompressedBytes + 5 * 1024 * 1024 * 1024);
  assert.ok((await fs.stat(huge)).size > ARCHIVE_LIMITS.maxCompressedBytes);
  await assert.rejects(previewVaultArchive(source.config, huge), /exceeds the 256 MiB compressed limit/);
  await assert.rejects(importVaultArchive(source.config, huge), /exceeds the 256 MiB compressed limit/);
});

test('export refuses outputs inside the live vault', async t => {
  const source = await fixture(t);
  await source.write('Owner/a.md', '# A\n');
  await assert.rejects(exportVaultArchive(source.config, source.config.vault), /outside the live vault/);
  await assert.rejects(exportVaultArchive(source.config, path.join(source.config.vault, 'transfer.zip')), /outside the live vault/);
  await assert.rejects(exportVaultArchive(source.config, path.join(source.config.vault, 'Nested/transfer.zip')), /outside the live vault/);
  await assert.rejects(fs.access(path.join(source.config.vault, 'transfer.zip')), {code: 'ENOENT'});
  const outside = await exportVaultArchive(source.config, path.join(source.root, 'portable.zip'));
  assert.equal(outside.entries, 1);
  assert.equal((await fs.stat(path.join(source.root, 'portable.zip'))).size, outside.size);
});
