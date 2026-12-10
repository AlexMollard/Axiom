import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {loadConfig, policies} from '../src/memory.mjs';
import {copilotInstallation, prepareCopilotInstall} from '../src/copilot-integration.mjs';
import {hermesInstallation, prepareHermesInstall} from '../src/hermes-integration.mjs';

// Run by the desktop app at startup: a packaged update can move the checkout or node, so harness
// configuration that names them is repaired here. Each integration is backed up before it is changed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = await loadConfig();
await policies(config, process.cwd());
const options = {home: os.homedir(), env: process.env, root, node: process.execPath, configPath: config.configPath};

async function backup(items, report, reason) {
  const snapshot = path.join(config.backupDir, 'installation', `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
  await fs.mkdir(snapshot, {recursive: true});
  const saved = [];
  for (const item of items) {
    const copy = path.join(snapshot, item.label);
    try {
      await fs.copyFile(item.file, copy);
      saved.push({file: item.file, backup: copy});
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      saved.push({file: item.file, backup: null});
    }
  }
  await fs.writeFile(path.join(snapshot, report), `${JSON.stringify({created: new Date().toISOString(), reason, snapshot, saved}, null, 2)}\n`);
  return snapshot;
}

async function syncCopilot() {
  const installation = await copilotInstallation(options);
  if (installation.configured) return console.log('GitHub Copilot integration already matches this Axiom installation.');
  const copilot = await prepareCopilotInstall({...options, vault: config.vault});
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
  if (filesMatch) return console.log(`GitHub Copilot files already match this Axiom installation; status remains: ${installation.detail}`);
  const snapshot = await backup(copilot.writes, 'copilot-sync-report.json', installation.detail);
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
  console.log(`GitHub Copilot integration synchronized in ${copilot.paths.dir}. Rollback copies: ${snapshot}`);
}

// Hermes is repaired only where Axiom was installed before, and a plugin or MCP server the owner disabled stays disabled.
async function syncHermes() {
  const installation = await hermesInstallation(options);
  if (installation.configured) return console.log('Hermes Agent integration already matches this Axiom installation.');
  const hermes = await prepareHermesInstall({...options, vault: config.vault, keepDisabled: true});
  if (!hermes) return console.log('Hermes Agent is not installed for this user; nothing to synchronize.');
  if (!hermes.installed) return console.log('Hermes Agent has no Axiom integration; run scripts/install.mjs to add it.');
  if (!hermes.changed) return console.log(`Hermes Agent configuration already matches this Axiom installation; status remains: ${installation.detail}`);
  const snapshot = await backup(hermes.backups, 'hermes-sync-report.json', installation.detail);
  await hermes.apply();
  console.log(`Hermes Agent integration synchronized in ${hermes.paths.dir}. Rollback copies: ${snapshot}`);
}

// One integration failing must not stop the other from being repaired.
let failed = false;
for (const sync of [syncCopilot, syncHermes]) {
  try { await sync(); }
  catch (error) { failed = true; console.error(error.message); }
}
if (failed) process.exitCode = 1;
