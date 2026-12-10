"""Axiom shared memory for Hermes Agent. Managed by the Axiom installer (scripts/install.mjs).

Hermes runs sessions inside its gateway, so a shell hook only sees the gateway's directory. This plugin
runs in-process, reads the calling session's real working directory, and forwards each hook to Axiom's
Node hook (integrations/hermes-hook.mjs), named with the Node executable in axiom.json beside this file.
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
# Under Hermes' 30-second plugin callback limit, past which a pre_tool_call is blocked.
TIMEOUT = 15
GUARDED_TOOLS = ("terminal", "write_file", "patch")
NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0


def _target():
    """(node, script), or None when the checkout or Node is gone: the plugin then stays inert."""
    try:
        with open(os.path.join(HERE, "axiom.json"), encoding="utf-8") as handle:
            settings = json.load(handle)
        node, script = settings["node"], settings["script"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return (node, script) if os.path.isfile(node) and os.path.isfile(script) else None


def _run(target, payload):
    result = subprocess.run(list(target), input=json.dumps(payload, default=str), capture_output=True, text=True, encoding="utf-8",
                            errors="replace", timeout=TIMEOUT, creationflags=NO_WINDOW)
    if result.returncode != 0:
        raise RuntimeError((result.stderr or "").strip()[-400:] or f"exit {result.returncode}")
    output = result.stdout.strip()
    return json.loads(output) if output else None


def register(ctx) -> None:
    def session_cwd(task_id):
        # Follows the session terminal's last cd; before any command, the directory the session was opened in.
        try:
            from tools.terminal_tool import tool_session_cwd
            current = tool_session_cwd(task_id)
            if current:
                return current
        except Exception:
            pass
        try:
            return ctx.session_cwd() or ""
        except Exception:
            return ""

    def delegated():
        try:
            return bool(ctx.in_delegated_child())
        except Exception:
            return False

    def on_pre_llm_call(session_id=None, task_id=None, user_message=None, is_first_turn=False, platform=None, **_):
        target = _target()
        if not target:
            return None
        payload = {"hook_event_name": "pre_llm_call", "session_id": session_id, "cwd": session_cwd(task_id),
                   "extra": {"user_message": user_message, "is_first_turn": bool(is_first_turn), "platform": platform,
                             "delegated": delegated()}}
        try:
            output = _run(target, payload)
        except Exception as exc:  # context is optional: the turn proceeds without it
            print(f"Axiom pre_llm_call: {exc}", file=sys.stderr)
            return None
        return {"context": output["context"]} if isinstance(output, dict) and output.get("context") else None

    def on_post_compaction(session_id=None, task_id=None, **_):
        target = _target()
        if not target:
            return None
        try:
            _run(target, {"hook_event_name": "post_compaction", "session_id": session_id, "cwd": session_cwd(task_id), "extra": {}})
        except Exception as exc:
            print(f"Axiom post_compaction: {exc}", file=sys.stderr)
        return None

    def on_pre_tool_call(tool_name=None, args=None, task_id=None, session_id=None, **_):
        if tool_name not in GUARDED_TOOLS:
            return None
        target = _target()
        if not target:
            return None
        payload = {"hook_event_name": "pre_tool_call", "tool_name": tool_name, "tool_input": args if isinstance(args, dict) else {},
                   "session_id": session_id, "cwd": session_cwd(task_id), "extra": {}}
        try:
            output = _run(target, payload)
        except Exception as exc:  # an unchecked write is refused, with the reason, as the Node guard does itself
            return {"action": "block", "message": f"Axiom write guard failed: {exc}. Fix the Axiom install, or disable the axiom Hermes plugin."}
        if isinstance(output, dict) and output.get("decision") == "block" and output.get("reason"):
            return {"action": "block", "message": output["reason"]}
        return None

    ctx.register_hook("pre_llm_call", on_pre_llm_call)
    ctx.register_hook("post_compaction", on_post_compaction)
    ctx.register_hook("pre_tool_call", on_pre_tool_call)
