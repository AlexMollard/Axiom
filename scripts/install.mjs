import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {loadConfig, policies} from '../src/memory.mjs';
import {prepareCopilotInstall} from '../src/copilot-integration.mjs';
import {hermesPaths, prepareHermesInstall} from '../src/hermes-integration.mjs';
import {installDesktopApp} from './desktop-installer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let previousRoot;
let skipDesktop = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--skip-desktop') {
    skipDesktop = true;
  } else if (args[i] === '--previous-root') {
    const next = args[++i];
    if (!next || !path.isAbsolute(next)) {
      throw new Error('Usage: node scripts/install.mjs [--previous-root <absolute old app root>] [--skip-desktop]');
    }
    previousRoot = path.resolve(next);
  } else {
    throw new Error('Usage: node scripts/install.mjs [--previous-root <absolute old app root>] [--skip-desktop]');
  }
}
const config = await loadConfig();
await policies(config, process.cwd());
const relativeBackup = path.relative(root, config.backupDir);
if (!relativeBackup || (!relativeBackup.startsWith('..' + path.sep) && relativeBackup !== '..' && !path.isAbsolute(relativeBackup))) {
  throw new Error('Installation backups must be outside the application checkout.');
}
const settingsFile = path.join(os.homedir(), '.claude', 'settings.json');
const extension = path.join(os.homedir(), '.omp', 'agent', 'extensions', 'shared-brain.ts');
let settings;
try { settings = JSON.parse(await fs.readFile(settingsFile, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; settings = {}; }
if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
    (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)))) {
  throw new Error('Invalid Claude settings or hooks object.');
}
const events = ['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'PreToolUse'];
for (const event of events) {
  const groups = settings.hooks?.[event];
  if (groups !== undefined && (!Array.isArray(groups) || groups.some(group => !group || typeof group !== 'object' || !Array.isArray(group.hooks)))) {
    throw new Error(`Invalid Claude hook groups for ${event}.`);
  }
}
const normalize = value => value.replaceAll('\\', '/');
const pathKey = value => process.platform === 'win32' ? normalize(value).toLowerCase() : normalize(value);
const hook = normalize(path.join(root, 'integrations', 'claude-hook.mjs'));
const oldHook = previousRoot && normalize(path.join(previousRoot, 'integrations', 'claude-hook.mjs'));
const command = `"${normalize(process.execPath)}" "${hook}"`;
function isOwned(handler) {
  if (!handler || handler.type !== 'command') return false;
  const targets = oldHook ? [hook, oldHook] : [hook];
  const node = executable => {
    const value = normalize(executable).replace(/^"|"$/g, '');
    return pathKey(value) === pathKey(process.execPath) || /(?:^|\/)node(?:\.exe)?$/i.test(value);
  };
  if (typeof handler.command !== 'string') return false;
  if (Array.isArray(handler.args) && handler.args.length === 1 && typeof handler.args[0] === 'string' && node(handler.command) && targets.some(target => pathKey(target) === pathKey(handler.args[0]))) return true;
  return targets.some(target => {
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`^("[^"]+"|\\S+)\\s+"${escaped}"$`, process.platform === 'win32' ? 'i' : '').exec(normalize(handler.command));
    return match && node(match[1]);
  });
}
settings.hooks ||= {};
for (const event of events) {
  const groups = (settings.hooks[event] || []).flatMap(group => {
    const hooks = group.hooks.filter(handler => !isOwned(handler));
    return hooks.length || !group.hooks.length ? [{...group, hooks}] : [];
  });
  groups.push({...(event === 'PreToolUse' ? {matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell'} : {}), hooks: [{type: 'command', command, timeout: 15}]});
  settings.hooks[event] = groups;
}
// Copilot is validated and self-tested before the first write so a bad target cannot leave a partial installation.
const copilot = await prepareCopilotInstall({home: os.homedir(), env: process.env, root, node: process.execPath, configPath: config.configPath, vault: config.vault});
// Hermes is validated and its hook self-tested here too; it is skipped when this user has no Hermes config.
const hermes = await prepareHermesInstall({home: os.homedir(), env: process.env, root, node: process.execPath, configPath: config.configPath, vault: config.vault});
async function replaceFile(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content, {flag: 'wx'});
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, {force: true}); }
}
const snapshot = path.join(config.backupDir, 'installation', `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
await fs.mkdir(snapshot, {recursive: true});
const saved = [];
for (const [file, label] of [[settingsFile, 'claude-settings.json'], [extension, 'shared-brain.ts'], ...copilot.writes.map(item => [item.file, item.label]), ...(hermes?.backups || []).map(item => [item.file, item.label])]) {
  const backup = path.join(snapshot, label);
  try { await fs.copyFile(file, backup); saved.push({file, backup}); }
  catch (error) { if (error.code !== 'ENOENT') throw error; saved.push({file, backup: null}); }
}
await fs.mkdir(path.dirname(settingsFile), {recursive: true});
await replaceFile(settingsFile, JSON.stringify(settings, null, 2).replace(/\r?\n/g, '\r\n') + '\r\n');
await fs.mkdir(path.dirname(extension), {recursive: true});
const target = path.join(root, 'integrations', 'omp.ts');
const relative = path.relative(path.dirname(extension), target);
const specifier = path.isAbsolute(relative) ? pathToFileURL(target).href : normalize(relative.startsWith('.') ? relative : './' + relative);
await replaceFile(extension, `export {default} from ${JSON.stringify(specifier)};\r\n`);
// Copilot parses these files itself, so they keep LF endings; the hooks file is written last.
for (const item of copilot.writes) {
  await fs.mkdir(path.dirname(item.file), {recursive: true});
  await replaceFile(item.file, item.content);
}
// Hermes writes its own config.yaml through the hermes CLI; the plugin goes live before old Axiom shell hooks are removed.
if (hermes) await hermes.apply();
const desktop = await installDesktopApp({root, skipFlag: skipDesktop});
await replaceFile(path.join(snapshot, 'installation-report.json'), JSON.stringify({created: new Date().toISOString(), snapshot, saved, desktop}, null, 2).replace(/\r?\n/g, '\r\n') + '\r\n');
console.log(`Axiom integrations installed. Rollback copies: ${snapshot}`);
console.log(`GitHub Copilot hooks, MCP server and instructions installed in ${copilot.paths.dir}`);
for (const warning of copilot.warnings) console.warn(`Warning: ${warning}`);
if (hermes) console.log(`Hermes Agent plugin and MCP server installed in ${hermes.paths.dir}`);
else console.log(`Hermes Agent skipped (no config.yaml in ${hermesPaths().dir}).`);
for (const warning of hermes?.warnings || []) console.warn(`Warning: ${warning}`);
if (desktop.status === 'installed') {
  console.log(`Axiom desktop app installed (${desktop.source}) in ${desktop.installDir}`);
} else if (desktop.status === 'unavailable') {
  console.log(`Axiom desktop app skipped (${desktop.reason}). Run "npm run desktop:pack" or "npm run desktop:release" to package an installer.`);
} else if (desktop.status === 'skipped' && skipDesktop) {
  console.log(`Axiom desktop app skipped (${desktop.reason}).`);
}
