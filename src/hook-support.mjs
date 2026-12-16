import * as fs from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from './atomic-file.mjs';

// Harness-neutral helpers for native hooks: shell write screening and per-session reference tracking.

// A shell command can only write if it has a mutating verb or a redirection; everything else skips the path checks.
const MUTATION = /(?:^|[;&|\s])(rm|mv|cp|touch|tee|truncate|del|erase|move|copy|ren|rmdir|mkdir|remove-item|move-item|copy-item|set-content|add-content|out-file|new-item|clear-content)\b|(?:^|[^<])>{1,2}/i;
export const shellMutates = command => MUTATION.test(command);
export const shellCandidates = command => (command.match(/"[^"]*"|'[^']*'|[^\s;&|<>]+/g) || []).map(token => token.replace(/^['"]|['"]$/g, ''));

// Hook hosts may decode stdout through a console or locale code page (PowerShell, Python on Windows), so output stays ASCII.
export const asciiJson = value => JSON.stringify(value).replace(/[\u007f-￿]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

// Shared by every harness adapter (Claude, Copilot, Hermes) and the installer.
export const DENY_REASON = 'Axiom owner notes and attachments are read-only. Propose corrections instead.';
export const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
export const slash = (value, platform) => platform === 'win32' ? String(value).replaceAll('\\', '/') : String(value);
export const samePath = (a, b, platform) => platform === 'win32' ? slash(a, platform).toLowerCase() === slash(b, platform).toLowerCase() : a === b;
export const readText = async file => { try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } };
export const exists = file => fs.access(file).then(() => true, () => false);
// Hook commands are stored with forward slashes on every platform; pathKey adds the Windows casing fold.
export const normalize = value => value.replaceAll('\\', '/');
export const pathKey = value => process.platform === 'win32' ? normalize(value).toLowerCase() : normalize(value);

export const sessionId =value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : '';

// Shared stdin/stdout plumbing for the native hook scripts. Each harness keeps
// its own exit-code contract; these only move bytes.
export const text = value => typeof value === 'string' ? value : '';
export const writeHookJson = output => new Promise((resolve, reject) => process.stdout.write(asciiJson(output), error => error ? reject(error) : resolve()));
export async function readHookInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  if (!isObject(input)) throw new Error('hook input must be a JSON object');
  return input;
}
export const writeGuardFailed = (error, remedy) => `Axiom write guard failed: ${error.message}. Fix the Axiom install, or ${remedy}.`;

// Per-session record of injected references, so a note reaches one conversation once.
// Fails open: any state error means "nothing seen yet", never a blocked prompt.
const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const seenFile = (config, session) => path.join(path.dirname(config.indexPath), `prompt-refs-${session}.json`);
export async function loadSeen(config, session) {
  try { const keys = JSON.parse(await fs.readFile(seenFile(config, session), 'utf8')); return new Set(Array.isArray(keys) ? keys.filter(key => typeof key === 'string') : []); }
  catch { return new Set(); }
}
export async function saveSeen(config, session, seen) {
  try { await atomicWrite(seenFile(config, session), JSON.stringify([...seen]), {mkdir: true}); }
  catch {}
}
export async function resetSeen(config, session) {
  const dir = path.dirname(config.indexPath);
  await fs.rm(seenFile(config, session), {force: true}).catch(() => {});
  try {
    for (const name of await fs.readdir(dir)) {
      if (!/^prompt-refs-.+\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > SEEN_TTL_MS) await fs.rm(file, {force: true}).catch(() => {});
    }
  } catch {}
}
