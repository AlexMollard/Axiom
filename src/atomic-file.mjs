import {mkdir as makeDir, rename, rm, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

// Durable write: content lands in a fresh temp file that is renamed into place,
// so a crash or concurrent reader never sees a half-written target.
// `flag` defaults to 'wx' because the random temp name must always be fresh.
export async function atomicWrite(target, content, {flag = 'wx', mkdir = false} = {}) {
  if (mkdir) await makeDir(dirname(target), {recursive: true});
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, {flag});
    await rename(temporary, target);
  } finally {
    await rm(temporary, {force: true}).catch(() => {});
  }
}
