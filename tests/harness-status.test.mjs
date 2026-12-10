import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeHarness, getHarnessStatus } from '../src/harness-status.mjs';
import { copilotHooksFile, copilotInstructions, copilotMcpEntry } from '../src/copilot-integration.mjs';
import { hermesMcpEntry, hermesPaths, hermesPluginFiles } from '../src/hermes-integration.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-harness-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, config: { vault: path.join(root, 'vault'), configPath: path.join(root, 'config.json'), harnessHome: path.join(root, 'home') } };
}

test('observations are vault-scoped, bounded and contain no task content', async t => {
  const { root, config } = await fixture(t);
  assert.equal(await observeHarness(config, 'omp', 'input'), true);
  assert.equal(await observeHarness(config, 'claude', 'UserPromptSubmit'), true);
  assert.equal(await observeHarness(config, 'claude', 'secret prompt'), false);
  const result = await getHarnessStatus(config);
  assert.equal(result.harnesses[0].observation.last.event, 'input');
  assert.equal(result.harnesses[1].observation.last.event, 'UserPromptSubmit');
  const other = await getHarnessStatus({ ...config, vault: path.join(root, 'other') });
  assert.equal(other.harnesses[0].observation.available, false);
  assert.equal(result.harnesses[0].qualification, null);
  const dir = path.join(root, '.state', (await fs.readdir(path.join(root, '.state')))[0]);
  for (const file of await fs.readdir(dir)) assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))).sort(), ['at', 'event', 'id', 'outcome']);
  for (let i = 0; i < 105; i++) await observeHarness(config, 'omp', 'input');
  assert.ok((await fs.readdir(dir)).length <= 100);
  assert.equal((await getHarnessStatus(config)).harnesses[1].observation.last?.event, 'UserPromptSubmit');
});

test('invalid or disabled configuration is not reported as connected', async t => {
  const { config } = await fixture(t);
  const claude = path.join(config.harnessHome, '.claude');
  const extension = path.join(config.harnessHome, '.omp', 'agent', 'extensions');
  await fs.mkdir(claude, { recursive: true });
  await fs.mkdir(extension, { recursive: true });
  await fs.writeFile(path.join(claude, 'settings.json'), JSON.stringify({ hooks: {}, disableAllHooks: true }));
  await fs.writeFile(path.join(extension, 'shared-brain.ts'), 'export {default} from "./wrong.ts";');
  const result = await getHarnessStatus(config);
  assert.equal(result.harnesses[0].installation.configured, false);
  assert.equal(result.harnesses[1].installation.configured, false);
  assert.match(result.harnesses[1].installation.detail, /disabled/);
});

test('legacy observation has unknown outcome while new observation records success', async t => {
  const { root, config } = await fixture(t);
  await observeHarness(config, 'claude', 'SessionStart');
  const dir = path.join(root, '.state', (await fs.readdir(path.join(root, '.state')))[0]);
  const file = path.join(dir, (await fs.readdir(dir))[0]);
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  delete record.outcome;
  await fs.writeFile(file, JSON.stringify(record));
  assert.equal((await getHarnessStatus(config)).harnesses[1].observation.last.outcome, 'unknown');
  await observeHarness(config, 'omp', 'input');
  assert.equal((await getHarnessStatus(config)).harnesses[0].observation.last.outcome, 'success');
});

test('observation write failure does not throw or claim a successful observation', async t => {
  const { root, config } = await fixture(t);
  await fs.writeFile(path.join(root, '.state'), 'not a directory');
  assert.equal(await observeHarness(config, 'omp', 'input'), false);
  const result = await getHarnessStatus(config);
  assert.equal(result.harnesses[0].observation.available, false);
  assert.equal(result.harnesses[0].observation.last, null);
});

test('Claude installation requires the full command and exact matcher', async t => {
  const { config } = await fixture(t);
  const dir = path.join(config.harnessHome, '.claude');
  await fs.mkdir(dir, { recursive: true });
  const target = fileURLToPath(new URL('../integrations/claude-hook.mjs', import.meta.url)).replace(/\\/g, '/');
  const command = `"${process.execPath.replace(/\\/g, '/')}" "${target}"`;
  const handler = { type: 'command', command };
  const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'SubagentStart'].map(event => [event, [{ hooks: [handler] }]]));
  hooks.PreToolUse = [{ matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell', hooks: [handler] }];
  const file = path.join(dir, 'settings.json');
  const status = async settings => {
    await fs.writeFile(file, JSON.stringify(settings));
    return (await getHarnessStatus(config)).harnesses[1].installation.configured;
  };
  assert.equal(await status({ hooks }), true);
  assert.equal(await status({ hooks, disableAllHooks: true }), false);
  assert.equal(await status({ hooks: { ...hooks, PreToolUse: [{ matcher: 'Write', hooks: [handler] }] } }), false);
  assert.equal(await status({ hooks: { ...hooks, SessionStart: [{ hooks: [{ type: 'command', command: process.execPath, args: [target] }] }] } }), false);
});

test('Copilot installation needs every hook, the exact guard matcher and this checkout\'s MCP server', async t => {
  const { config } = await fixture(t);
  const repo = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const dir = path.join(config.harnessHome, '.copilot');
  const hooks = copilotHooksFile({ node: process.execPath, script: path.join(repo, 'integrations', 'copilot-hook.mjs') });
  const mcp = { mcpServers: { axiom: copilotMcpEntry({ node: process.execPath, root: repo, configPath: config.configPath }) } };
  await fs.mkdir(path.join(dir, 'hooks'), { recursive: true });
  await fs.mkdir(path.join(dir, 'instructions'), { recursive: true });
  await fs.writeFile(path.join(dir, 'instructions', 'axiom.instructions.md'), copilotInstructions({contract: path.join(repo, 'integrations', 'instructions.md')}));
  const write = (name, value) => fs.writeFile(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  const state = async () => (await getHarnessStatus(config)).harnesses[2].installation;
  const status = async (files, expected, detail) => {
    for (const [name, value] of Object.entries(files)) await write(name, value);
    const result = await state();
    assert.equal(result.configured, expected, result.detail);
    if (detail) assert.match(result.detail, detail);
  };
  assert.equal((await state()).configured, false);
  await status({ 'hooks/axiom.json': hooks }, false, /MCP server/);
  await status({ 'mcp-config.json': mcp }, true);
  await status({ 'settings.json': { disableAllHooks: true } }, false, /disabled/);
  await status({ 'settings.json': {} }, true);
  const stripped = structuredClone(hooks);
  delete stripped.hooks.preToolUse[0].matcher;
  await status({ 'hooks/axiom.json': stripped }, false, /preToolUse/);
  const narrowed = structuredClone(hooks);
  narrowed.hooks.preToolUse[0].matcher = '^powershell$';
  await status({ 'hooks/axiom.json': narrowed }, false, /preToolUse/);
  await status({ 'hooks/axiom.json': hooks }, true);
  const other = structuredClone(mcp);
  other.mcpServers.axiom.args[0] = '/somewhere/else/integrations/mcp.mjs';
  await status({ 'mcp-config.json': other }, false, /MCP server/);
  await status({ 'mcp-config.json': mcp, 'hooks/axiom.json': '{not json' }, false, /Configuration unavailable/);
});

test('Hermes installation needs the current plugin enabled, no old Axiom shell hooks and this checkout\'s MCP server', async t => {
  const { config } = await fixture(t);
  const repo = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  // An embedded harness home ignores the ambient HERMES_HOME and LOCALAPPDATA.
  const { configFile, pluginDir } = hermesPaths({ home: config.harnessHome, env: {} });
  const mcp_servers = { axiom: hermesMcpEntry({ node: process.execPath, root: repo, configPath: config.configPath }) };
  const plugins = { enabled: ['axiom'] };
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  const state = async configText => {
    await fs.writeFile(configFile, configText);
    return (await getHarnessStatus(config)).harnesses.find(item => item.id === 'hermes').installation;
  };
  assert.match((await state(JSON.stringify({ plugins, mcp_servers }))).detail, /plugin files are missing or out of date: __init__\.py, plugin\.yaml, axiom\.json/);
  await fs.mkdir(pluginDir, { recursive: true });
  for (const file of await hermesPluginFiles({ root: repo })) await fs.writeFile(path.join(pluginDir, file.name), file.content);
  assert.equal((await state(JSON.stringify({ plugins, mcp_servers }))).configured, true);
  // Hermes writes YAML; the status page reads it without starting Hermes.
  const yaml = `plugins:\n  enabled:\n    - google\n    - axiom\n  disabled: []\nhooks:\n  pre_tool_call: []\nmcp_servers:\n  axiom:\n    command: '${mcp_servers.axiom.command}'\n    args: [${mcp_servers.axiom.args.map(arg => `'${arg}'`).join(', ')}]\n    enabled: true\n`;
  assert.equal((await state(yaml)).configured, true, yaml);
  assert.match((await state(JSON.stringify({ plugins: { enabled: ['axiom'], disabled: ['axiom'] }, mcp_servers }))).detail, /plugin is not enabled/);
  const oldHook = { command: `"${process.execPath}" "C:/old/integrations/hermes-hook.mjs"` };
  assert.match((await state(JSON.stringify({ plugins, mcp_servers, hooks: { pre_llm_call: [oldHook], pre_tool_call: [{ command: 'node bridge.mjs' }] } }))).detail, /earlier Axiom version remain for pre_llm_call;/);
  assert.match((await state(JSON.stringify({ plugins, mcp_servers: { axiom: { ...mcp_servers.axiom, enabled: false } } }))).detail, /MCP server/);
  await fs.writeFile(path.join(pluginDir, 'axiom.json'), '{}');
  assert.match((await state(JSON.stringify({ plugins, mcp_servers }))).detail, /out of date: axiom\.json/);
  assert.match((await state('plugins: [unclosed')).detail, /Configuration unavailable/);
});

test('Copilot is reported with its own observed events and no qualification', async t => {
  const { root, config } = await fixture(t);
  await fs.writeFile(config.configPath, JSON.stringify({ vault: config.vault }));
  const dir = path.join(root, '.state', 'first-note-evidence');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ result: { code: 0 }, unique: true, proofs: { gamma: true, delta: true } }));
  assert.equal(await observeHarness(config, 'copilot', 'sessionStart'), true);
  assert.equal(await observeHarness(config, 'copilot', 'userPromptSubmitted'), true);
  assert.equal(await observeHarness(config, 'copilot', 'subagentStart'), true);
  assert.equal(await observeHarness(config, 'copilot', 'preToolUse'), false, 'the guard is not a context delivery and is not observed');
  assert.equal(await observeHarness(config, 'copilot', 'SessionStart'), false, 'event names are not shared with Claude Code');
  assert.equal(await observeHarness(config, 'claude', 'sessionStart'), false);
  const { harnesses } = await getHarnessStatus(config);
  assert.deepEqual(harnesses.map(harness => harness.id), ['omp', 'claude', 'copilot', 'hermes']);
  assert.equal(harnesses[3].name, 'Hermes Agent');
  assert.equal(harnesses[3].qualification, null, 'first-note evidence was not produced by Hermes');
  assert.match(harnesses[3].installation.detail, /not installed/);
  const copilot = harnesses[2];
  assert.equal(copilot.name, 'GitHub Copilot');
  assert.equal(copilot.qualification, null, 'first-note evidence was not produced by Copilot');
  assert.ok(harnesses[0].qualification, 'the same evidence still qualifies omp');
  assert.equal(copilot.observation.last.outcome, 'success');
  assert.ok(['sessionStart', 'userPromptSubmitted', 'subagentStart'].includes(copilot.observation.last.event));
  assert.equal(harnesses[1].observation.last, null);
});

test('qualification reads private adjacent evidence only for the configured vault', async t => {
  const { root, config } = await fixture(t);
  await fs.writeFile(config.configPath, JSON.stringify({ vault: config.vault }));
  const dir = path.join(root, '.state', 'first-note-evidence');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ result: { code: 0 }, unique: true, proofs: { gamma: true, delta: true } }));
  assert.ok((await getHarnessStatus(config)).harnesses[0].qualification);
  assert.equal((await getHarnessStatus({ ...config, vault: path.join(root, 'fixture-vault') })).harnesses[0].qualification, null);
  assert.equal((await getHarnessStatus({ ...config, configPath: path.join(root, 'other', 'config.json') })).harnesses[0].qualification, null);
});
