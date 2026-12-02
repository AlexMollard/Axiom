import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {loadConfig, policies} from '../src/memory.mjs';
import {copilotInstallation, prepareCopilotInstall} from '../src/copilot-integration.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = await loadConfig();
await policies(config, process.cwd());
const installation = await copilotInstallation({
  home: os.homedir(),
  env: process.env,
  root,
  node: process.execPath,
  configPath: config.configPath,
});
if (installation.configured) {
  console.log('GitHub Copilot integration already matches this Axiom installation.');
  process.exit(0);
}

const copilot = await prepareCopilotInstall({
  home: os.homedir(),
  env: process.env,
  root,
  node: process.execPath,
  configPath: config.configPath,
  vault: config.vault,
});
let filesMatch = true;
for (const item of copilot.writes) {
  let current;
  try { current = await fs.readFile(item.file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (current !== item.content) {
    filesMatch = false;
    break;
  }
}
if (filesMatch) {
  console.log(`GitHub Copilot files already match this Axiom installation; status remains: ${installation.detail}`);
  process.exit(0);
}
const snapshot = path.join(config.backupDir, 'installation', `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
await fs.mkdir(snapshot, {recursive: true});
const saved = [];
for (const item of copilot.writes) {
  const backup = path.join(snapshot, item.label);
  try {
    await fs.copyFile(item.file, backup);
    saved.push({file: item.file, backup});
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    saved.push({file: item.file, backup: null});
  }
}
for (const item of copilot.writes) {
  await fs.mkdir(path.dirname(item.file), {recursive: true});
  const temporary = `${item.file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, item.content, {flag: 'wx'});
    await fs.rename(temporary, item.file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}
await fs.writeFile(
  path.join(snapshot, 'copilot-sync-report.json'),
  `${JSON.stringify({created: new Date().toISOString(), reason: installation.detail, snapshot, saved}, null, 2)}\n`,
);
console.log(`GitHub Copilot integration synchronized in ${copilot.paths.dir}. Rollback copies: ${snapshot}`);
