import * as fs from 'node:fs/promises';
import path from 'node:path';

// Harness-neutral helpers for native hooks: shell write screening and per-session reference tracking.

// A shell command can only write if it has a mutating verb or a redirection; everything else skips the path checks.
const MUTATION = /(?:^|[;&|\s])(rm|mv|cp|touch|tee|truncate|del|erase|move|copy|ren|rmdir|mkdir|remove-item|move-item|copy-item|set-content|add-content|out-file|new-item|clear-content)\b|(?:^|[^<])>{1,2}/i;
export const shellMutates = command => MUTATION.test(command);
export const shellCandidates = command => (command.match(/"[^"]*"|'[^']*'|[^\s;&|<>]+/g) || []).map(token => token.replace(/^['"]|['"]$/g, ''));

// Hook hosts may decode stdout through a console or locale code page (PowerShell, Python on Windows), so output stays ASCII.
export const asciiJson = value => JSON.stringify(value).replace(/[\u007f-￿]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

export const sessionId =value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : '';

// Per-session record of injected references, so a note reaches one conversation once.
// Fails open: any state error means "nothing seen yet", never a blocked prompt.
const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const seenFile = (config, session) => path.join(path.dirname(config.indexPath), `prompt-refs-${session}.json`);
export async function loadSeen(config, session) {
  try { const keys = JSON.parse(await fs.readFile(seenFile(config, session), 'utf8')); return new Set(Array.isArray(keys) ? keys.filter(key => typeof key === 'string') : []); }
  catch { return new Set(); }
}
export async function saveSeen(config, session, seen) {
  const file = seenFile(config, session), temporary = `${file}.${process.pid}.tmp`;
  try { await fs.mkdir(path.dirname(file), {recursive: true}); await fs.writeFile(temporary, JSON.stringify([...seen])); await fs.rename(temporary, file); }
  catch { await fs.rm(temporary, {force: true}).catch(() => {}); }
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
