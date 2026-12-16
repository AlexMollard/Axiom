import { COPILOT_DENY_REASON, COPILOT_EDIT_TOOLS, COPILOT_HOOK_EVENTS, COPILOT_SHELL_TOOLS, editCandidates, shellText, toolArguments } from '../src/copilot-integration.mjs';
import { loadSeen, readHookInput, resetSeen, saveSeen, sessionId, shellCandidates, shellMutates, text, writeGuardFailed, writeHookJson } from '../src/hook-support.mjs';

// GitHub Copilot CLI hook. The event name is argv[2] because Copilot's payload does not carry it.
// Context events print {additionalContext}; preToolUse prints {permissionDecision: 'deny'} or nothing to allow.
const event = process.argv[2];
// Copilot sends camelCase; snake_case is accepted for payloads from other Copilot clients.
const pick = (input, ...keys) => keys.map(key => input[key]).find(value => value !== undefined);

async function context(input) {
  const prompt = event === 'userPromptSubmitted';
  // Subagent prompts fire userPromptSubmitted too, under the child's identity; their context comes from subagentStart.
  if (prompt && (pick(input, 'agentId', 'agent_id') || pick(input, 'parentAgentId', 'parent_agent_id'))) return;
  const { loadConfig, policies } = await import('../src/memory.mjs');
  const { observeHarness } = await import('../src/harness-status.mjs');
  const config = await loadConfig();
  const cwd = text(input.cwd) || process.cwd();
  const session = sessionId(pick(input, 'sessionId', 'session_id'));
  // A fresh session holds no earlier references; a resumed one still does.
  if (session && event === 'sessionStart' && input.source !== 'resume') await resetSeen(config, session);
  const seen = session && prompt ? await loadSeen(config, session) : null;
  const additionalContext = await policies(config, cwd, prompt ? text(input.prompt) : '', { source: 'copilot', maxBytes: 8192, referencesOnly: prompt, lean: event === 'subagentStart', ...(seen ? { seen } : {}) });
  if (seen && additionalContext) await saveSeen(config, session, seen);
  await observeHarness(config, 'copilot', event);
  if (additionalContext) await writeHookJson({ additionalContext });
}

// Returns a denial reason, or nothing to allow. Read-only shell commands never load the vault configuration.
async function guardReason(input) {
  const tool = text(pick(input, 'toolName', 'tool_name'));
  const shell = COPILOT_SHELL_TOOLS.includes(tool);
  if (!shell && !COPILOT_EDIT_TOOLS.includes(tool)) return;
  const args = toolArguments(pick(input, 'toolArgs', 'tool_input', 'toolInput'));
  let candidates;
  if (shell) {
    const command = shellText(args);
    if (!shellMutates(command)) return;
    candidates = shellCandidates(command);
  } else candidates = editCandidates(tool, args);
  if (!candidates.length) return;
  const { loadConfig, isProtectedPath } = await import('../src/memory.mjs');
  const config = await loadConfig();
  const cwd = text(input.cwd) || process.cwd();
  for (const candidate of candidates) if (await isProtectedPath(config, candidate, cwd)) return COPILOT_DENY_REASON;
}

if (!COPILOT_HOOK_EVENTS.includes(event)) {
  console.error(`Axiom Copilot hook: unknown event ${JSON.stringify(event)}`);
  process.exitCode = 1;
} else if (event === 'preToolUse') {
  // Copilot denies a tool call when a preToolUse hook crashes, so a broken guard is reported as a denial with a reason.
  let reason;
  try { reason = await guardReason(await readHookInput()); }
  catch (error) { reason = writeGuardFailed(error, 'delete hooks/axiom.json from the Copilot home to remove the hooks'); }
  if (reason) await writeHookJson({ permissionDecision: 'deny', permissionDecisionReason: reason });
} else {
  try { await context(await readHookInput()); }
  catch (error) { console.error(`Axiom ${event}: ${error.message}`); process.exitCode = 1; }
}
