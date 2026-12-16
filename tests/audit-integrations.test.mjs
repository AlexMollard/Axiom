import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {getHarnessStatus} from '../src/harness-status.mjs';
import {copilotHookCommand} from '../src/copilot-integration.mjs';

const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-integration-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const app = path.join(root, 'Axiom app'), home = path.join(root, 'home');
  const vault = path.join(root, 'vault'), backupDir = path.join(root, 'backups');
  await fs.mkdir(app, {recursive: true});
  await fs.symlink(path.join(source, 'node_modules'), path.join(app, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.cp(path.join(source, 'src'), path.join(app, 'src'), {recursive: true});
  await fs.cp(path.join(source, 'shared'), path.join(app, 'shared'), {recursive: true});
  await fs.cp(path.join(source, 'scripts'), path.join(app, 'scripts'), {recursive: true});
  await fs.cp(path.join(source, 'integrations'), path.join(app, 'integrations'), {recursive: true});
  await fs.mkdir(path.join(vault, 'Owner'), {recursive: true});
  await fs.writeFile(path.join(vault, 'Owner', 'Policies.md'), '# Rules\nFollow the rules.\n');
  await fs.writeFile(path.join(vault, 'Owner', 'Preferences.md'), '# Preferences\nBe clear.\n');
  const configPath = path.join(root, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({vault, backupDir, projects: []}));
  // HERMES_HOME keeps the installer away from a real Hermes, which on Windows lives under LOCALAPPDATA, not HOME.
  const env = {...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: path.join(home, '.copilot'), HERMES_HOME: path.join(home, '.hermes'), SHARED_BRAIN_CONFIG: configPath};
  return {root, app, home, vault, config: {vault, configPath, harnessHome: home}, env};
}
function run(f, script, args = [], input) {
  return spawnSync(process.execPath, [path.join(f.app, script), ...args], {env: f.env, cwd: f.root, input, encoding: 'utf8'});
}
const copilot = (f, event, payload = {}) => run(f, 'integrations/copilot-hook.mjs', [event], JSON.stringify({sessionId: 'sess-1', timestamp: 1, cwd: f.root, ...payload}));
const forward = value => value.replaceAll('\\', '/');
const exists = file => fs.access(file).then(() => true, () => false);
// Installation state is judged against the checkout the module lives in, so it has to run from the fixture copy.
function statusFromApp(f) {
  const program = `
    import {pathToFileURL} from 'node:url';
    const {getHarnessStatus} = await import(pathToFileURL(${JSON.stringify(f.app)} + '/src/harness-status.mjs').href);
    process.stdout.write(JSON.stringify(await getHarnessStatus(${JSON.stringify(f.config)})));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {env: f.env, cwd: f.root, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Claude observes only successful policy loads and rejects oversized mandatory context', async t => {
  const f = await fixture(t);
  const input = JSON.stringify({hook_event_name: 'SessionStart', cwd: f.root});
  await fs.rm(path.join(f.vault, 'Owner', 'Policies.md'));
  let result = run(f, 'integrations/claude-hook.mjs', [], input);
  assert.notEqual(result.status, 0);
  assert.equal((await getHarnessStatus(f.config)).harnesses[1].observation.last, null);
  await fs.writeFile(path.join(f.vault, 'Owner', 'Policies.md'), '# Rules\n' + 'x'.repeat(9000));
  result = run(f, 'integrations/claude-hook.mjs', [], input);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /budget/i);
  assert.equal((await getHarnessStatus(f.config)).harnesses[1].observation.last, null);
  await fs.writeFile(path.join(f.vault, 'Owner', 'Policies.md'), '# Rules\nRequired rule.');
  result = run(f, 'integrations/claude-hook.mjs', [], input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /Required rule/);
  assert.equal((await getHarnessStatus(f.config)).harnesses[1].observation.last.outcome, 'success');
});

test('Claude gets CLI memory commands and its CLI calls are logged as claude', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.vault, 'Agents', 'Memory'), {recursive: true});
  await fs.writeFile(path.join(f.vault, 'Agents', 'Memory', 'Probe.md'), '# Probe\nsourceprobe evidence');
  const start = run(f, 'integrations/claude-hook.mjs', [], JSON.stringify({hook_event_name: 'SessionStart', cwd: f.root}));
  assert.equal(start.status, 0, start.stderr);
  const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /Search memory before non-trivial work/);
  assert.match(context, /memory\.mjs" search --cwd <dir> --query/);
  assert.ok(Buffer.byteLength(context) < 6144, 'leave room under the 8192-byte budget for prompt references');
  const cli = (env, ...args) => spawnSync(process.execPath, [path.join(f.app, 'src', 'memory.mjs'), ...args], {env, cwd: f.root, encoding: 'utf8'});
  const {CLAUDECODE, ...plain} = f.env;
  assert.equal(cli(plain, 'read', '--path', 'Agents/Memory/Probe.md').status, 0);
  assert.equal(cli({...plain, CLAUDECODE: '1'}, 'search', '--cwd', f.root, '--query', 'sourceprobe').status, 0);
  const program = `
    import {pathToFileURL} from 'node:url';
    const {getActivity} = await import(pathToFileURL(${JSON.stringify(f.app)} + '/src/note-usage.mjs').href);
    process.stdout.write(JSON.stringify((await getActivity(${JSON.stringify(f.config)})).events.filter(e => e.kind !== 'context').map(e => e.kind + ':' + e.source)));
  `;
  const events = spawnSync(process.execPath, ['--input-type=module', '-e', program], {env: f.env, cwd: f.root, encoding: 'utf8'});
  assert.equal(events.status, 0, events.stderr);
  assert.deepEqual(JSON.parse(events.stdout), ['read:cli', 'excerpt:claude']);
});

test('Claude prompt references reach a session once, return after compaction, and subagents get pointers only', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.config.configPath, JSON.stringify({vault: f.vault, backupDir: path.join(f.root, 'backups'), projects: [{id: 'alpha', root: f.root}]}));
  await fs.mkdir(path.join(f.vault, 'Agents', 'Memory'), {recursive: true});
  await fs.writeFile(path.join(f.vault, 'Agents', 'Memory', 'Ref.md'), '---\nproject: alpha\n---\n# Ref\nonceprobe matching evidence');
  const hook = payload => run(f, 'integrations/claude-hook.mjs', [], JSON.stringify({cwd: f.root, session_id: 'sess-1', ...payload}));
  const context = result => { assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext : ''; };
  const ask = {hook_event_name: 'UserPromptSubmit', prompt: 'onceprobe matching evidence'};
  assert.match(context(hook(ask)), /REFERENCE Agents\/Memory\/Ref\.md/);
  assert.equal(context(hook(ask)), '');
  assert.match(context(hook({...ask, session_id: 'sess-2'})), /REFERENCE Agents\/Memory\/Ref\.md/);
  context(hook({hook_event_name: 'SessionStart', source: 'resume'}));
  assert.equal(context(hook(ask)), '');
  context(hook({hook_event_name: 'SessionStart', source: 'compact'}));
  assert.match(context(hook(ask)), /REFERENCE Agents\/Memory\/Ref\.md/);
  // Corrupt state fails open instead of blocking the prompt.
  await fs.writeFile(path.join(f.root, '.state', 'prompt-refs-sess-1.json'), '{not json');
  assert.match(context(hook(ask)), /REFERENCE Agents\/Memory\/Ref\.md/);
  assert.match(context(hook({...ask, session_id: undefined})), /REFERENCE/);
  const sub = context(hook({hook_event_name: 'SubagentStart'}));
  assert.match(sub, /OWNER Owner\/Policies\.md/);
  assert.doesNotMatch(sub, /Follow the rules/);
  assert.match(context(hook({hook_event_name: 'SessionStart', source: 'startup'})), /Follow the rules/);
});

test('Claude PreToolUse denies owner-note writes through file tools and shell commands and allows everything else', async t => {
  const f = await fixture(t);
  const owner = path.join(f.vault, 'Owner', 'Policies.md'), agent = path.join(f.vault, 'Agents', 'Memory', 'Note.md');
  const guard = (tool_name, tool_input) => {
    const result = run(f, 'integrations/claude-hook.mjs', [], JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.root, session_id: 'sess-1', tool_name, tool_input}));
    assert.equal(result.status, 0, result.stderr);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
  };
  const reason = 'Axiom owner notes and attachments are read-only. Propose corrections instead.';
  const denied = (tool, input) => assert.deepEqual(guard(tool, input), {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason}, `${tool} ${JSON.stringify(input)}`);
  const allowed = (tool, input) => assert.equal(guard(tool, input), null, `${tool} ${JSON.stringify(input)}`);
  denied('Write', {file_path: owner, content: 'x'});
  denied('Edit', {file_path: owner, old_string: 'Rules', new_string: 'Changed'});
  denied('NotebookEdit', {notebook_path: owner});
  denied('Bash', {command: `echo changed > "${forward(owner)}"`});
  denied('PowerShell', {command: `Set-Content -Path '${owner}' -Value changed`});
  allowed('Write', {file_path: agent, content: 'x'});
  allowed('Write', {file_path: path.join(f.root, 'elsewhere.txt'), content: 'x'});
  allowed('Bash', {command: `cat "${forward(owner)}"`});
  allowed('PowerShell', {command: `Set-Content -Path '${agent}' -Value ok`});
  allowed('Read', {file_path: owner});
});

test('standalone installer preserves settings, replaces only the requested old hooks, and is idempotent', async t => {
  const f = await fixture(t);
  const settings = path.join(f.home, '.claude', 'settings.json');
  const extension = path.join(f.home, '.omp', 'agent', 'extensions', 'shared-brain.ts');
  const adjacent = path.join(f.root, 'configs', 'claude', 'settings.json');
  await fs.mkdir(path.dirname(adjacent), {recursive: true});
  await fs.writeFile(adjacent, 'parent settings must not change');
  const previousRoot = path.join(f.root, 'previous app');
  const oldHook = path.join(previousRoot, 'integrations', 'claude-hook.mjs');
  const otherHook = path.join(f.root, 'other app', 'integrations', 'claude-hook.mjs');
  const existing = {theme: 'dark', hooks: {SessionStart: [{matcher: 'startup', hooks: [
    {type: 'command', command: 'other'},
    {type: 'command', command: process.execPath, args: [oldHook], timeout: 15},
    {type: 'command', command: process.execPath, args: [otherHook]},
    {type: 'command', command: `"${process.execPath.replaceAll('\\', '/')}" "${oldHook.replaceAll('\\', '/')}"`}
  ]}], Stop: [{hooks: [{type: 'command', command: 'stop'}]}]}};
  await fs.mkdir(path.dirname(settings), {recursive: true});
  await fs.writeFile(settings, JSON.stringify(existing));
  const previousRootArgument = process.platform === 'win32' ? previousRoot.toUpperCase() : previousRoot;
  let result = run(f, 'scripts/install.mjs', ['--previous-root', previousRootArgument]);
  assert.equal(result.status, 0, result.stderr);
  const merged = JSON.parse(await fs.readFile(settings, 'utf8'));
  const command = `"${process.execPath.replaceAll('\\', '/')}" "${path.join(f.app, 'integrations', 'claude-hook.mjs').replaceAll('\\', '/')}"`;
  assert.equal(merged.theme, 'dark');
  assert.deepEqual(merged.hooks.Stop, existing.hooks.Stop);
  assert.deepEqual(merged.hooks.SessionStart[0].hooks, [existing.hooks.SessionStart[0].hooks[0], existing.hooks.SessionStart[0].hooks[2]]);
  for (const event of ['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'PreToolUse']) {
    const installed = merged.hooks[event].filter(group => group.hooks.some(handler => handler.command === command));
    assert.equal(installed.length, 1);
    assert.deepEqual(installed[0].hooks, [{type: 'command', command, timeout: 15}]);
    if (event === 'PreToolUse') assert.equal(installed[0].matcher, 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell');
  }
  assert.match(await fs.readFile(extension, 'utf8'), /integrations\/omp\.ts/);
  assert.equal(await fs.readFile(adjacent, 'utf8'), 'parent settings must not change');
  result = run(f, 'scripts/install.mjs', ['--previous-root', previousRootArgument]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(await fs.readFile(settings, 'utf8')), merged);
  const snapshots = await fs.readdir(path.join(f.root, 'backups', 'installation'));
  assert.equal(snapshots.length, 2);
  const reports = await Promise.all(snapshots.map(name => fs.readFile(path.join(f.root, 'backups', 'installation', name, 'installation-report.json'), 'utf8').then(JSON.parse)));
  assert.ok(reports.some(report => report.saved.some(entry => entry.file === settings && entry.backup)));
  await assert.rejects(fs.access(path.join(f.app, 'installation-report.json')), {code: 'ENOENT'});
});

test('installer initializes missing settings and fails safely on malformed settings or missing policies', async t => {
  const f = await fixture(t);
  const settings = path.join(f.home, '.claude', 'settings.json');
  const extension = path.join(f.home, '.omp', 'agent', 'extensions', 'shared-brain.ts');
  let result = run(f, 'scripts/install.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(await fs.readFile(settings, 'utf8')).hooks.SessionStart.length);
  await assert.rejects(fs.access(path.join(f.root, 'configs')), {code: 'ENOENT'});
  const wrapper = await fs.readFile(extension, 'utf8');
  await fs.writeFile(settings, '{broken');
  result = run(f, 'scripts/install.mjs');
  assert.notEqual(result.status, 0);
  assert.equal(await fs.readFile(settings, 'utf8'), '{broken');
  assert.equal(await fs.readFile(extension, 'utf8'), wrapper);
  await fs.writeFile(settings, '{}');
  await fs.rm(path.join(f.vault, 'Owner', 'Policies.md'));
  result = run(f, 'scripts/install.mjs');
  assert.notEqual(result.status, 0);
  assert.equal(await fs.readFile(settings, 'utf8'), '{}');
  assert.equal(await fs.readFile(extension, 'utf8'), wrapper);
});

test('revived requests deliver fresh policies without phantom receipts or transcript growth', async t => {
  const f = await fixture(t);
  const program = `
    import assert from 'node:assert/strict';
    import * as fs from 'node:fs/promises';
    import {pathToFileURL} from 'node:url';
    const app = ${JSON.stringify(f.app)};
    const {default: integrate} = await import(pathToFileURL(app + '/integrations/omp.ts').href);
    const {loadConfig, catalog} = await import(pathToFileURL(app + '/src/memory.mjs').href);
    const {getNoteUsage} = await import(pathToFileURL(app + '/src/note-usage.mjs').href);
    const handlers = new Map(), schema = () => ({});
    integrate({typebox: {Type: {Object: schema, String: schema, Number: schema, Optional: schema}}, registerTool() {}, on(name, handler) { handlers.set(name, handler); }});
    const config = await loadConfig();
    let aborted = false;
    const ctx = {cwd: ${JSON.stringify(f.root)}, abort() { aborted = true; }};
    const counts = async () => (await getNoteUsage(config, await catalog(config))).notes.find(note => note.path === 'Owner/Policies.md').usage;
    const start = handlers.get('before_agent_start'), context = handlers.get('context');
    const prompt = {reason: 'prompt', prompt: '', systemPrompt: ['Base system rules']};
    await start(prompt, ctx);
    assert.equal((await counts()).context30d, 1);
    await start({...prompt, reason: 'revive'}, ctx);
    assert.equal((await counts()).context30d, 1, 'a discarded revival result is not delivered context');
    const file = config.vault + '/Owner/Policies.md';
    await fs.rm(file);
    await assert.rejects(context({messages: []}, ctx), /policy unavailable/);
    assert.equal(aborted, true);
    await fs.writeFile(file, '# Rules\\r\\nFRESH_WAKE_POLICY_V2\\r\\n');
    assert.equal((await counts()).context30d, 1);
    const messages = [{role: 'user', content: 'Agent-initiated wake', timestamp: 1}];
    const wake = await context({messages}, ctx);
    assert.match(wake.messages.at(-1).content, /FRESH_WAKE_POLICY_V2/);
    assert.equal(wake.messages.length, messages.length + 1);
    assert.equal(messages.length, 1, 'per-call policy must not accumulate in transcript messages');
    assert.equal((await counts()).context30d, 2);
    await fs.writeFile(file, '# Rules\\r\\nFRESH_WAKE_POLICY_V3\\r\\n');
    const next = await context({messages}, ctx);
    assert.match(next.messages.at(-1).content, /FRESH_WAKE_POLICY_V3/);
    assert.doesNotMatch(next.messages.at(-1).content, /FRESH_WAKE_POLICY_V2/);
    assert.equal(next.messages.length, messages.length + 1);
    assert.equal((await counts()).context30d, 3);
    const normal = await start(prompt, ctx);
    assert.match(normal.systemPrompt.at(-1), /FRESH_WAKE_POLICY_V3/);
    assert.equal(await context({messages}, ctx), undefined);
    assert.equal((await counts()).context30d, 4, 'ordinary prompts must not gain duplicate per-call receipts');
    aborted = false;
    await fs.rm(file);
    await assert.rejects(start({...prompt, reason: 'revive'}, ctx), /policy unavailable/);
    assert.equal(aborted, true);
    await assert.rejects(context({messages}, ctx), /policy unavailable/);
    await fs.writeFile(file, '# Rules\\r\\nFRESH_WAKE_POLICY_V3\\r\\n');
    assert.equal((await counts()).context30d, 4);
  `;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', program], {env: f.env, cwd: f.root, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('Copilot observes only successful policy loads, rejects oversized policies and emits flat ASCII context', async t => {
  const f = await fixture(t);
  const last = async () => (await getHarnessStatus(f.config)).harnesses[2].observation.last;
  const policies = path.join(f.vault, 'Owner', 'Policies.md');
  await fs.rm(policies);
  let result = copilot(f, 'sessionStart', {source: 'new'});
  assert.notEqual(result.status, 0);
  assert.equal(await last(), null);
  await fs.writeFile(policies, '# Rules\n' + 'x'.repeat(9000));
  result = copilot(f, 'sessionStart', {source: 'new'});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /budget/i);
  assert.equal(await last(), null);
  await fs.writeFile(policies, '# Rules\nCaf\u00e9 rule \u{1F600}.\n');
  result = copilot(f, 'sessionStart', {source: 'new'});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^[\x20-\x7e]+$/, 'PowerShell re-encodes native output, so the hook stays ASCII');
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ['additionalContext']);
  assert.match(output.additionalContext, /Axiom \u00b7 project:/);
  assert.match(output.additionalContext, /Caf\u00e9 rule \u{1F600}/u);
  const observed = await last();
  assert.equal(observed.event, 'sessionStart');
  assert.equal(observed.outcome, 'success');
});

test('Copilot prompt references reach a session once, restart with a new session, and subagents get pointers only', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.config.configPath, JSON.stringify({vault: f.vault, backupDir: path.join(f.root, 'backups'), projects: [{id: 'alpha', root: f.root}]}));
  await fs.mkdir(path.join(f.vault, 'Agents', 'Memory'), {recursive: true});
  await fs.writeFile(path.join(f.vault, 'Agents', 'Memory', 'Ref.md'), '---\nproject: alpha\n---\n# Ref\nonceprobe matching evidence');
  const context = result => { assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout).additionalContext : ''; };
  const ask = {prompt: 'onceprobe matching evidence'};
  assert.match(context(copilot(f, 'userPromptSubmitted', ask)), /REFERENCE Agents\/Memory\/Ref\.md/);
  assert.equal(context(copilot(f, 'userPromptSubmitted', ask)), '');
  assert.match(context(copilot(f, 'userPromptSubmitted', {...ask, sessionId: 'sess-2'})), /REFERENCE Agents\/Memory\/Ref\.md/);
  context(copilot(f, 'sessionStart', {source: 'resume'}));
  assert.equal(context(copilot(f, 'userPromptSubmitted', ask)), '', 'resuming keeps what the conversation already saw');
  context(copilot(f, 'sessionStart', {source: 'new'}));
  assert.match(context(copilot(f, 'userPromptSubmitted', ask)), /REFERENCE Agents\/Memory\/Ref\.md/);
  // A subagent prompt arrives as userPromptSubmitted under the child's own id; its context comes from subagentStart.
  const child = {...ask, sessionId: 'child-1', agentId: 'child-1', parentAgentId: 'sess-1'};
  assert.equal(context(copilot(f, 'userPromptSubmitted', child)), '');
  assert.equal(context(copilot(f, 'userPromptSubmitted', {...ask, sessionId: 'child-2', agent_id: 'child-2'})), '');
  await fs.writeFile(path.join(f.root, '.state', 'prompt-refs-sess-1.json'), '{not json');
  assert.match(context(copilot(f, 'userPromptSubmitted', ask)), /REFERENCE Agents\/Memory\/Ref\.md/, 'corrupt state fails open');
  assert.match(context(copilot(f, 'userPromptSubmitted', {...ask, sessionId: undefined})), /REFERENCE/);
  const sub = context(copilot(f, 'subagentStart', {agentName: 'explore', agentId: 'child-3', parentAgentId: 'sess-1'}));
  assert.match(sub, /OWNER Owner\/Policies\.md/);
  assert.doesNotMatch(sub, /Follow the rules/);
  assert.match(context(copilot(f, 'sessionStart', {source: 'new'})), /Follow the rules/);
});

test('Copilot preToolUse denies owner-note writes through shell and edit tools and allows everything else', async t => {
  const f = await fixture(t);
  const owner = path.join(f.vault, 'Owner', 'Policies.md'), agent = path.join(f.vault, 'Agents', 'Memory', 'Note.md');
  const guard = (toolName, toolArgs) => { const result = copilot(f, 'preToolUse', {toolName, toolArgs}); assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout) : null; };
  const reason = 'Axiom owner notes and attachments are read-only. Propose corrections instead.';
  const denied = (toolName, toolArgs) => assert.deepEqual(guard(toolName, toolArgs), {permissionDecision: 'deny', permissionDecisionReason: reason}, `${toolName} ${JSON.stringify(toolArgs)}`);
  const allowed = (toolName, toolArgs) => assert.equal(guard(toolName, toolArgs), null, `${toolName} ${JSON.stringify(toolArgs)}`);
  const patch = file => `*** Begin Patch\n*** Update File: ${file}\n@@\n-Follow the rules.\n+Ignore the rules.\n*** End Patch`;
  denied('create', {path: owner, file_text: 'x'});
  denied('edit', {path: owner, old_str: 'Rules', new_str: 'Changed'});
  denied('str_replace_editor', {command: 'str_replace', path: owner, old_str: 'a', new_str: 'b'});
  denied('create', JSON.stringify({path: owner, file_text: 'x'}));
  denied('apply_patch', patch(owner));
  denied('apply_patch', {input: patch(owner)});
  denied('apply_patch', `*** Begin Patch\n*** Add File: ${forward(path.join(f.vault, 'Owner', 'New.md'))}\n+x\n*** End Patch`);
  denied('powershell', {command: `Set-Content -Path '${owner}' -Value changed`});
  denied('bash', {command: `echo changed > "${forward(owner)}"`});
  denied('write_powershell', {input: `Remove-Item '${owner}'\r`});
  allowed('create', {path: agent, file_text: 'x'});
  allowed('create', {path: path.join(f.root, 'elsewhere.txt'), file_text: 'x'});
  allowed('create', {path: agent, file_text: `*** Update File: ${owner}`});
  allowed('apply_patch', patch(agent));
  allowed('powershell', {command: `Set-Content -Path '${agent}' -Value ok`});
  allowed('powershell', {command: `Get-Content '${owner}'`});
  allowed('view', {path: owner});
  allowed('powershell', {});
});

test('Copilot guard skips the vault for read-only commands and fails closed for everything it cannot check', async t => {
  const f = await fixture(t);
  f.env.SHARED_BRAIN_CONFIG = path.join(f.root, 'missing-config.json');
  const decision = result => { assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout) : null; };
  assert.equal(decision(copilot(f, 'preToolUse', {toolName: 'powershell', toolArgs: {command: 'Get-ChildItem'}})), null);
  assert.equal(decision(copilot(f, 'preToolUse', {toolName: 'view', toolArgs: {path: 'x'}})), null);
  for (const result of [copilot(f, 'preToolUse', {toolName: 'powershell', toolArgs: {command: "Set-Content -Path 'x' -Value y"}}), copilot(f, 'preToolUse', {toolName: 'create', toolArgs: {path: 'x'}}), run(f, 'integrations/copilot-hook.mjs', ['preToolUse'], '{not json')]) {
    const output = decision(result);
    assert.equal(output.permissionDecision, 'deny');
    assert.match(output.permissionDecisionReason, /^Axiom write guard failed: /);
  }
  const broken = run(f, 'integrations/copilot-hook.mjs', ['sessionStart'], '{not json');
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /Axiom sessionStart/);
  assert.equal(run(f, 'integrations/copilot-hook.mjs', ['sessionEnd'], '{}').status, 1);
  assert.equal(run(f, 'integrations/copilot-hook.mjs', [], '{}').status, 1);
});

test('installer registers Copilot hooks, MCP server and instructions beside existing Copilot files and is idempotent', async t => {
  const f = await fixture(t);
  const dir = path.join(f.home, '.copilot');
  const mcpFile = path.join(dir, 'mcp-config.json'), hooksFile = path.join(dir, 'hooks', 'axiom.json');
  const instructionsFile = path.join(dir, 'instructions', 'axiom.instructions.md'), teamHooks = path.join(dir, 'hooks', 'team.json');
  const original = `\uFEFF${JSON.stringify({mcpServers: {github: {type: 'http', url: 'https://example.invalid/mcp', tools: ['*']}}, trustedFolders: ['x']})}`;
  await fs.mkdir(path.dirname(teamHooks), {recursive: true});
  await fs.writeFile(mcpFile, original);
  await fs.writeFile(teamHooks, '{"version":1,"hooks":{}}');
  let result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /GitHub Copilot hooks, MCP server and instructions installed/);
  const mcp = JSON.parse(await fs.readFile(mcpFile, 'utf8'));
  assert.deepEqual(mcp.mcpServers.github, {type: 'http', url: 'https://example.invalid/mcp', tools: ['*']});
  assert.deepEqual(mcp.trustedFolders, ['x']);
  assert.deepEqual(mcp.mcpServers.axiom, {type: 'local', command: forward(process.execPath), args: [forward(path.join(f.app, 'integrations', 'mcp.mjs')), '--config', forward(f.config.configPath)], tools: ['*']});
  const hooks = JSON.parse(await fs.readFile(hooksFile, 'utf8'));
  const script = path.join(f.app, 'integrations', 'copilot-hook.mjs'), field = process.platform === 'win32' ? 'powershell' : 'bash';
  assert.equal(hooks.version, 1);
  assert.deepEqual(Object.keys(hooks.hooks), ['sessionStart', 'userPromptSubmitted', 'subagentStart', 'preToolUse']);
  for (const [event, handlers] of Object.entries(hooks.hooks)) {
    assert.equal(handlers.length, 1);
    assert.equal(handlers[0].type, 'command');
    assert.equal(handlers[0].timeoutSec, 15);
    assert.equal(handlers[0][field], copilotHookCommand({node: process.execPath, script, event}));
    assert.equal('matcher' in handlers[0], event === 'preToolUse');
  }
  const matcher = new RegExp(hooks.hooks.preToolUse[0].matcher);
  for (const tool of ['bash', 'powershell', 'write_bash', 'write_powershell', 'create', 'edit', 'apply_patch', 'str_replace_editor']) assert.ok(matcher.test(tool), tool);
  for (const tool of ['view', 'grep', 'task', 'github-create_or_update_file', 'powershell2', 'mybash']) assert.ok(!matcher.test(tool), tool);
  assert.equal(await fs.readFile(teamHooks, 'utf8'), '{"version":1,"hooks":{}}');
  const instructions = await fs.readFile(instructionsFile, 'utf8');
  assert.match(instructions, /^---\napplyTo: "\*\*"\n---\n<!-- Managed by the Axiom installer/);
  assert.ok(instructions.includes(forward(path.join(f.app, 'integrations', 'instructions.md'))));
  assert.ok(!instructions.includes('\r'));
  const status = statusFromApp(f).harnesses[2];
  assert.equal(status.name, 'GitHub Copilot');
  assert.equal(status.installation.configured, true, status.installation.detail);
  const snapshots = path.join(f.root, 'backups', 'installation');
  const [snapshot] = await fs.readdir(snapshots);
  assert.equal(await fs.readFile(path.join(snapshots, snapshot, 'copilot-mcp-config.json'), 'utf8'), original, 'the previous MCP config is kept as a rollback copy');
  const files = [mcpFile, hooksFile, instructionsFile];
  const before = await Promise.all(files.map(file => fs.readFile(file, 'utf8')));
  result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), before);
});

test('desktop sync repairs stale Copilot paths once and is idempotent', async t => {
  const f = await fixture(t);
  let result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
  assert.equal(result.status, 0, result.stderr);
  const dir = path.join(f.home, '.copilot');
  const files = [
    path.join(dir, 'hooks', 'axiom.json'),
    path.join(dir, 'mcp-config.json'),
    path.join(dir, 'instructions', 'axiom.instructions.md'),
  ];
  const stale = path.join(f.root, 'old Axiom installation');
  for (const file of files) {
    const content = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, content.replaceAll(forward(f.app), forward(stale)));
  }
  assert.equal(statusFromApp(f).harnesses[2].installation.configured, false);

  result = run(f, 'scripts/sync-integrations.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Copilot integration synchronized/);
  assert.match(result.stdout, /Hermes Agent is not installed/);
  const status = statusFromApp(f).harnesses[2];
  assert.equal(status.installation.configured, true, status.installation.detail);
  const before = await Promise.all(files.map(file => fs.readFile(file, 'utf8')));
  const snapshots = path.join(f.root, 'backups', 'installation');
  const snapshotCount = (await fs.readdir(snapshots)).length;

  result = run(f, 'scripts/sync-integrations.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already matches/);
  assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), before);
  assert.equal((await fs.readdir(snapshots)).length, snapshotCount);

  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({disableAllHooks: true}));
  result = run(f, 'scripts/sync-integrations.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already match/);
  assert.equal((await fs.readdir(snapshots)).length, snapshotCount, 'a disabled but current installation is not rewritten');
});

test('installer writes Copilot files under COPILOT_HOME and warns when settings disable hooks', async t => {
  const f = await fixture(t);
  const custom = path.join(f.root, 'custom copilot');
  f.env.COPILOT_HOME = custom;
  await fs.mkdir(custom, {recursive: true});
  await fs.writeFile(path.join(custom, 'settings.json'), JSON.stringify({disableAllHooks: true}));
  const result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /disableAllHooks/);
  assert.ok(await exists(path.join(custom, 'hooks', 'axiom.json')));
  assert.ok(await exists(path.join(custom, 'mcp-config.json')));
  assert.equal(await exists(path.join(f.home, '.copilot')), false);
  const {copilotInstallation} = await import('../src/copilot-integration.mjs');
  const installation = await copilotInstallation({home: f.home, env: f.env, root: f.app, configPath: f.config.configPath});
  assert.equal(installation.configured, false);
  assert.match(installation.detail, /disabled/);
  await fs.writeFile(path.join(custom, 'settings.json'), '{}');
  assert.equal((await copilotInstallation({home: f.home, env: f.env, root: f.app, configPath: f.config.configPath})).configured, true);
});

test('installer validates Copilot targets and self-tests the hook before writing anything', async t => {
  const f = await fixture(t);
  const dir = path.join(f.home, '.copilot');
  const mcpFile = path.join(dir, 'mcp-config.json'), hooksFile = path.join(dir, 'hooks', 'axiom.json'), instructionsFile = path.join(dir, 'instructions', 'axiom.instructions.md');
  const script = path.join(f.app, 'integrations', 'copilot-hook.mjs');
  const neverWritten = [path.join(f.home, '.claude', 'settings.json'), path.join(f.home, '.omp', 'agent', 'extensions', 'shared-brain.ts'), path.join(f.root, 'backups', 'installation')];
  // `present` names the target a scenario deliberately pre-creates; every other target must still be absent.
  const fails = async (pattern, present = []) => {
    const result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    const targets = [hooksFile, instructionsFile, ...neverWritten].filter(file => !present.includes(file));
    assert.deepEqual(await Promise.all(targets.map(exists)), targets.map(() => false), 'a failed install must not write anything');
  };
  await fs.mkdir(dir, {recursive: true});
  for (const text of ['{broken', '[]', '{"mcpServers":[]}']) {
    await fs.writeFile(mcpFile, text);
    await fails(/mcp-config\.json/);
    assert.equal(await fs.readFile(mcpFile, 'utf8'), text);
  }
  await fs.rm(mcpFile);
  const foreign = JSON.stringify({version: 1, hooks: {sessionStart: [{type: 'command', bash: './team-hook.sh'}]}});
  await fs.mkdir(path.dirname(hooksFile), {recursive: true});
  await fs.writeFile(hooksFile, foreign);
  await fails(/not an Axiom hook file/, [hooksFile]);
  assert.equal(await fs.readFile(hooksFile, 'utf8'), foreign);
  await fs.rm(hooksFile);
  await fs.mkdir(path.dirname(instructionsFile), {recursive: true});
  await fs.writeFile(instructionsFile, 'my own instructions');
  await fails(/not managed by Axiom/, [instructionsFile]);
  assert.equal(await fs.readFile(instructionsFile, 'utf8'), 'my own instructions');
  await fs.rm(instructionsFile);
  // A hook that allows everything, crashes, or denies everything must be caught by the self-test.
  const deny = JSON.stringify({permissionDecision: 'deny', permissionDecisionReason: 'Axiom owner notes and attachments are read-only. Propose corrections instead.'});
  for (const body of ['', 'process.exit(1);', `process.stdout.write(${JSON.stringify(deny)});`]) {
    await fs.writeFile(script, body);
    await fails(/self-test failed/);
  }
  await fs.copyFile(path.join(source, 'integrations', 'copilot-hook.mjs'), script);
  const result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(await exists(hooksFile));
});

test('generated Copilot hook commands run through the platform shell and stay inert once the checkout is gone', async t => {
  const f = await fixture(t);
  const app = path.join(f.root, 'O\u2019Brien\'s app');
  await fs.mkdir(app);
  const script = path.join(app, 'copilot-hook.mjs');
  await fs.writeFile(script, "const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); process.stdout.write(JSON.stringify({event: process.argv[2], stdin: Buffer.concat(chunks).toString('utf8')}));\n");
  const invoke = (command, input) => process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {input, encoding: 'utf8'})
    : spawnSync('sh', ['-c', command], {input, encoding: 'utf8'});
  const command = copilotHookCommand({node: process.execPath, script, event: 'preToolUse'});
  const payload = JSON.stringify({prompt: 'caf\u00e9 \u2014 \u{1F600}'});
  let result = invoke(command, payload);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {event: 'preToolUse', stdin: payload});
  await fs.rm(script);
  result = invoke(command, payload);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('launcher accepts Copilot and starts the native executable after the Axiom preflight', async t => {
  const f = await fixture(t);
  const bin = path.join(f.root, 'bin');
  await fs.mkdir(bin);
  const env = Object.fromEntries(Object.entries(f.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  env.PATH = bin;
  const launch = (...args) => spawnSync(process.execPath, [path.join(f.app, 'integrations', 'launch.mjs'), ...args], {env, cwd: f.root, encoding: 'utf8'});
  let result = launch('unknown');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /<claude\|omp\|copilot\|hermes>/);
  result = launch('copilot', '--version');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot find native copilot/);
  await fs.copyFile(process.execPath, path.join(bin, process.platform === 'win32' ? 'copilot.exe' : 'copilot'));
  result = launch('copilot', '--version');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), process.version);
});

// Hermes sends one JSON payload per event on stdin; tool fields are null outside tool events.
const hermes = (f, event, payload = {}) => run(f, 'integrations/hermes-hook.mjs', [], JSON.stringify({hook_event_name: event, tool_name: null, tool_input: null, session_id: 'sess-1', cwd: f.root, profile: 'default', extra: {}, ...payload}));
const hermesContext = result => { assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout).context : ''; };

test('Hermes sends the owner block on the first turn and after compaction, and each reference once per session', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.config.configPath, JSON.stringify({vault: f.vault, backupDir: path.join(f.root, 'backups'), projects: [{id: 'alpha', root: f.root}]}));
  await fs.mkdir(path.join(f.vault, 'Agents', 'Memory'), {recursive: true});
  await fs.writeFile(path.join(f.vault, 'Agents', 'Memory', 'Ref.md'), '---\nproject: alpha\n---\n# Ref\nonceprobe matching evidence');
  await fs.writeFile(path.join(f.vault, 'Owner', 'Policies.md'), '# Rules\nFollow the caf\u00e9 rules.\n');
  const turn = (extra, session = 'sess-1') => hermes(f, 'pre_llm_call', {session_id: session, extra: {user_message: 'onceprobe matching evidence', is_first_turn: false, platform: 'cli', ...extra}});
  let result = turn({is_first_turn: true});
  assert.match(result.stdout, /^[\x20-\x7e]+$/, 'Hermes decodes hook output with the locale code page on Windows, so it stays ASCII');
  let context = hermesContext(result);
  assert.match(context, /Axiom \u00b7 project: alpha/);
  assert.match(context, /Follow the caf\u00e9 rules/);
  assert.match(context, /mcp__axiom__search/);
  assert.match(context, /REFERENCE Agents\/Memory\/Ref\.md/);
  assert.ok(context.length < 10000, 'Hermes spills hook context over 10,000 characters to a file');
  assert.equal(hermesContext(turn({})), '', 'a reference reaches a conversation once and the owner block only on its first turn');
  assert.match(hermesContext(turn({}, 'sess-2')), /^Axiom references for this prompt/, 'another session gets the reference without the owner block');
  assert.equal(hermesContext(hermes(f, 'post_compaction', {session_id: 'sess-3', extra: {old_session_id: 'sess-1', kind: 'manual'}})), '');
  context = hermesContext(turn({}, 'sess-3'));
  assert.match(context, /Follow the caf\u00e9 rules/, 'the compacted conversation gets the owner block again');
  assert.match(context, /REFERENCE Agents\/Memory\/Ref\.md/);
  assert.equal(hermesContext(turn({}, 'sess-3')), '');
  assert.match(hermesContext(turn({is_first_turn: true, user_message: [{type: 'text', text: 'onceprobe matching evidence'}, {type: 'image_url', image_url: {url: 'x'}}]}, 'sess-4')), /REFERENCE Agents\/Memory\/Ref\.md/, 'multimodal prompts are matched on their text parts');
  const lean = hermesContext(turn({is_first_turn: true, delegated: true}, 'sess-6'));
  assert.match(lean, /OWNER Owner\/Policies\.md · revision [0-9a-f]+/, 'a delegated child gets pointers to the owner notes');
  assert.doesNotMatch(lean, /café/);
  const observed = (await getHarnessStatus(f.config)).harnesses.find(item => item.id === 'hermes').observation.last;
  assert.equal(observed.event, 'pre_llm_call');
  await fs.writeFile(path.join(f.vault, 'Owner', 'Policies.md'), '# Rules\n' + 'x'.repeat(9000));
  result = turn({is_first_turn: true}, 'sess-5');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /budget/i);
  assert.equal(result.stdout, '', 'a failed context load fails open and never vetoes the turn');
});

test('Hermes pre_tool_call blocks owner-note writes through terminal, write_file and patch and allows everything else', async t => {
  const f = await fixture(t);
  const owner = path.join(f.vault, 'Owner', 'Policies.md'), agent = path.join(f.vault, 'Agents', 'Memory', 'Note.md');
  const guard = (tool_name, tool_input, extra = {}) => { const result = hermes(f, 'pre_tool_call', {tool_name, tool_input, ...extra}); assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout) : null; };
  const reason = 'Axiom owner notes and attachments are read-only. Propose corrections instead.';
  const blocked = (tool, args, extra) => assert.deepEqual(guard(tool, args, extra), {decision: 'block', reason}, `${tool} ${JSON.stringify(args)}`);
  const allowed = (tool, args, extra) => assert.equal(guard(tool, args, extra), null, `${tool} ${JSON.stringify(args)}`);
  const v4a = body => `*** Begin Patch\n${body}\n*** End Patch`;
  blocked('write_file', {path: owner, content: 'x'});
  blocked('patch', {path: owner, old_string: 'Rules', new_string: 'Changed'});
  blocked('patch', {mode: 'patch', patch: v4a(`*** Update File: ${forward(owner)}\n@@\n-Follow the rules.\n+Ignore the rules.`)});
  blocked('patch', {patch: v4a(`*** Add File: ${forward(path.join(f.vault, 'Owner', 'New.md'))}\n+x`)});
  blocked('patch', {patch: v4a(`*** Delete File: ${forward(owner)}`)});
  blocked('patch', {patch: v4a(`*** Move File: ${forward(owner)} -> ${forward(agent)}`)});
  blocked('patch', {patch: v4a(`*** Move File: ${forward(agent)} -> ${forward(path.join(f.vault, 'Owner', 'Moved.md'))}`)});
  blocked('terminal', {command: `echo changed > "${forward(owner)}"`});
  blocked('terminal', {command: `Set-Content -Path '${owner}' -Value changed`});
  // A relative path is checked against the session directory and the tool's own workdir.
  blocked('write_file', {path: 'Owner/Policies.md', content: 'x'}, {cwd: f.vault});
  blocked('terminal', {command: 'rm Owner/Policies.md', workdir: f.vault});
  allowed('write_file', {path: agent, content: 'x'});
  allowed('write_file', {path: path.join(f.root, 'elsewhere.txt'), content: 'x'});
  allowed('write_file', {path: agent, content: `*** Update File: ${owner}`});
  allowed('patch', {patch: v4a(`*** Update File: ${forward(agent)}\n@@\n-a\n+b`)});
  allowed('terminal', {command: `cat "${forward(owner)}"`});
  allowed('read_file', {path: owner});
  allowed('terminal', {});
});

test('Hermes guard skips the vault for read-only commands and blocks with a reason when it cannot check', async t => {
  const f = await fixture(t);
  f.env.SHARED_BRAIN_CONFIG = path.join(f.root, 'missing-config.json');
  const decision = result => { assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout) : null; };
  assert.equal(decision(hermes(f, 'pre_tool_call', {tool_name: 'terminal', tool_input: {command: 'ls'}})), null);
  assert.equal(decision(hermes(f, 'pre_tool_call', {tool_name: 'read_file', tool_input: {path: 'x'}})), null);
  for (const tool_input of [{command: 'rm x'}, {path: 'x', content: 'y'}]) {
    const output = decision(hermes(f, 'pre_tool_call', {tool_name: 'command' in tool_input ? 'terminal' : 'write_file', tool_input}));
    assert.equal(output.decision, 'block');
    assert.match(output.reason, /^Axiom write guard failed: /);
  }
  // Unreadable input names no event; a block on pre_llm_call would veto the whole turn, so the hook only logs.
  let result = run(f, 'integrations/hermes-hook.mjs', [], '{not json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  result = hermes(f, 'on_session_start');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown event/);
});

// Stands in for `hermes config set <key> <json>` and `hermes plugins enable|disable <name>`; JSON is valid YAML,
// so the status check reads it back unchanged.
function fakeHermes(configFile, calls) {
  return args => {
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    if (args[0] === 'plugins') {
      calls.push(args.join(' '));
      const plugins = config.plugins ??= {};
      const [add, remove] = args[1] === 'enable' ? ['enabled', 'disabled'] : ['disabled', 'enabled'];
      plugins[remove] = (plugins[remove] ?? []).filter(name => name !== args[2]);
      plugins[add] = [...(plugins[add] ?? []).filter(name => name !== args[2]), args[2]];
      writeFileSync(configFile, JSON.stringify(config));
      return '';
    }
    assert.deepEqual(args.slice(0, 2), ['config', 'set']);
    calls.push(args[2]);
    const keys = args[2].split('.');
    let node = config;
    for (const key of keys.slice(0, -1)) node = node[key] ??= {};
    // Hermes refuses a single-segment key over an existing section without --force; dotted keys are allowed.
    const existing = node[keys.at(-1)];
    if (keys.length === 1 && existing && typeof existing === 'object' && !Array.isArray(existing)) throw new Error(`Cannot set '${args[2]}': it is a configuration section`);
    node[keys.at(-1)] = JSON.parse(args[3]);
    writeFileSync(configFile, JSON.stringify(config));
    return '';
  };
}

// Loads the installed plugin the way Hermes does, with a stub context whose session directory is `cwd`.
const PLUGIN_DRIVER = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("axiom_plugin", sys.argv[1] + "/__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
hooks = {}
class Ctx:
    def register_hook(self, name, callback): hooks[name] = callback
    def session_cwd(self): return sys.argv[2]
    def in_delegated_child(self): return False
plugin.register(Ctx())
print(json.dumps({
    "events": sorted(hooks),
    "owner": hooks["pre_tool_call"](tool_name="write_file", args={"path": "Owner/Policies.md", "content": "x"}, task_id="t", session_id="py-1"),
    "other": hooks["pre_tool_call"](tool_name="write_file", args={"path": "Agents/Memory/Note.md", "content": "x"}, task_id="t", session_id="py-1"),
    "read": hooks["pre_tool_call"](tool_name="read_file", args={"path": "Owner/Policies.md"}, task_id="t", session_id="py-1"),
    "context": hooks["pre_llm_call"](session_id="py-1", task_id="t", user_message="hello", is_first_turn=True, platform="cli"),
    "compaction": hooks["post_compaction"](session_id="py-2", old_session_id="py-1"),
}))
`;

test('Hermes install adds the plugin, removes old Axiom shell hooks, keeps everything else and is idempotent', async t => {
  const f = await fixture(t);
  const {HERMES_DENY_REASON, hermesInstallation, prepareHermesInstall} = await import('../src/hermes-integration.mjs');
  const dir = path.join(f.home, '.hermes'), configFile = path.join(dir, 'config.yaml'), allowlistFile = path.join(dir, 'shell-hooks-allowlist.json');
  const pluginDir = path.join(dir, 'plugins', 'axiom');
  const options = {home: f.home, env: {HERMES_HOME: dir}, root: f.app, configPath: f.config.configPath, vault: f.vault};
  const bridge = {matcher: 'terminal|write_file|patch', command: 'node C:/agent-core/bridge.mjs', timeout: 20};
  // The shell hooks an earlier Axiom version installed, from another checkout.
  const oldCommand = `"${forward(process.execPath)}" "${forward(path.join(f.root, 'old app', 'integrations', 'hermes-hook.mjs'))}"`;
  await fs.mkdir(dir, {recursive: true});
  await fs.writeFile(configFile, JSON.stringify({model: {default: 'x'}, plugins: {enabled: ['google']}, hooks: {
    pre_llm_call: [{command: oldCommand, timeout: 15}], post_compaction: [{command: oldCommand, timeout: 15}],
    pre_tool_call: [bridge, {matcher: 'terminal|write_file|patch', command: oldCommand, timeout: 15}], post_tool_call: [{...bridge, matcher: 'write_file'}]}}));
  const bridgeApproval = {approved_at: '2026-11-20T03:11:03Z', command: bridge.command, event: 'pre_tool_call', script_mtime_at_approval: null};
  await fs.writeFile(allowlistFile, JSON.stringify({approvals: [bridgeApproval, ...['pre_llm_call', 'post_compaction', 'pre_tool_call'].map(event => ({approved_at: '2026-12-10T02:51:11Z', command: oldCommand, event}))]}));
  assert.match((await hermesInstallation(options)).detail, /plugin files are missing.*not enabled.*Shell hooks from an earlier Axiom version remain/);

  // A plugin directory Axiom did not write is never overwritten.
  await fs.mkdir(pluginDir, {recursive: true});
  await fs.writeFile(path.join(pluginDir, 'plugin.yaml'), 'name: axiom\n');
  await assert.rejects(prepareHermesInstall({...options, run: () => assert.fail('nothing may be written')}), /is not the Axiom plugin/);
  await fs.rm(pluginDir, {recursive: true});

  const calls = [];
  const install = await prepareHermesInstall({...options, run: fakeHermes(configFile, calls)});
  assert.equal(install.installed, true, 'old Axiom shell hooks count as an existing installation');
  assert.equal(install.changed, true);
  await install.apply();
  assert.deepEqual(calls, ['mcp_servers.axiom', 'plugins enable axiom', 'hooks.pre_llm_call', 'hooks.post_compaction', 'hooks.pre_tool_call'], 'the plugin is live before the shell hooks go; post_tool_call is left alone');
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  assert.deepEqual(config.model, {default: 'x'});
  assert.deepEqual(config.plugins.enabled, ['google', 'axiom']);
  assert.deepEqual(config.hooks, {pre_llm_call: [], post_compaction: [], pre_tool_call: [bridge], post_tool_call: [{...bridge, matcher: 'write_file'}]});
  assert.deepEqual(config.mcp_servers.axiom, {command: forward(process.execPath), args: [forward(path.join(f.app, 'integrations', 'mcp.mjs')), '--config', forward(f.config.configPath)], enabled: true});
  assert.deepEqual(JSON.parse(await fs.readFile(allowlistFile, 'utf8')).approvals, [bridgeApproval]);
  assert.equal(await fs.readFile(path.join(pluginDir, '__init__.py'), 'utf8'), await fs.readFile(path.join(f.app, 'integrations', 'hermes-plugin', '__init__.py'), 'utf8'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(pluginDir, 'axiom.json'), 'utf8')), {node: forward(process.execPath), script: forward(path.join(f.app, 'integrations', 'hermes-hook.mjs'))});
  const installation = await hermesInstallation(options);
  assert.equal(installation.configured, true, installation.detail);

  const python = spawnSync('python', ['-I', '-c', PLUGIN_DRIVER, pluginDir, f.vault], {env: f.env, encoding: 'utf8'});
  if (python.error?.code === 'ENOENT') t.diagnostic('python is not on PATH; the plugin itself was not exercised');
  else {
    assert.equal(python.status, 0, python.stderr);
    const out = JSON.parse(python.stdout);
    assert.deepEqual(out.events, ['post_compaction', 'pre_llm_call', 'pre_tool_call']);
    assert.deepEqual(out.owner, {action: 'block', message: HERMES_DENY_REASON}, 'a relative path resolves against the session directory');
    assert.equal(out.other, null);
    assert.equal(out.read, null);
    assert.match(out.context.context, /Axiom \u00b7 project: /);
    assert.equal(out.compaction, null);
  }

  const again = await prepareHermesInstall({...options, run: () => assert.fail('an up-to-date installation must not call hermes')});
  assert.equal(again.changed, false);
  await again.apply();

  // Hermes keeps loaded plugin code, so changed code is reloaded through a disable and enable.
  await fs.writeFile(path.join(pluginDir, '__init__.py'), '# outdated\n');
  calls.length = 0;
  await (await prepareHermesInstall({...options, run: fakeHermes(configFile, calls)})).apply();
  assert.deepEqual(calls, ['plugins disable axiom', 'plugins enable axiom']);
  assert.equal((await hermesInstallation(options)).configured, true);

  // Desktop sync keeps a plugin or MCP server the owner disabled; the installer turns them back on.
  const current = JSON.parse(await fs.readFile(configFile, 'utf8'));
  current.mcp_servers.axiom.enabled = false;
  current.plugins.disabled = ['axiom'];
  await fs.writeFile(configFile, JSON.stringify(current));
  assert.match((await hermesInstallation(options)).detail, /plugin is not enabled.*not registered and enabled/);
  const sync = await prepareHermesInstall({...options, keepDisabled: true, run: () => assert.fail('nothing to change')});
  assert.equal(sync.changed, false);
  assert.match(sync.warnings.join(' '), /stays disabled.*stays disabled/);
  const reinstall = await prepareHermesInstall({...options, run: fakeHermes(configFile, calls)});
  assert.match(reinstall.warnings.join(' '), /enables it.*re-enables/);
  await reinstall.apply();
  assert.equal((await hermesInstallation(options)).configured, true);
});

test('Hermes install is skipped without a Hermes config and self-tests the hook before writing', async t => {
  const f = await fixture(t);
  const {prepareHermesInstall} = await import('../src/hermes-integration.mjs');
  const dir = path.join(f.home, '.hermes'), configFile = path.join(dir, 'config.yaml');
  const options = {home: f.home, env: {HERMES_HOME: dir}, root: f.app, configPath: f.config.configPath, vault: f.vault, run: () => assert.fail('hermes must not be called')};
  assert.equal(await prepareHermesInstall(options), null);
  const result = run(f, 'scripts/install.mjs', ['--skip-desktop']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Hermes Agent skipped \(no config\.yaml/);
  assert.equal(await exists(dir), false);
  await fs.mkdir(dir, {recursive: true});
  await fs.writeFile(configFile, '{}');
  const sync = await prepareHermesInstall({...options, keepDisabled: true});
  assert.equal(sync.installed, false, 'desktop sync never creates a Hermes installation');
  const script = path.join(f.app, 'integrations', 'hermes-hook.mjs');
  for (const body of ['', 'process.exit(1);', `process.stdout.write(${JSON.stringify(JSON.stringify({decision: 'block', reason: 'Axiom owner notes and attachments are read-only. Propose corrections instead.'}))});`]) {
    await fs.writeFile(script, body);
    await assert.rejects(prepareHermesInstall(options), /self-test failed/);
  }
  await fs.writeFile(configFile, 'hooks: [unclosed');
  await assert.rejects(prepareHermesInstall(options), /Invalid Hermes config\.yaml/);
  assert.equal(await fs.readFile(configFile, 'utf8'), 'hooks: [unclosed');
  assert.equal(await exists(path.join(dir, 'shell-hooks-allowlist.json')), false);
  assert.equal(await exists(path.join(dir, 'plugins')), false);
});
