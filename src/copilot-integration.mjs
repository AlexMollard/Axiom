import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// GitHub Copilot CLI adapter shared by the hook, the installer and the harness status page.
// Copilot loads every ~/.copilot/hooks/*.json, so Axiom owns one file (axiom.json) and never edits the others.

export const COPILOT_CONTEXT_EVENTS = ['sessionStart', 'userPromptSubmitted', 'subagentStart'];
export const COPILOT_HOOK_EVENTS = [...COPILOT_CONTEXT_EVENTS, 'preToolUse'];
export const COPILOT_SHELL_TOOLS = ['bash', 'powershell', 'write_bash', 'write_powershell'];
export const COPILOT_EDIT_TOOLS = ['create', 'edit', 'apply_patch', 'str_replace_editor'];
// Copilot matches the whole tool name against this regular expression.
export const COPILOT_GUARD_MATCHER = `^(?:${[...COPILOT_SHELL_TOOLS, ...COPILOT_EDIT_TOOLS].join('|')})$`;
export const COPILOT_HOOK_TIMEOUT = 15;
export const COPILOT_DENY_REASON = 'Axiom owner notes and attachments are read-only. Propose corrections instead.';
export const COPILOT_INSTRUCTIONS_MARKER = 'Managed by the Axiom installer';

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const stripBom = text => text.replace(/^\uFEFF/, '');
const slash = (value, platform) => platform === 'win32' ? String(value).replaceAll('\\', '/') : String(value);
const samePath = (a, b, platform) => platform === 'win32' ? slash(a, platform).toLowerCase() === slash(b, platform).toLowerCase() : a === b;
// PowerShell treats U+2018..U+201B as single quotes too, so each of them must be doubled.
const powershellQuote = value => `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/g, match => match + match)}'`;
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const readText = async file => { try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } };
const exists = file => fs.access(file).then(() => true, () => false);

export function copilotHome({ home = os.homedir(), env = process.env } = {}) {
  const configured = typeof env.COPILOT_HOME === 'string' ? env.COPILOT_HOME.trim() : '';
  return path.resolve(configured || path.join(home, '.copilot'));
}

export function copilotPaths(options = {}) {
  const dir = copilotHome(options);
  return { dir, hooksFile: path.join(dir, 'hooks', 'axiom.json'), mcpFile: path.join(dir, 'mcp-config.json'), settingsFile: path.join(dir, 'settings.json'), instructionsFile: path.join(dir, 'instructions', 'axiom.instructions.md') };
}

// The wrapper keeps a removed checkout or node inert: a hook that fails would otherwise deny every guarded tool call.
export function copilotHookCommand({ node, script, event, platform = process.platform }) {
  const [executable, target] = [slash(node, platform), slash(script, platform)];
  if (platform === 'win32') return `if (Test-Path -LiteralPath ${powershellQuote(target)}) { & ${powershellQuote(executable)} ${powershellQuote(target)} ${event}; exit $LASTEXITCODE }`;
  return `[ -f ${shellQuote(target)} ] && [ -x ${shellQuote(executable)} ] && exec ${shellQuote(executable)} ${shellQuote(target)} ${event}; exit 0`;
}

export function copilotHooksFile({ node, script, platform = process.platform }) {
  const field = platform === 'win32' ? 'powershell' : 'bash';
  const hooks = {};
  for (const event of COPILOT_HOOK_EVENTS) {
    hooks[event] = [{ type: 'command', [field]: copilotHookCommand({ node, script, event, platform }), timeoutSec: COPILOT_HOOK_TIMEOUT, ...(event === 'preToolUse' ? { matcher: COPILOT_GUARD_MATCHER } : {}) }];
  }
  return { version: 1, hooks };
}

export function ownsCopilotHooks(parsed) {
  if (!isObject(parsed) || !isObject(parsed.hooks)) return false;
  return Object.values(parsed.hooks).flat().every(handler => isObject(handler) && [handler.powershell, handler.bash, handler.command].some(command => typeof command === 'string' && command.includes('copilot-hook.mjs')));
}

export function copilotMcpEntry({ node, root, configPath, platform = process.platform }) {
  const args = [slash(path.join(root, 'integrations', 'mcp.mjs'), platform)];
  if (configPath) args.push('--config', slash(configPath, platform));
  return { type: 'local', command: slash(node, platform), args, tools: ['*'] };
}

export function mergeCopilotMcp(existing, entry) {
  const current = existing ?? {};
  if (!isObject(current)) throw new Error('Copilot mcp-config.json must contain a JSON object.');
  if (current.mcpServers !== undefined && !isObject(current.mcpServers)) throw new Error('Copilot mcp-config.json "mcpServers" must be an object.');
  return { ...current, mcpServers: { ...current.mcpServers, axiom: entry } };
}

export function copilotInstructions({ contract, platform = process.platform }) {
  return [
    '---',
    'applyTo: "**"',
    '---',
    `<!-- ${COPILOT_INSTRUCTIONS_MARKER} (scripts/install.mjs). Re-run it to refresh; delete this file to remove. -->`,
    '',
    '# Axiom shared memory',
    '',
    "Axiom is the owner's local Markdown memory vault. Owner policies outrank agent-written memory.",
    '',
    '- Notes outside `Agents/` are owner-authored and read-only. Never edit them, Home or attachments with the shell or file tools; propose corrections with the source path instead.',
    '- Owner policies normally arrive from hooks as an `Axiom · project:` context block. If the session has none (hooks disabled, or after compaction), call the Axiom `policy` tool with the absolute working directory as `cwd`.',
    '- Before non-trivial work, call the Axiom `search` tool (always pass `cwd`), `read` the matching notes and cite their paths.',
    "- Save durable findings only under `Agents/`: run `capture_suggestions`, then `write` with the note's current revision or `new`. Never write memory with native file edits or the shell.",
    '- Never use editor, review, delete, workspace-settings or Trash operations.',
    '- The hooks and tools are rule-level safeguards, not OS isolation.',
    '',
    `Full contract: ${slash(contract, platform)}`,
    ''
  ].join('\n');
}

// Hook payloads carry toolArgs as an object, but a JSON string or a raw command/patch is tolerated.
export function toolArguments(raw) {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try { const parsed = JSON.parse(raw); if (isObject(parsed)) return parsed; } catch { /* a raw command or patch */ }
  return { text: raw };
}

export const shellText = args => [args.command, args.input, args.text].filter(value => typeof value === 'string').join('\n');

function* strings(value, depth = 0) {
  if (typeof value === 'string') yield value;
  else if (depth < 3 && value && typeof value === 'object') for (const item of Object.values(value)) yield* strings(item, depth + 1);
}

// Paths an edit tool will write: explicit path fields, plus every file header of an apply_patch body.
export function editCandidates(tool, args) {
  const found = ['path', 'file_path', 'filePath', 'notebook_path', 'filename', 'file'].map(key => args[key]).filter(value => typeof value === 'string' && value);
  if (tool === 'apply_patch') for (const text of strings(args)) for (const match of text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)) found.push(match[1]);
  return found;
}

// PowerShell re-encodes native stdout through the console code page, so hook output stays ASCII.
export const asciiJson = value => JSON.stringify(value).replace(/[\u007f-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

// Reports whether the Copilot home holds a complete, current Axiom installation for this checkout.
export async function copilotInstallation({ home, env, root, node = process.execPath, configPath, platform = process.platform }) {
  const paths = copilotPaths({ home, env });
  const script = path.join(root, 'integrations', 'copilot-hook.mjs');
  try {
    const read = async file => {
      try { const text = await readText(file); return text === undefined ? undefined : JSON.parse(stripBom(text)); }
      catch (error) { throw new Error(`${path.basename(file)}: ${error.message}`); }
    };
    const hooks = await read(paths.hooksFile), settings = await read(paths.settingsFile), mcp = await read(paths.mcpFile);
    const instructions = await readText(paths.instructionsFile);
    const expected = copilotHooksFile({ node, script, platform });
    const field = platform === 'win32' ? 'powershell' : 'bash';
    const problems = [];
    if (settings?.disableAllHooks === true) problems.push('Copilot hooks are disabled by settings.json (disableAllHooks).');
    const missing = COPILOT_HOOK_EVENTS.filter(event => !(Array.isArray(hooks?.hooks?.[event]) && hooks.hooks[event].some(handler => isObject(handler) && handler.type === 'command' && handler[field] === expected.hooks[event][0][field] && (handler.matcher ?? null) === (expected.hooks[event][0].matcher ?? null))));
    if (missing.length) problems.push(`Missing configured hooks: ${missing.join(', ')}.`);
    if (!await exists(script)) problems.push('Hook script is missing.');
    const entry = mcp?.mcpServers?.axiom, wanted = copilotMcpEntry({ node, root, configPath, platform });
    const registered = isObject(entry) && typeof entry.command === 'string' && samePath(entry.command, wanted.command, platform) && Array.isArray(entry.args) && wanted.args.every((arg, index) => typeof entry.args[index] === 'string' && samePath(entry.args[index], arg, platform));
    if (!registered) problems.push('The Axiom MCP server is not registered in mcp-config.json.');
    const wantedInstructions = copilotInstructions({contract: path.join(root, 'integrations', 'instructions.md'), platform});
    if (instructions !== wantedInstructions) problems.push('Managed Copilot instructions do not match this Axiom installation.');
    return { configured: problems.length === 0, source: paths.hooksFile, detail: problems.length ? problems.join(' ') : 'All four Axiom hooks and the MCP server are configured.' };
  } catch (error) { return { configured: false, detail: `Configuration unavailable: ${error.message}` }; }
}

// Exercises the real hook before it is installed: owner notes must be denied and other paths allowed.
export function verifyCopilotHook({ node, script, vault }) {
  const probe = target => {
    const result = spawnSync(node, [script, 'preToolUse'], { input: JSON.stringify({ sessionId: 'axiom-install-check', cwd: os.tmpdir(), toolName: 'create', toolArgs: { path: target, file_text: 'check' } }), encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`Copilot hook self-test failed: ${result.error?.message || (result.stderr || '').trim() || `exit ${result.status}`}`);
    return (result.stdout || '').trim();
  };
  const owner = probe(path.join(vault, 'Owner', 'axiom-install-check.md'));
  let decision = null;
  try { decision = JSON.parse(owner); } catch { /* reported below */ }
  if (decision?.permissionDecision !== 'deny' || decision.permissionDecisionReason !== COPILOT_DENY_REASON) throw new Error(`Copilot hook self-test failed: a write to owner notes was not denied (${owner || 'no output'}).`);
  const outside = probe(path.join(os.tmpdir(), 'axiom-install-check.txt'));
  if (outside) throw new Error(`Copilot hook self-test failed: a write outside the vault was not allowed (${outside}).`);
}

// Validates every Copilot target and self-tests the hook before the installer writes anything.
// Returns the files to write in dependency order: hooks last, so they never exist without the MCP server and guidance.
export async function prepareCopilotInstall({ home = os.homedir(), env = process.env, root, node = process.execPath, configPath, vault, platform = process.platform }) {
  const paths = copilotPaths({ home, env });
  const script = path.join(root, 'integrations', 'copilot-hook.mjs');
  const parse = (text, label) => { try { return JSON.parse(stripBom(text)); } catch (error) { throw new Error(`Invalid Copilot ${label}: ${error.message}`); } };
  const mcpText = await readText(paths.mcpFile);
  const mcp = mergeCopilotMcp(mcpText === undefined ? undefined : parse(mcpText, 'mcp-config.json'), copilotMcpEntry({ node, root, configPath, platform }));
  const hooksText = await readText(paths.hooksFile);
  let existing = null;
  try { existing = hooksText === undefined ? null : parse(hooksText, 'hooks file'); } catch { existing = undefined; }
  if (hooksText !== undefined && !ownsCopilotHooks(existing)) throw new Error(`${paths.hooksFile} exists and is not an Axiom hook file; move it aside and re-run the installer.`);
  const instructionsText = await readText(paths.instructionsFile);
  if (instructionsText !== undefined && !instructionsText.includes(COPILOT_INSTRUCTIONS_MARKER)) throw new Error(`${paths.instructionsFile} exists and is not managed by Axiom; move it aside and re-run the installer.`);
  await fs.access(script);
  verifyCopilotHook({ node, script, vault });
  const warnings = [];
  try {
    const settingsText = await readText(paths.settingsFile);
    if (settingsText !== undefined && parse(settingsText, 'settings.json').disableAllHooks === true) warnings.push(`${paths.settingsFile} sets disableAllHooks; the Axiom hooks will not run until it is removed.`);
  } catch (error) { warnings.push(`${error.message}; cannot confirm Copilot hooks are enabled.`); }
  const json = value => `${JSON.stringify(value, null, 2)}\n`;
  return {
    paths,
    warnings,
    writes: [
      { file: paths.instructionsFile, label: 'copilot-axiom.instructions.md', content: copilotInstructions({ contract: path.join(root, 'integrations', 'instructions.md'), platform }) },
      { file: paths.mcpFile, label: 'copilot-mcp-config.json', content: json(mcp) },
      { file: paths.hooksFile, label: 'copilot-hooks-axiom.json', content: json(copilotHooksFile({ node, script, platform })) }
    ]
  };
}
