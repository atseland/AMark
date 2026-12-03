#!/usr/bin/env -S python3 -I -B
"""Stand-in for `gemini --acp` in the parity suite: no model, no credentials. Plays the script
next to it over the Agent Client Protocol, shaped as Gemini CLI 0.72.0 sends it: tool calls carry
no input, writes go through `fs/*` after a permission request, and AMark's tools are called over
the MCP server named in `session/new`."""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import stub_common as common  # noqa: E402

args = sys.argv[1:]


def setting(name, default):
    """What a test put next to the stub to make it behave otherwise."""
    try:
        with open(common.path(name)) as f:
            return f.read().strip()
    except FileNotFoundError:
        return default


if args[:1] == ["--version"]:
    print(setting("version", "0.72.0") + " (Gemini CLI stub)")
    sys.exit(0)
if args[:1] == ["--help"]:
    print("--acp --experimental-acp --approval-mode --admin-policy --allowed-mcp-server-names -e, --extensions --skip-trust -m, --model")
    sys.exit(0)
# AMark's rules come with every start, and can be read from inside the sandbox.
rules = os.path.join(args[args.index("--admin-policy") + 1], "amark.toml")
with open(rules) as f:
    assert 'toolName = "*"' in f.read(), rules

state = common.load_state("stub-gemini-conversation")
common.log({"argv": args})
incoming = common.Incoming()
counter = [0]
session = {"id": None, "mcp": None, "resumed": False, "cwd": None, "cancel": False}
USAGE = {"inputTokens": 100, "outputTokens": 20, "totalTokens": 120}


class Stopped(Exception):
    pass


class SignedOut(Exception):
    """The sign-in ran out in the middle of the session."""


def send(message):
    message["jsonrpc"] = "2.0"
    common.emit(message)


def update(body):
    send({"method": "session/update", "params": {"sessionId": session["id"], "update": body}})


def note(line):
    if isinstance(line, dict) and line.get("method") == "session/cancel":
        session["cancel"] = True


def request(method, params):
    """The client's answer to a request of the agent."""
    counter[0] += 1
    n = counter[0]
    params["sessionId"] = session["id"]
    send({"id": n, "method": method, "params": params})
    while True:
        line = incoming.next()
        if line is None:
            sys.exit(0)
        if line.get("id") == n and "method" not in line:
            return line
        note(line)


def text(value):
    return [{"type": "content", "content": {"type": "text", "text": value}}]


def say(value, kind="agent_message_chunk"):
    half = len(value) // 2
    for part in (value[:half], value[half:]):
        update({"sessionUpdate": kind, "content": {"type": "text", "text": part}})
    if kind == "agent_message_chunk":
        # As after every answer of the model.
        update({"sessionUpdate": "usage_update", "used": 120, "size": 1048576})


def call_id(tool):
    counter[0] += 1
    return "%s__%s_%d_%d" % (tool, tool, os.getpid(), counter[0])


def tool_call(call, status, **more):
    update(dict(call, sessionUpdate="tool_call", status=status, **more))


def ended(call, ok, content):
    update({"sessionUpdate": "tool_call_update", "toolCallId": call["toolCallId"], "status": "completed" if ok else "failed", "content": content, "kind": call["kind"]})


def permitted(call):
    options = [
        {"optionId": "proceed_always", "name": "Allow for this session", "kind": "allow_always"},
        {"optionId": "proceed_once", "name": "Allow", "kind": "allow_once"},
        {"optionId": "cancel", "name": "Reject", "kind": "reject_once"},
    ]
    outcome = request("session/request_permission", {"options": options, "toolCall": dict(call, status="pending")})["result"]["outcome"]
    common.log({"permission": outcome})
    assert outcome.get("optionId") != "proceed_always", "AMark never lets the agent remember"
    return outcome.get("optionId") == "proceed_once"


def amark(tool, arguments):
    name = "mcp_amark_" + tool
    call = {"toolCallId": call_id(name), "title": "%s (amark MCP Server)" % tool, "kind": "other", "content": [], "locations": []}
    tool_call(call, "pending")
    asked = dict(call, _meta={"gemini-cli": {"mcp": {"server_name": "amark", "tool_name": tool}}})
    if not permitted(asked):
        return ended(call, False, text('Tool "%s" was canceled by the user.' % name))
    result, is_error = session["mcp"].call(tool, arguments)
    if is_error:
        result = "MCP tool '%s' reported tool error for function call: {...} with response: [%s]" % (tool, json.dumps(result))
    ended(call, not is_error, text(result))


def own(step):
    name, inp = step["tool"], step["input"]
    if name == "Bash":
        call = {"toolCallId": call_id("run_shell_command"), "title": inp["command"], "kind": "execute", "locations": [], "content": text("[current working directory %s]" % session["cwd"])}
        tool_call(call, "pending")
        if permitted(call):
            ended(call, True, text(common.apply_effect(step)))
        else:
            ended(call, False, text('Tool "run_shell_command" was canceled by the user.'))
    elif name == "WebSearch":
        # Its own web search is allowed by AMark's rules: it does not ask.
        call = {"toolCallId": call_id("google_web_search"), "title": 'Searching the web for: "%s"' % inp["query"], "kind": "search", "locations": [], "content": []}
        tool_call(call, "in_progress")
        ended(call, True, text(step.get("output", "")))
    elif name in ("Write", "Edit"):
        path = inp["file_path"]
        old = request("fs/read_text_file", {"path": path})["result"]["content"]
        new = inp["content"] if name == "Write" else old.replace(inp["old_string"], inp["new_string"], 1)
        tool = "write_file" if name == "Write" else "replace"
        call = {"toolCallId": call_id(tool), "title": "Writing to " + os.path.basename(path), "kind": "edit", "locations": [{"path": path}],
                "content": [{"type": "diff", "path": path, "oldText": old, "newText": new}]}
        tool_call(call, "pending")
        if not permitted(call):
            return ended(call, False, text('Tool "%s" was canceled by the user.' % tool))
        reply = request("fs/write_text_file", {"path": path, "content": new})
        if "error" in reply:
            ended(call, False, text(reply["error"]["message"]))
        else:
            # Gemini reports nothing for a write.
            ended(call, True, [])
    elif name == "Read":
        # read_file reads the disk itself, without asking, and reports nothing.
        path = inp["file_path"]
        call = {"toolCallId": call_id("read_file"), "title": os.path.basename(path), "kind": "read", "locations": [{"path": path}], "content": []}
        tool_call(call, "in_progress")
        ended(call, True, [])
    else:
        raise RuntimeError("unknown tool %r" % name)


def file_op(kind, paths, effect):
    """A delete or move as an ACP agent's own tool of that kind reports it (Gemini CLI itself
    uses its shell for these)."""
    call = {"toolCallId": call_id(kind + "_file"), "title": "%s %s" % (kind, " ".join(os.path.basename(p) for p in paths)), "kind": kind, "locations": [{"path": p} for p in paths], "content": []}
    tool_call(call, "pending")
    if permitted(call):
        effect()
        ended(call, True, text("done"))
    else:
        ended(call, False, text('Tool "%s_file" was canceled by the user.' % kind))


def run_step(step):
    if "say" in step:
        say(step["say"])
    elif "think" in step:
        say(step["think"], "agent_thought_chunk")
    elif "say_resumed" in step:
        say("resumed: " + ("yes" if session["resumed"] else "no"))
    elif "mcp" in step:
        amark(step["mcp"]["tool"], step["mcp"]["input"])
    elif "own" in step:
        own(step["own"])
    elif "change" in step:
        for one in step["change"]:
            own(one)
    elif "delete" in step:
        path = step["delete"]
        file_op("delete", [path], lambda: os.remove(path))
    elif "move" in step:
        source, target = step["move"]
        file_op("move", [source, target], lambda: os.rename(source, target))
    elif "fs" in step:
        common.log({"answered": request(step["fs"]["method"], dict(step["fs"]["params"]))})
    elif "permission" in step:
        call = step["permission"]
        tool_call(call, "pending")
        allowed = permitted(call)
        ended(call, allowed, text("ran" if allowed else "canceled"))
    elif "unreported_mcp" in step:
        # The call is at the server before the client has heard of it.
        tool, arguments = step["unreported_mcp"]["tool"], step["unreported_mcp"]["input"]
        result, is_error = session["mcp"].call(tool, arguments)
        name = "mcp_amark_" + tool
        call = {"toolCallId": call_id(name), "title": tool, "kind": "other"}
        tool_call(call, "completed", content=text(result))
    elif "mcp_abandon" in step:
        # Its MCP client gives up on a call (Gemini CLI: after 10 minutes) while AMark's card waits.
        a = step["mcp_abandon"]
        name = "mcp_amark_" + a["tool"]
        call = {"toolCallId": call_id(name), "title": "%s (amark MCP Server)" % a["tool"], "kind": "other", "content": [], "locations": []}
        tool_call(call, "pending")
        assert permitted(dict(call, _meta={"gemini-cli": {"mcp": {"server_name": "amark", "tool_name": a["tool"]}}}))
        common.log({"abandoned": session["mcp"].abandon(a["tool"], a["input"], a["after"], a["tell"])})
        ended(call, False, text("MCP error -32001: Request timed out"))
    elif "auth_expired" in step:
        raise SignedOut()
    elif "flood" in step:
        common.flood()
    elif "crash" in step:
        # The process dies mid-turn, silently, as a killed or crashed agent would.
        sys.stdout.flush()
        os._exit(step["crash"])
    elif "wait_interrupt" in step:
        while not session["cancel"]:
            line = incoming.next()
            if line is None:
                sys.exit(0)
            note(line)
    else:
        raise RuntimeError("unknown step %r" % step)


def drain():
    while True:
        line = incoming.poll()
        if not line:
            return
        note(line)


def prompt(message):
    session["cancel"] = False
    try:
        for step in common.next_turn(state):
            run_step(step)
            drain()
            if session["cancel"]:
                raise Stopped()
    except Stopped:
        return send({"id": message["id"], "result": {"stopReason": "cancelled"}})
    except SignedOut:
        return send({"id": message["id"], "error": {"code": -32000, "message": "Authentication required"}})
    send({"id": message["id"], "result": {"stopReason": "end_turn", "usage": USAGE}})


def opened(params):
    server = params["mcpServers"][0]
    assert server["type"] == "http" and server["name"] == "amark"
    session["mcp"] = common.Mcp(server["url"], {h["name"]: h["value"] for h in server["headers"]})
    session["cwd"] = params["cwd"]


while True:
    line = incoming.next()
    if line is None:
        break
    method, params = line.get("method"), line.get("params", {})
    if method == "initialize":
        common.log({"initialize": params})
        send({"id": line["id"], "result": {
            "protocolVersion": int(setting("protocol", "1")),
            "agentInfo": {"name": "gemini-cli", "title": "Gemini CLI", "version": "0.72.0"},
            "authMethods": [{"id": "gemini-api-key", "name": "Gemini API key"}],
            "agentCapabilities": {"loadSession": True, "promptCapabilities": {"image": True, "embeddedContext": True}, "mcpCapabilities": {"http": True, "sse": True}},
        }})
    elif method == "session/new":
        opened(params)
        common.new_conversation(state)
        session["id"] = state["session"]
        send({"id": line["id"], "result": {"sessionId": session["id"], "models": {"currentModelId": "gemini-stub-1", "availableModels": []}}})
        update({"sessionUpdate": "available_commands_update", "availableCommands": []})
    elif method == "session/load":
        opened(params)
        if common.forgotten(params["sessionId"], state):
            send({"id": line["id"], "error": {"code": -32603, "message": "Internal error", "data": {"details": 'Invalid session identifier "%s".' % params["sessionId"]}}})
            continue
        session["id"], session["resumed"] = params["sessionId"], True
        # The history, replayed before the answer.
        update({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "replayed question"}})
        say("replayed answer")
        send({"id": line["id"], "result": {}})
    elif method == "session/prompt":
        common.log({"prompt": params["prompt"]})
        prompt(line)
