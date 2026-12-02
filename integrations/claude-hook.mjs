import { loadConfig, policies, isProtectedPath } from '../src/memory.mjs';
import { observeHarness } from '../src/harness-status.mjs';
import { loadSeen, resetSeen, saveSeen, sessionId, shellCandidates, shellMutates } from '../src/hook-support.mjs';

const input = await new Promise((resolve, reject) => {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { data += chunk; });
  process.stdin.on('end', () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
  process.stdin.on('error', reject);
}).catch(error => { console.error(`Axiom hook input: ${error.message}`); process.exit(2); });

const event = input.hook_event_name;
const cwd = input.cwd || process.cwd();
if (event === 'PreToolUse' && !['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'].includes(input.tool_name)) process.exit(0);
try {
  const config = await loadConfig();
  if (event === 'SessionStart' || event === 'UserPromptSubmit' || event === 'SubagentStart') {
    // SessionStart (incl. compact) carries the owner block, SubagentStart only pointers to it; prompts add only unseen matching references.
    const prompt = event === 'UserPromptSubmit';
    const session = sessionId(input.session_id);
    // A fresh, cleared or compacted context no longer holds earlier references; a resumed one does.
    if (session && event === 'SessionStart' && input.source !== 'resume') await resetSeen(config, session);
    const seen = session && prompt ? await loadSeen(config, session) : null;
    const context = await policies(config, cwd, prompt ? (input.prompt || '') : '', {source: 'claude', maxBytes: 8192, referencesOnly: prompt, lean: event === 'SubagentStart', ...(seen ? {seen} : {})});
    if (seen && context) await saveSeen(config, session, seen);
    await observeHarness(config, 'claude', event);
    if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }));
  } else if (event === 'PreToolUse') {
    const name = input.tool_name || '';
    const args = input.tool_input || {};
    let blocked = false;
    if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
      const candidate = args.file_path || args.notebook_path || args.path;
      blocked = typeof candidate === 'string' && await isProtectedPath(config, candidate, cwd);
    } else if (['Bash', 'PowerShell'].includes(name) && typeof args.command === 'string') {
      if (shellMutates(args.command)) {
        for (const candidate of shellCandidates(args.command)) {
          if (await isProtectedPath(config, candidate, cwd)) { blocked = true; break; }
        }
      }
    }
    if (blocked) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Axiom owner notes and attachments are read-only. Propose corrections instead.' } }));
  }
} catch (error) {
  console.error(`Axiom ${event}: ${error.message}`);
  if (event === 'UserPromptSubmit' || event === 'PreToolUse') process.exitCode = 2;
  else process.exitCode = 1;
}
