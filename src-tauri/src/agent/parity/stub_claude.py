#!/usr/bin/env -S python3 -I -B
"""Stand-in for the `claude` CLI in the parity suite: no model, no credentials. Plays the script
next to it as stream-json, asks through the `approve` tool of the MCP config it was given for
every tool that is not in --allowedTools, and calls AMark's tools over MCP."""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import stub_common as common  # noqa: E402

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("2.1.333 (Claude Code stub)")
    sys.exit(0)
if args[:2] == ["auth", "status"]:
    print('{"loggedIn":true,"email":"stub@example.invalid"}')
    sys.exit(0)


def option(name):
    return args[args.index(name) + 1] if name in args else None


with open(option("--mcp-config")) as f:
    server = json.load(f)["mcpServers"]["amark"]
mcp = common.Mcp(server["url"], server["headers"])
allowed = option("--allowedTools").split(",")
resume = option("--resume")
state = common.load_state("stub-claude-conversation")
common.log({"argv": args})
if resume and common.forgotten(resume, state):
    # As Claude Code 2.1.333 does, at once, before any message is read: stderr, one error result
    # that names it, exit code 1.
    sys.stderr.write("No conversation found with session ID: %s\n" % resume)
    sys.stderr.flush()
    common.emit({"type": "result", "subtype": "error_during_execution", "duration_ms": 0, "is_error": True, "num_turns": 0, "session_id": resume, "total_cost_usd": 0,
                 "usage": {"input_tokens": 0, "output_tokens": 0}, "errors": ["No conversation found with session ID: " + resume]})
    sys.exit(1)
if not resume:
    common.new_conversation(state)
incoming = common.Incoming()
counter = [0]


class Stopped(Exception):
    pass


class SignedOut(Exception):
    """The sign-in ran out in the middle of the session."""


def new_id(prefix):
    counter[0] += 1
    return "%s_%d_%d" % (prefix, os.getpid(), counter[0])


def stream(kind, text):
    message = new_id("msg")

    def event(e):
        common.emit({"type": "stream_event", "event": e, "api_message_id": message})

    field = "text" if kind == "text" else "thinking"
    event({"type": "content_block_start", "index": 0, "content_block": {"type": kind, field: ""}})
    half = len(text) // 2
    for part in (text[:half], text[half:]):
        event({"type": "content_block_delta", "index": 0, "delta": {"type": field + "_delta", field: part}})
    common.emit({"type": "assistant", "message": {"id": message, "content": [{"type": kind, field: text}]}})
    event({"type": "content_block_stop", "index": 0})


def tool_use(name, inp):
    use = new_id("toolu")
    common.emit({"type": "assistant", "message": {"id": new_id("msg"), "content": [{"type": "tool_use", "id": use, "name": name, "input": inp}]}})
    return use


def tool_result(use, text, is_error):
    common.emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": use, "content": text, "is_error": is_error}]}})


def permitted(name, inp, use):
    """(allowed, message): asks AMark unless the tool is pre-allowed."""
    if name in allowed:
        return True, ""
    text, _ = mcp.call("approve", {"tool_name": name, "input": inp, "tool_use_id": use})
    decision = json.loads(text)
    return decision.get("behavior") == "allow", decision.get("message", "")


def own_tool(own):
    use = tool_use(own["tool"], own["input"])
    ok, message = permitted(own["tool"], own["input"], use)
    if ok:
        tool_result(use, common.apply_effect(own), False)
    else:
        tool_result(use, message, True)


def shell_effect(command, effect):
    """A file deleted or moved with the shell, as Claude Code does it."""
    inp = {"command": command}
    use = tool_use("Bash", inp)
    ok, message = permitted("Bash", inp, use)
    if ok:
        effect()
        tool_result(use, "", False)
    else:
        tool_result(use, message, True)


def stop_requested(line):
    if isinstance(line, dict) and line.get("type") == "control_request" and line.get("request", {}).get("subtype") == "interrupt":
        common.emit({"type": "control_response", "response": {"subtype": "success", "request_id": line["request_id"]}})
        return True
    return False


def run_step(step):
    if "say" in step:
        stream("text", step["say"])
    elif "think" in step:
        stream("thinking", step["think"])
    elif "say_resumed" in step:
        stream("text", "resumed: " + ("yes" if resume == state["session"] else "no"))
    elif "mcp" in step:
        call = step["mcp"]
        name = "mcp__amark__" + call["tool"]
        use = tool_use(name, call["input"])
        ok, message = permitted(name, call["input"], use)
        if ok:
            tool_result(use, *mcp.call(call["tool"], call["input"]))
        else:
            tool_result(use, message, True)
    elif "own" in step:
        own_tool(step["own"])
    elif "change" in step:
        # Claude Code changes one file per call.
        for own in step["change"]:
            own_tool(own)
    elif "delete" in step:
        path = step["delete"]
        shell_effect(common.delete_command(path), lambda: os.remove(path))
    elif "move" in step:
        source, target = step["move"]
        shell_effect(common.move_command(source, target), lambda: os.rename(source, target))
    elif "auth_expired" in step:
        raise SignedOut()
    elif "flood" in step:
        common.flood()
    elif "crash" in step:
        # The process dies mid-turn, silently, as a killed or crashed agent would.
        sys.stdout.flush()
        os._exit(step["crash"])
    elif "wait_interrupt" in step:
        while True:
            line = incoming.next()
            if line is None:
                sys.exit(0)
            if stop_requested(line):
                raise Stopped()
    else:
        raise RuntimeError("unknown step %r" % step)


def turn():
    common.emit({"type": "system", "subtype": "init", "session_id": state["session"], "model": "claude-stub-1", "tools": []})
    stopped = False
    try:
        for step in common.next_turn(state):
            run_step(step)
            # A stop that came while the step ran ends the turn here.
            if stop_requested(incoming.poll()):
                raise Stopped()
    except Stopped:
        stopped = True
    except SignedOut:
        common.emit({"type": "result", "subtype": "success", "is_error": True, "session_id": state["session"], "total_cost_usd": 0, "duration_ms": 5, "num_turns": 1,
                     "usage": {"input_tokens": 100, "output_tokens": 0},
                     "result": 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}'})
        return
    common.emit({
        "type": "result",
        "subtype": "error_during_execution" if stopped else "success",
        "is_error": stopped,
        "result": "",
        "session_id": state["session"],
        "total_cost_usd": 0.01,
        "duration_ms": 5,
        "num_turns": 1,
        "usage": {"input_tokens": 100, "output_tokens": 20},
    })


while True:
    line = incoming.next()
    if line is None:
        break
    if line.get("type") == "user":
        common.log({"user": line["message"]["content"]})
        turn()
    else:
        stop_requested(line)
