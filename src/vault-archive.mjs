import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {zipSync, unzipSync} from 'fflate';
import {locked, safePath, hash, crlf, backupUnlocked} from './memory.mjs';
import {REVIEW_LEDGER_PATH, parseReviewLedger} from './note-reviews.mjs';
import {WORKSPACE_ICONS_PATH, parseWorkspaceIcons} from './workspace-icons.mjs';
import {invokeModel} from './optimizer.mjs';

export const ARCHIVE_LIMITS = Object.freeze({
  maxEntries: 20000,
  maxExtractedBytes: 512 * 1024 * 1024,
  maxCompressedBytes: 256 * 1024 * 1024,
});
const MANIFEST_PATH = 'manifest.json';
const SETTINGS_PATH = 'workspace-settings.json';
const PORTABLE_SETTINGS_KEYS = ['workspaceNames', 'workspaceGroups', 'workspacePins'];
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const missing = error => error?.code === 'ENOENT';
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Same segment rules as memory.safePath: forward-slash relative, no hidden, traversal, reserved or malformed segments.
const safeEntryPath = relative => {
  if (typeof relative !== 'string' || !relative || relative.length > 512 ||
    relative.includes('\\') || relative.includes(':') || relative.includes('\0') ||
    relative.startsWith('/') || path.isAbsolute(relative)) return false;
  return relative.split('/').every(part =>
    part && part !== '.' && part !== '..' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith(' ') &&
    !/[<>"|?*]/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part));
};

const excludedSegment = relative => relative.split('/').some(part => part.startsWith('.') || part.toLowerCase() === '.trash');

async function atomicWrite(target, bytes) {
  await fs.mkdir(path.dirname(target), {recursive: true});
  const temporary = `${target}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, bytes, {flag: 'wx'}); await fs.rename(temporary, target); }
  finally { await fs.rm(temporary, {force: true}); }
}

// Portable settings carry only workspace presentation; never projects, roots or keys.
function checkPortableSettings(settings) {
  if (!plainObject(settings) || settings.version !== 1) throw new Error('Invalid workspace settings payload.');
  if (Object.keys(settings).some(key => key !== 'version' && !PORTABLE_SETTINGS_KEYS.includes(key))) {
    throw new Error('Workspace settings payload carries non-portable keys.');
  }
  const out = {version: 1};
  for (const key of PORTABLE_SETTINGS_KEYS) {
    const value = plainObject(settings[key]) ? settings[key] : {};
    for (const [id, item] of Object.entries(value)) {
      if (key === 'workspacePins') {
        if (!(Array.isArray(item) && item.every(pin => typeof pin === 'string'))) throw new Error(`Invalid ${key} entry for ${id}.`);
      } else if (typeof item !== 'string') throw new Error(`Invalid ${key} entry for ${id}.`);
    }
    out[key] = value;
  }
  return out;
}

async function readPortableSettings(config) {
  let raw = {};
  if (config.configPath) {
    const bytes = await fs.readFile(config.configPath).catch(error => { if (missing(error)) return null; throw error; });
    if (bytes) raw = JSON.parse(bytes.toString('utf8'));
  }
  return checkPortableSettings({version: 1, workspaceNames: raw.workspaceNames || {}, workspaceGroups: raw.workspaceGroups || {}, workspacePins: raw.workspacePins || {}});
}

async function vaultEntryPaths(vault) {
  const root = await fs.lstat(vault);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Vault root must be an ordinary directory.');
  const paths = [];
  const walk = async relative => {
    for (const entry of await fs.readdir(path.join(vault, relative), {withFileTypes: true})) {
      if (entry.isSymbolicLink()) throw new Error(`Archive refuses links: ${entry.name}`);
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (excludedSegment(rel)) continue;
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile()) paths.push(rel);
    }
  };
  await walk('');
  return paths.sort((a, b) => a.localeCompare(b));
}

export async function exportVaultArchive(config, outputPath) {
  // The engine-level rule keeps CLI exports out of the vault, matching the HTTP endpoint.
  const target = path.resolve(outputPath);
  const vaultRelative = path.relative(path.resolve(config.vault), target);
  if (vaultRelative === '' || (!vaultRelative.startsWith('..' + path.sep) && vaultRelative !== '..' && !path.isAbsolute(vaultRelative))) {
    throw new Error('Export the archive outside the live vault.');
  }
  const relPaths = await vaultEntryPaths(config.vault);
  if (relPaths.length > ARCHIVE_LIMITS.maxEntries) throw new Error(`Vault has more than ${ARCHIVE_LIMITS.maxEntries} files; archive export refuses.`);
  const payload = {};
  const entries = [];
  let extracted = 0;
  for (const rel of relPaths) {
    const bytes = await fs.readFile(path.join(config.vault, rel));
    extracted += bytes.length;
    if (extracted > ARCHIVE_LIMITS.maxExtractedBytes) throw new Error('Vault content exceeds the 512 MiB archive limit.');
    entries.push({path: rel, sha256: hash(bytes), size: bytes.length});
    payload[`vault/${rel}`] = bytes;
  }
  const settings = await readPortableSettings(config);
  const settingsBytes = Buffer.from(crlf(JSON.stringify(settings, null, 2) + '\n'), 'utf8');
  const manifest = {
    version: 1,
    archiveId: randomUUID().slice(0, 8),
    created: new Date().toISOString(),
    sourceVaultId: hash(config.vault),
    settingsSha256: hash(settingsBytes),
    entryTotal: entries.length,
    entries,
  };
  payload[SETTINGS_PATH] = settingsBytes;
  payload[MANIFEST_PATH] = Buffer.from(crlf(JSON.stringify(manifest, null, 2) + '\n'), 'utf8');
  const archive = Buffer.from(zipSync(payload, {level: 6}));
  if (archive.length > ARCHIVE_LIMITS.maxCompressedBytes) throw new Error('Archive exceeds the 256 MiB compressed limit.');
  await atomicWrite(target, archive);
  return {archivePath: target, archiveId: manifest.archiveId, entries: entries.length, settingsSha256: manifest.settingsSha256, sha256: hash(archive), size: archive.length};
}

// Full verification: limits, manifest shape, member allowlist, per-entry bytes and settings hash.
async function readArchive(archivePath) {
  const resolved = path.resolve(archivePath);
  const {size} = await fs.stat(resolved);
  if (size > ARCHIVE_LIMITS.maxCompressedBytes) throw new Error('Archive exceeds the 256 MiB compressed limit.');
  const archive = await fs.readFile(resolved);
  if (archive.length > ARCHIVE_LIMITS.maxCompressedBytes) throw new Error('Archive exceeds the 256 MiB compressed limit.');
  // Central-directory pass with filter(false): entry count and declared originalSize are
  // rejected before a single entry is decompressed, bounding memory against zip bombs.
  let total = 0, declared = 0;
  try {
    unzipSync(archive, {filter: file => {
      total++;
      declared += file.originalSize || 0;
      return false;
    }});
  } catch (error) { throw new Error(`Archive cannot be read: ${error.message}`); }
  if (total > ARCHIVE_LIMITS.maxEntries + 2) throw new Error(`Archive declares more than ${ARCHIVE_LIMITS.maxEntries} entries.`);
  if (declared > ARCHIVE_LIMITS.maxExtractedBytes) throw new Error('Archive content exceeds the 512 MiB extracted limit.');
  let files;
  try { files = unzipSync(archive); }
  catch (error) { throw new Error(`Archive cannot be read: ${error.message}`); }
  if (!files[MANIFEST_PATH] || !files[SETTINGS_PATH]) throw new Error('Archive is missing manifest.json or workspace-settings.json.');
  const manifest = JSON.parse(Buffer.from(files[MANIFEST_PATH]).toString('utf8'));
  if (manifest.version !== 1 || !/^[a-f0-9]{8}$/.test(manifest.archiveId || '') ||
    !/^[a-f0-9]{64}$/.test(manifest.sourceVaultId || '') ||
    !Array.isArray(manifest.entries) || manifest.entryTotal !== manifest.entries.length) throw new Error('Invalid archive manifest.');
  if (manifest.entries.length > ARCHIVE_LIMITS.maxEntries) throw new Error(`Archive declares more than ${ARCHIVE_LIMITS.maxEntries} entries.`);
  const memberNames = new Set(manifest.entries.map(entry => `vault/${entry.path}`));
  if (memberNames.size !== manifest.entries.length) throw new Error('Archive manifest lists a path twice.');
  for (const name of Object.keys(files)) {
    if (name !== MANIFEST_PATH && name !== SETTINGS_PATH && !memberNames.has(name)) throw new Error(`Unexpected archive member: ${name}`);
  }
  const entries = [];
  const caseKeys = new Set();
  let extracted = 0;
  for (const entry of manifest.entries) {
    if (!safeEntryPath(entry.path) || !/^[a-f0-9]{64}$/.test(entry.sha256 || '') || !Number.isInteger(entry.size) || entry.size < 0) throw new Error(`Unsafe archive entry: ${entry.path}`);
    // Windows vaults resolve paths case-insensitively; two entries that collide would overwrite each other.
    const caseKey = entry.path.toLowerCase();
    if (caseKeys.has(caseKey)) throw new Error(`Archive manifest lists a case-colliding path: ${entry.path}`);
    caseKeys.add(caseKey);
    const bytes = files[`vault/${entry.path}`];
    if (!bytes) throw new Error(`Archive is missing: ${entry.path}`);
    if (bytes.length !== entry.size || hash(bytes) !== entry.sha256) throw new Error(`Archive checksum mismatch: ${entry.path}`);
    if (/\.md$/i.test(entry.path) && bytes.length > MAX_NOTE_BYTES) throw new Error(`Archive entry exceeds the 2 MiB Markdown limit: ${entry.path}`);
    extracted += bytes.length;
    if (extracted > ARCHIVE_LIMITS.maxExtractedBytes) throw new Error('Archive content exceeds the 512 MiB extracted limit.');
    entries.push({path: entry.path, sha256: entry.sha256, size: entry.size, bytes: Buffer.from(bytes)});
  }
  const settingsBytes = Buffer.from(files[SETTINGS_PATH]);
  if (hash(settingsBytes) !== manifest.settingsSha256) throw new Error('Archive checksum mismatch: workspace settings.');
  const settings = checkPortableSettings(JSON.parse(settingsBytes.toString('utf8')));
  return {archiveSha256: hash(archive), archiveId: manifest.archiveId, sourceVaultId: manifest.sourceVaultId, settings, entries};
}

async function classifyEntries(config, entries) {
  const additions = [], identical = [], conflicts = [];
  for (const entry of entries) {
    const full = await safePath(config.vault, entry.path, true);
    let local = null;
    try { local = await fs.readFile(full); }
    catch (error) { if (!missing(error)) throw error; }
    if (local === null) { additions.push(entry); continue; }
    const localSha = hash(local);
    if (localSha === entry.sha256) identical.push(entry.path);
    else conflicts.push({path: entry.path, owner: entry.path.startsWith('Agents/') ? 'agent' : 'owner',
      localSha, incomingSha: entry.sha256, size: entry.size, kind: /\.md$/i.test(entry.path) ? 'markdown' : 'file',
      localBytes: local, bytes: entry.bytes});
  }
  return {additions, identical, conflicts};
}

// Signatures of local state per path; any appearance/disappearance/hash change between
// two classifications is drift. Returns the offending path, or null when plans agree.
function planDrift(before, after) {
  const state = plan => {
    const map = new Map();
    for (const entry of plan.additions) map.set(entry.path, 'missing');
    for (const rel of plan.identical) map.set(rel, 'identical');
    for (const conflict of plan.conflicts) map.set(conflict.path, `conflict:${conflict.localSha}`);
    return map;
  };
  const left = state(before), right = state(after);
  if (left.size !== right.size) return 'entry set changed';
  for (const [rel, value] of left) if (right.get(rel) !== value) return rel;
  return null;
}

export async function previewVaultArchive(config, archivePath) {
  const archive = await readArchive(archivePath);
  const {additions, identical, conflicts} = await classifyEntries(config, archive.entries);
  return {
    archiveSha256: archive.archiveSha256,
    archiveId: archive.archiveId,
    sourceVaultId: archive.sourceVaultId,
    counts: {entries: archive.entries.length, additions: additions.length, identical: identical.length, conflicts: conflicts.length},
    additions: additions.map(entry => entry.path),
    identical,
    conflicts: conflicts.map(({path, owner, localSha, incomingSha, size, kind}) => ({path, owner, localSha, incomingSha, size, kind})),
  };
}

function mergePrompt(conflict) {
  return [
    'Merge two versions of a Markdown note from the Axiom shared-memory vault.',
    `Note path: ${conflict.path}`,
    `Owner: ${conflict.owner}`,
    'The local version below is the current live note. The incoming version comes from a portable archive of the same vault.',
    '',
    'Respond with ONLY a JSON object of this exact shape:',
    '{"mergedContent": "<the complete merged Markdown note>", "rationale": "<one or two sentences>"}',
    '',
    'Rules:',
    '- Preserve every fact, evidence link, date and decision from both versions.',
    '- When versions contradict, prefer the local live statement and name the contradiction in the rationale.',
    '- Keep the frontmatter and heading structure; invent nothing.',
    '- mergedContent must be the full final note text, not a diff.',
    '',
    '## Local version (current live note)',
    '',
    conflict.localBytes.toString('utf8'),
    '',
    '## Incoming version (from the archive)',
    '',
    conflict.bytes.toString('utf8'),
  ].join('\n');
}

export function parseArchiveMerge(rawText) {
  const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
  if (!trimmed) throw new Error('Model returned an empty response.');
  const candidates = [trimmed];
  for (const match of trimmed.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi)) candidates.push(match[1].trim());
  const first = trimmed.indexOf('{'), last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    let parsed;
    try { parsed = JSON.parse(candidate); } catch { continue; }
    if (plainObject(parsed) && typeof parsed.mergedContent === 'string' && parsed.mergedContent.trim() && typeof parsed.rationale === 'string') {
      if (Buffer.byteLength(parsed.mergedContent, 'utf8') > MAX_NOTE_BYTES) throw new Error('Merged note exceeds the 2 MiB Markdown limit.');
      return {mergedContent: parsed.mergedContent, rationale: parsed.rationale};
    }
  }
  throw new Error('Model response did not contain a JSON object with mergedContent and rationale.');
}

async function validateSpecialNote(relative, content) {
  if (relative.toLowerCase() === REVIEW_LEDGER_PATH.toLowerCase()) parseReviewLedger(content);
  if (relative.toLowerCase() === WORKSPACE_ICONS_PATH.toLowerCase()) await parseWorkspaceIcons(content);
}

async function mergeMarkdownConflict(runModel, conflict, {provider, model, signal}) {
  const response = await runModel(mergePrompt(conflict), {provider, model, signal});
  const text = typeof response === 'string' ? response : response?.text;
  const parsed = parseArchiveMerge(text);
  const mergedContent = crlf(parsed.mergedContent);
  await validateSpecialNote(conflict.path, mergedContent);
  return {path: conflict.path, localBytes: conflict.localBytes, mergedContent, rationale: parsed.rationale};
}

async function uniqueSuffixPath(config, relative, archiveId) {
  const directory = path.dirname(relative), base = path.basename(relative);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (let n = 0; ; n++) {
    const candidate = `${directory === '.' ? '' : directory + '/'}${stem}.imported-${archiveId}${n ? `-${n}` : ''}${ext}`;
    const full = await safePath(config.vault, candidate, true);
    try { await fs.access(full); }
    catch { return candidate; }
  }
}

// Add missing keys and union pin arrays; local scalar values always stay local.
function mergePortableSettings(raw, incoming) {
  let changed = false;
  for (const key of PORTABLE_SETTINGS_KEYS) {
    const local = plainObject(raw[key]) ? raw[key] : null;
    if (!local) {
      if (Object.keys(incoming[key]).length) { raw[key] = incoming[key]; changed = true; }
      continue;
    }
    if (key === 'workspacePins') {
      for (const [id, pins] of Object.entries(incoming.workspacePins)) {
        if (!Array.isArray(local[id])) { local[id] = [...pins]; changed = true; continue; }
        const seen = new Set(local[id]);
        for (const pin of pins) if (!seen.has(pin)) { local[id].push(pin); changed = true; }
      }
    } else {
      for (const [id, value] of Object.entries(incoming[key])) {
        if (!Object.hasOwn(local, id)) { local[id] = value; changed = true; }
      }
    }
  }
  return changed ? raw : null;
}

export async function importVaultArchive(config, archivePath, options = {}) {
  const {resolveConflicts = true, provider, model, signal, expectedArchiveSha256} = options;
  if (typeof resolveConflicts !== 'boolean') throw new Error('resolveConflicts must be true or false.');
  if (expectedArchiveSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedArchiveSha256 || '')) throw new Error('Expected archive checksum must be a SHA-256 hex value.');
  const runModel = typeof options.invokeModel === 'function'
    ? options.invokeModel
    : (prompt, overrides) => invokeModel(config, prompt, overrides);
  return locked(config, async () => {
    const archive = await readArchive(archivePath);
    if (expectedArchiveSha256 && archive.archiveSha256 !== expectedArchiveSha256) throw new Error('Archive changed after preview; preview it again before importing.');
    const plan = await classifyEntries(config, archive.entries);
    // Every AI decision must succeed before anything is written; failures leave the vault untouched.
    const merges = [];
    if (resolveConflicts) {
      for (const conflict of plan.conflicts) {
        if (conflict.kind !== 'markdown') continue;
        merges.push(await mergeMarkdownConflict(runModel, conflict, {provider, model, signal}));
      }
    }
    for (const entry of plan.additions) await validateSpecialNote(entry.path, entry.bytes.toString('utf8'));
    // AI calls can take minutes; re-derive local state and abort on drift so the plan we
    // resolved against still matches the vault we are about to write.
    const drift = planDrift(plan, await classifyEntries(config, archive.entries));
    if (drift) throw new Error(`Vault changed during import preparation: ${drift}`);
    const snapshot = await backupUnlocked(config);
    const written = [];
    let configWritten = false;
    const configTarget = config.configPath ? path.resolve(config.configPath) : null;
    const configBytes = configTarget
      ? await fs.readFile(configTarget).catch(error => { if (missing(error)) return null; throw error; })
      : null;
    try {
      for (const entry of plan.additions) {
        const full = await safePath(config.vault, entry.path, true);
        await atomicWrite(full, entry.bytes);
        written.push({full, previous: null});
      }
      for (const merged of merges) {
        const full = await safePath(config.vault, merged.path, true);
        await atomicWrite(full, Buffer.from(merged.mergedContent, 'utf8'));
        written.push({full, previous: merged.localBytes});
      }
      for (const conflict of plan.conflicts) {
        if (merges.some(merged => merged.path === conflict.path)) continue;
        const storedAs = await uniqueSuffixPath(config, conflict.path, archive.archiveId);
        const full = await safePath(config.vault, storedAs, true);
        await atomicWrite(full, conflict.bytes);
        written.push({full, previous: null});
      }
      if (configTarget && configBytes !== null) {
        const merged = mergePortableSettings(JSON.parse(configBytes.toString('utf8')), archive.settings);
        if (merged) {
          await atomicWrite(configTarget, Buffer.from(crlf(JSON.stringify(merged, null, 2) + '\n'), 'utf8'));
          configWritten = true;
        }
      }
    } catch (error) {
      for (const item of written.reverse()) {
        if (item.previous === null) await fs.rm(item.full, {force: true}).catch(() => {});
        else await atomicWrite(item.full, item.previous).catch(() => {});
      }
      if (configWritten && configBytes !== null) await atomicWrite(configTarget, configBytes).catch(() => {});
      throw error;
    }
    return {
      applied: written.length,
      skipped: plan.identical.length,
      conflictsResolved: merges.length,
      snapshot: snapshot.snapshot,
    };
  });
}
