import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

// Hermes Agent adapter shared by the hook, the installer, desktop sync and the harness status page.
// Hermes serves sessions from its gateway, so only an in-process plugin can see a session's working directory.
// Axiom installs a user plugin (HERMES_HOME/plugins/axiom) that forwards pre_llm_call, post_compaction and
// pre_tool_call to integrations/hermes-hook.mjs, plus the `axiom` MCP server. config.yaml is changed only through
// the hermes CLI. Earlier Axiom versions used shell hooks; their entries and approvals are removed on install.

export const HERMES_CONTEXT_EVENTS = ['pre_llm_call', 'post_compaction'];
export const HERMES_HOOK_EVENTS = [...HERMES_CONTEXT_EVENTS, 'pre_tool_call'];
export const HERMES_DENY_REASON = 'Axiom owner notes and attachments are read-only. Propose corrections instead.';
export const HERMES_PLUGIN = 'axiom';
export const HERMES_PLUGIN_MARKER = 'Managed by the Axiom installer';
const HOOK_SCRIPT = /(?:^|[\\/])integrations[\\/]hermes-hook\.mjs"?$/i;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const slash = (value, platform) => platform === 'win32' ? String(value).replaceAll('\\', '/') : String(value);
const samePath = (a, b, platform) => platform === 'win32' ? slash(a, platform).toLowerCase() === slash(b, platform).toLowerCase() : a === b;
const readText = async file => { try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } };
const exists = file => fs.access(file).then(() => true, () => false);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Mirrors hermes_constants: HERMES_HOME, else %LOCALAPPDATA%\hermes on Windows, else ~/.hermes.
export function hermesHome({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const configured = typeof env.HERMES_HOME === 'string' ? env.HERMES_HOME.trim() : '';
  if (configured) return path.resolve(configured);
  if (platform === 'win32') return path.resolve(env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local'), 'hermes');
  return path.resolve(home, '.hermes');
}

export function hermesPaths(options = {}) {
  const dir = hermesHome(options);
  return { dir, configFile: path.join(dir, 'config.yaml'), allowlistFile: path.join(dir, 'shell-hooks-allowlist.json'), pluginDir: path.join(dir, 'plugins', HERMES_PLUGIN) };
}

// The plugin's three files: its code verbatim from this checkout, a manifest, and the Node hook it calls.
export async function hermesPluginFiles({ root, node = process.execPath, platform = process.platform }) {
  const manifest = [
    `name: ${HERMES_PLUGIN}`,
    'version: "1.0.0"',
    `description: "Axiom shared memory: owner policies and matching notes in context, and a write guard for owner notes. ${HERMES_PLUGIN_MARKER}; re-run scripts/install.mjs to refresh."`,
    'provides_hooks:',
    ...HERMES_HOOK_EVENTS.map(event => `  - ${event}`),
    ''
  ].join('\n');
  return [
    { name: '__init__.py', content: await fs.readFile(path.join(root, 'integrations', 'hermes-plugin', '__init__.py'), 'utf8') },
    { name: 'plugin.yaml', content: manifest },
    { name: 'axiom.json', content: `${JSON.stringify({ node: slash(node, platform), script: slash(path.join(root, 'integrations', 'hermes-hook.mjs'), platform) }, null, 2)}\n` }
  ];
}

const ownedCommand = command => typeof command === 'string' && HOOK_SCRIPT.test(command.trim());
const ownedHook = item => isObject(item) && ownedCommand(item.command);

// Shell hook lists without the entries an earlier Axiom version added; only lists that change are returned.
export function withoutAxiomShellHooks(hooks) {
  if (hooks === undefined || hooks === null) return {};
  if (!isObject(hooks)) throw new Error('Hermes config "hooks" must be a mapping.');
  return Object.fromEntries(Object.entries(hooks).filter(([, list]) => Array.isArray(list) && list.some(ownedHook)).map(([event, list]) => [event, list.filter(item => !ownedHook(item))]));
}

export function withoutAxiomApprovals(allowlist) {
  if (allowlist === undefined) return undefined;
  if (!isObject(allowlist) || !Array.isArray(allowlist.approvals ?? [])) throw new Error('Hermes shell-hooks-allowlist.json must hold an "approvals" list.');
  return { ...allowlist, approvals: (allowlist.approvals ?? []).filter(item => !ownedHook(item)) };
}

export function hermesMcpEntry({ node, root, configPath, platform = process.platform }) {
  const args = [slash(path.join(root, 'integrations', 'mcp.mjs'), platform)];
  if (configPath) args.push('--config', slash(configPath, platform));
  return { command: slash(node, platform), args, enabled: true };
}

// A V4A patch names its files in headers; a move names both sides of the arrow.
export function hermesEditCandidates(tool, args) {
  const found = typeof args.path === 'string' && args.path ? [args.path] : [];
  if (tool === 'patch' && typeof args.patch === 'string') {
    for (const match of args.patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move File): (.+?)\s*$/gm)) {
      found.push(...(match[0].startsWith('*** Move File:') ? match[1].split(/\s+->\s+/) : [match[1]]));
    }
  }
  return found.filter(Boolean);
}

// Hermes sends a multimodal user message as a list of parts.
export function hermesPromptText(message) {
  if (typeof message === 'string') return message;
  if (!Array.isArray(message)) return '';
  return message.map(part => typeof part === 'string' ? part : isObject(part) && typeof part.text === 'string' ? part.text : '').filter(Boolean).join('\n');
}

async function readConfig(file) {
  const text = await readText(file);
  if (text === undefined) return undefined;
  // Loaded lazily: the Claude and Copilot hooks import this module through harness-status and never need YAML.
  const { parse } = await import('yaml');
  // Read like Hermes' PyYAML: YAML 1.1 scalars, and a repeated key keeps its last value instead of failing.
  return parse(text, { version: '1.1', uniqueKeys: false }) ?? {};
}

async function readAllowlist(file) {
  const text = await readText(file);
  if (text === undefined) return undefined;
  try { return JSON.parse(text.replace(/^﻿/, '')); } catch (error) { throw new Error(`Invalid Hermes shell-hooks-allowlist.json: ${error.message}`); }
}

const pluginState = config => {
  const list = key => Array.isArray(config.plugins?.[key]) ? config.plugins[key] : [];
  return { enabled: list('enabled').includes(HERMES_PLUGIN), disabled: list('disabled').includes(HERMES_PLUGIN) };
};

async function pluginDiff(paths, files) {
  const changed = [];
  for (const file of files) if (await readText(path.join(paths.pluginDir, file.name)) !== file.content) changed.push(file.name);
  return changed;
}

// Reports whether the Hermes home holds a complete, current, enabled Axiom installation for this checkout.
export async function hermesInstallation({ home, env, root, node = process.execPath, configPath, platform = process.platform }) {
  const paths = hermesPaths({ home, env, platform });
  try {
    const config = await readConfig(paths.configFile);
    if (config === undefined) return { configured: false, source: paths.configFile, detail: 'Hermes is not installed for this user (no config.yaml).' };
    const problems = [];
    const stale = await pluginDiff(paths, await hermesPluginFiles({ root, node, platform }));
    if (stale.length) problems.push(`The Axiom plugin files are missing or out of date: ${stale.join(', ')}.`);
    const plugin = pluginState(config);
    if (plugin.disabled || !plugin.enabled) problems.push('The axiom plugin is not enabled in Hermes.');
    if (!await exists(path.join(root, 'integrations', 'hermes-hook.mjs'))) problems.push('Hook script is missing.');
    const leftovers = Object.keys(withoutAxiomShellHooks(config.hooks));
    if (leftovers.length) problems.push(`Shell hooks from an earlier Axiom version remain for ${leftovers.join(', ')}; they would run alongside the plugin.`);
    const entry = config.mcp_servers?.axiom, wanted = hermesMcpEntry({ node, root, configPath, platform });
    const registered = isObject(entry) && entry.enabled !== false && typeof entry.command === 'string' && samePath(entry.command, wanted.command, platform) && Array.isArray(entry.args) && entry.args.length === wanted.args.length && wanted.args.every((arg, index) => typeof entry.args[index] === 'string' && samePath(entry.args[index], arg, platform));
    if (!registered) problems.push('The Axiom MCP server is not registered and enabled in config.yaml.');
    return { configured: problems.length === 0, source: paths.configFile, detail: problems.length ? problems.join(' ') : 'The Axiom plugin is enabled and the MCP server is configured.' };
  } catch (error) { return { configured: false, detail: `Configuration unavailable: ${error.message}` }; }
}

// The hermes launcher on PATH, else the one Hermes installs into its own home.
export async function findHermes({ env = process.env, dir, platform = process.platform } = {}) {
  const filename = platform === 'win32' ? 'hermes.exe' : 'hermes';
  const candidates = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean).map(entry => path.join(entry.replace(/^"|"$/g, ''), filename));
  if (dir) candidates.push(path.join(dir, 'bin', filename));
  for (const candidate of candidates) if (await exists(candidate)) return candidate;
  return null;
}

export function runHermesCli({ executable, dir, env = process.env }) {
  return args => {
    const result = spawnSync(executable, args, { env: { ...env, HERMES_HOME: dir }, encoding: 'utf8', timeout: 180000, windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`hermes ${args.slice(0, 3).join(' ')} failed: ${result.error?.message || (result.stderr || result.stdout || '').trim() || `exit ${result.status}`}`);
    return result.stdout;
  };
}

// Exercises the real hook before it is installed: owner notes must be blocked and other paths allowed.
export function verifyHermesHook({ node, script, vault, configPath }) {
  // The probe loads the same Axiom config as the installer, whatever the ambient environment names.
  const env = configPath ? { ...process.env, AXIOM_CONFIG: configPath } : process.env;
  const probe = target => {
    const result = spawnSync(node, [script], { env, input: JSON.stringify({ hook_event_name: 'pre_tool_call', tool_name: 'write_file', tool_input: { path: target, content: 'check' }, session_id: 'axiom-install-check', cwd: os.tmpdir(), extra: {} }), encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`Hermes hook self-test failed: ${result.error?.message || (result.stderr || '').trim() || `exit ${result.status}`}`);
    return (result.stdout || '').trim();
  };
  const owner = probe(path.join(vault, 'Owner', 'axiom-install-check.md'));
  let decision = null;
  try { decision = JSON.parse(owner); } catch { /* reported below */ }
  if (decision?.decision !== 'block' || decision.reason !== HERMES_DENY_REASON) throw new Error(`Hermes hook self-test failed: a write to owner notes was not blocked (${owner || 'no output'}).`);
  const outside = probe(path.join(os.tmpdir(), 'axiom-install-check.txt'));
  if (outside) throw new Error(`Hermes hook self-test failed: a write outside the vault was not allowed (${outside}).`);
}

async function replaceFile(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

// Validates Hermes and self-tests the hook before anything is written. Returns null when Hermes is not installed.
// keepDisabled (desktop sync) leaves a plugin or MCP server the owner switched off disabled; the installer turns them on.
// apply() skips whatever already matches.
export async function prepareHermesInstall({ home = os.homedir(), env = process.env, root, node = process.execPath, configPath, vault, platform = process.platform, keepDisabled = false, run }) {
  const paths = hermesPaths({ home, env, platform });
  const config = await readConfig(paths.configFile).catch(error => { throw new Error(`Invalid Hermes config.yaml: ${error.message}`); });
  if (config === undefined) return null;
  if (!isObject(config)) throw new Error('Invalid Hermes config.yaml: the top level must be a mapping.');
  const script = path.join(root, 'integrations', 'hermes-hook.mjs');
  await fs.access(script);
  const manifest = await readText(path.join(paths.pluginDir, 'plugin.yaml'));
  const ours = manifest !== undefined && manifest.includes(HERMES_PLUGIN_MARKER);
  if (!ours && (manifest !== undefined || await exists(paths.pluginDir))) throw new Error(`${paths.pluginDir} exists and is not the Axiom plugin; move it aside and re-run the installer.`);
  if (!run) {
    const executable = await findHermes({ env, dir: paths.dir, platform });
    if (!executable) throw new Error(`Hermes is configured in ${paths.dir} but no hermes executable was found on PATH or in ${path.join(paths.dir, 'bin')}.`);
    run = runHermesCli({ executable, dir: paths.dir, env });
  }
  verifyHermesHook({ node, script, vault, configPath });
  const files = await hermesPluginFiles({ root, node, platform });
  const stale = await pluginDiff(paths, files);
  const plugin = pluginState(config);
  const keepPluginOff = keepDisabled && plugin.disabled;
  // Hermes loads plugin code once; axiom.json is read on every call, so only code or manifest changes need a reload.
  const reload = !keepPluginOff && plugin.enabled && !plugin.disabled && stale.some(name => name !== 'axiom.json');
  const enable = !keepPluginOff && (!plugin.enabled || plugin.disabled);
  const current = config.mcp_servers?.axiom;
  const mcpDisabled = isObject(current) && current.enabled === false;
  const mcp = { ...hermesMcpEntry({ node, root, configPath, platform }), ...(mcpDisabled && keepDisabled ? { enabled: false } : {}) };
  const shellHooks = withoutAxiomShellHooks(config.hooks);
  const existingAllowlist = await readAllowlist(paths.allowlistFile);
  const allowlist = withoutAxiomApprovals(existingAllowlist);
  const changes = { files: stale.length > 0, enable, reload, mcp: !same(current, mcp), shellHooks: Object.keys(shellHooks).length > 0, allowlist: !same(existingAllowlist, allowlist) };
  const warnings = [];
  if (plugin.disabled) warnings.push(keepDisabled ? 'The axiom Hermes plugin is disabled and stays disabled.' : 'The axiom Hermes plugin was disabled; the installer enables it.');
  if (mcpDisabled) warnings.push(keepDisabled ? 'The axiom MCP server is disabled in Hermes and stays disabled.' : 'The axiom MCP server was disabled in Hermes; the installer re-enables it.');
  return {
    paths,
    warnings,
    // Whether any Axiom piece exists already: desktop sync repairs an installation but never creates one.
    installed: ours || isObject(current) || changes.shellHooks,
    changed: Object.values(changes).some(Boolean),
    backups: [
      { file: paths.configFile, label: 'hermes-config.yaml' },
      { file: paths.allowlistFile, label: 'hermes-shell-hooks-allowlist.json' },
      ...files.map(file => ({ file: path.join(paths.pluginDir, file.name), label: `hermes-plugin-${file.name}` }))
    ],
    // The plugin goes live before the old shell hooks go, so the guard never lapses; a brief overlap only repeats context.
    async apply() {
      if (changes.files) {
        await fs.mkdir(paths.pluginDir, { recursive: true });
        for (const file of files) if (stale.includes(file.name)) await replaceFile(path.join(paths.pluginDir, file.name), file.content);
      }
      if (changes.mcp) run(['config', 'set', 'mcp_servers.axiom', JSON.stringify(mcp)]);
      // `hermes plugins enable` reloads the running gateway's plugins; an already enabled plugin needs a disable first.
      if (reload) run(['plugins', 'disable', HERMES_PLUGIN]);
      if (enable || reload) run(['plugins', 'enable', HERMES_PLUGIN]);
      for (const [event, list] of Object.entries(shellHooks)) run(['config', 'set', `hooks.${event}`, JSON.stringify(list)]);
      if (changes.allowlist) await replaceFile(paths.allowlistFile, `${JSON.stringify(allowlist, null, 2)}\n`);
    }
  };
}
