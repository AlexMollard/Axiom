import path from 'node:path';
import { HERMES_DENY_REASON, HERMES_HOOK_EVENTS, hermesEditCandidates, hermesPromptText } from '../src/hermes-integration.mjs';
import { asciiJson, loadSeen, resetSeen, saveSeen, sessionId, shellCandidates, shellMutates } from '../src/hook-support.mjs';

// Hermes Agent hook, called by the Axiom Hermes plugin (integrations/hermes-plugin) with the session's real
// directory as cwd; it also accepts Hermes' shell-hook payload. The event name comes from hook_event_name.
// pre_llm_call prints {context}: the owner block on a conversation's first turn (or the first after a compaction),
// matching references on every turn. post_compaction marks the session for that resend.
// pre_tool_call prints {decision: 'block'} or nothing to allow.
const RESEND = 'axiom:resend-owner-block';
const text = value => typeof value === 'string' ? value : '';
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const write = output => new Promise((resolve, reject) => process.stdout.write(asciiJson(output), error => error ? reject(error) : resolve()));

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''));
  if (!isObject(input)) throw new Error('hook input must be a JSON object');
  return input;
}

async function context(input, event) {
  const { loadConfig, policies } = await import('../src/memory.mjs');
  const { observeHarness } = await import('../src/harness-status.mjs');
  const config = await loadConfig();
  const session = sessionId(input.session_id);
  const extra = isObject(input.extra) ? input.extra : {};
  if (event === 'post_compaction') {
    // A compacted conversation no longer holds the owner block or earlier references.
    if (session) await saveSeen(config, session, new Set([RESEND]));
    await observeHarness(config, 'hermes', event);
    return;
  }
  const cwd = text(input.cwd) || process.cwd();
  let seen = session ? await loadSeen(config, session) : null;
  const full = extra.is_first_turn === true || !!seen?.has(RESEND);
  if (full && session) { await resetSeen(config, session); seen = new Set(); }
  const usage = { source: 'hermes', maxBytes: 8192 };
  // The Axiom Hermes plugin marks delegated children; like other harnesses' sub-agents, they get pointers to the owner notes.
  const owner = full ? await policies(config, cwd, '', { ...usage, lean: extra.delegated === true }) : '';
  // The references budget counts the owner block too, so both together stay under Hermes' 10,000-character spill limit.
  const prompt = hermesPromptText(extra.user_message);
  const references = prompt ? await policies(config, cwd, prompt, { ...usage, referencesOnly: true, ...(seen ? { seen } : {}) }) : '';
  if (seen && (full || references)) await saveSeen(config, session, seen);
  await observeHarness(config, 'hermes', event);
  const additional = [owner, references].filter(Boolean).join('\n\n');
  if (additional) await write({ context: additional });
}

// Returns a block reason, or nothing to allow. Read-only shell commands never load the vault configuration.
async function guardReason(input) {
  const tool = text(input.tool_name);
  const args = isObject(input.tool_input) ? input.tool_input : {};
  let candidates;
  if (tool === 'terminal') {
    const command = text(args.command);
    if (!shellMutates(command)) return;
    candidates = shellCandidates(command);
  } else if (tool === 'write_file' || tool === 'patch') candidates = hermesEditCandidates(tool, args);
  else return;
  if (!candidates.length) return;
  const { loadConfig, isProtectedPath } = await import('../src/memory.mjs');
  const config = await loadConfig();
  // The plugin's cwd follows the session terminal, but a tool can name another directory: a relative path is checked against each.
  const dirs = [...new Set([text(input.cwd), text(args.workdir), text(process.env.TERMINAL_CWD)].filter(dir => path.isAbsolute(dir)))];
  if (!dirs.length) dirs.push(process.cwd());
  for (const candidate of candidates) for (const dir of dirs) if (await isProtectedPath(config, candidate, dir)) return HERMES_DENY_REASON;
}

// Unreadable input names no event, and a block on pre_llm_call would veto the whole turn, so it only logs.
let input, event;
try { input = await readInput(); event = input.hook_event_name; }
catch (error) { console.error(`Axiom Hermes hook input: ${error.message}`); process.exit(1); }
if (!HERMES_HOOK_EVENTS.includes(event)) {
  console.error(`Axiom Hermes hook: unknown event ${JSON.stringify(event)}`);
  process.exitCode = 1;
} else if (event === 'pre_tool_call') {
  // Hermes fails open when a hook crashes, so a broken guard reports itself as a block with a reason.
  let reason;
  try { reason = await guardReason(input); }
  catch (error) { reason = `Axiom write guard failed: ${error.message}. Fix the Axiom install, or disable the axiom Hermes plugin.`; }
  if (reason) await write({ decision: 'block', reason });
} else {
  try { await context(input, event); }
  catch (error) { console.error(`Axiom ${event}: ${error.message}`); process.exitCode = 1; }
}
