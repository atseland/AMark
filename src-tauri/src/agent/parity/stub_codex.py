#!/usr/bin/env -S python3 -I -B
"""Stand-in for `codex app-server` (0.172) in the parity suite: no model, no credentials. Plays the
script next to it as the server's JSON-RPC (no "jsonrpc" field), asks for its own commands and
file changes with approval requests, and calls AMark's tools over the MCP server of the
conversation's configuration. It refuses what the real server would not take from AMark."""

import json
import os
import shlex
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import stub_common as common  # noqa: E402

def setting(name, default):
    """What a test put next to the stub to make it behave otherwise."""
    try:
        with open(common.path(name)) as f:
            return f.read().strip()
    except FileNotFoundError:
        return default


VERSION = setting("version", "0.172.0")
args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("codex-cli " + VERSION)
    sys.exit(0)
SCHEMA = {
    "ClientRequest.json": ["initialize", "account/read", "config/read", "model/list", "thread/start", "thread/resume", "turn/start", "turn/interrupt", "turn/steer", "thread/fork"],
    "ClientNotification.json": ["initialized"],
    "ServerNotification.json": ["item/started", "item/completed", "item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta",
                                "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "thread/tokenUsage/updated", "turn/started", "turn/completed"],
    "ServerRequest.json": ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"],
    "CommandExecutionRequestApprovalResponse.json": ["accept", "acceptForSession", "decline", "cancel"],
    "FileChangeRequestApprovalResponse.json": ["accept", "acceptForSession", "decline", "cancel"],
}
FIELDS = {
    "ThreadStartParams": ["cwd", "approvalPolicy", "approvalsReviewer", "developerInstructions", "config", "model"],
    "ThreadResumeParams": ["threadId", "cwd", "approvalPolicy", "approvalsReviewer", "developerInstructions", "config", "model"],
    "TurnStartParams": ["threadId", "input"],
    "TurnSteerParams": ["threadId", "expectedTurnId", "input"],
    "TurnInterruptParams": ["threadId", "turnId"],
}
if args[:2] == ["app-server", "generate-json-schema"] and args[2] == "--out":
    # As the real program writes it, cut down; `schema_lacks` names what this version dropped.
    lacks = setting("schema_lacks", "")
    for name, values in SCHEMA.items():
        with open(os.path.join(args[3], name), "w") as f:
            json.dump({"oneOf": [{"properties": {"method": {"enum": [v]}}} for v in values if v != lacks]}, f)
    with open(os.path.join(args[3], "codex_app_server_protocol.v2.schemas.json"), "w") as f:
        json.dump({"definitions": {d: {"properties": {p: {} for p in ps}} for d, ps in FIELDS.items()}}, f)
    sys.exit(0)
if args != ["app-server"]:
    sys.exit("unknown arguments %r" % args)

state = common.load_state("0199f000-0000-7000-8000-stub-thread")
incoming = common.Incoming()
counter = [0]
thread = {}


class Stopped(Exception):
    pass


class SignedOut(Exception):
    """The sign-in ran out in the middle of the session."""


def new_id(prefix):
    counter[0] += 1
    return "%s_%d_%d" % (prefix, os.getpid(), counter[0])


def reply(message, result):
    common.emit({"id": message["id"], "result": result})


def fail(message, text):
    common.emit({"id": message["id"], "error": {"code": -32600, "message": text}})


def notify(method, params):
    common.emit({"method": method, "params": params})


def turn_notify(method, **params):
    notify(method, dict(threadId=thread["id"], turnId=thread["turn"], **params))


def item(method, **fields):
    turn_notify(method, item=fields)


def next_message():
    message = incoming.next()
    if message is None:
        sys.exit(0)
    return message


def during_turn(message):
    """A message of the client while a turn runs. True: it was the stop request."""
    method = message.get("method")
    if method == "turn/interrupt":
        assert message["params"] == {"threadId": thread["id"], "turnId": thread["turn"]}, message
        reply(message, {})
        return True
    if method == "turn/steer":
        assert message["params"]["expectedTurnId"] == thread["turn"], message
        common.log({"steer": message["params"]["input"][0]["text"]})
        reply(message, {"turnId": thread["turn"]})
        return False
    raise RuntimeError("unexpected during a turn: %r" % message)


def poll():
    while True:
        message = incoming.poll()
        if message is False:
            return False
        if message is None:
            sys.exit(0)
        if during_turn(message):
            return True


def exchange(method, params):
    """A request to the client: its result, and whether a stop came while it waited."""
    request = new_id("req")
    common.emit({"id": request, "method": method, "params": dict(threadId=thread["id"], turnId=thread["turn"], startedAtMs=1, **params)})
    stopped = False
    while True:
        message = next_message()
        if message.get("id") == request and "method" not in message:
            break
        stopped = during_turn(message) or stopped
    notify("serverRequest/resolved", {"threadId": thread["id"], "requestId": request})
    return message["result"], stopped


def ask(method, params):
    """An approval request; True: accepted. Raises Stopped when the answer is `cancel`."""
    result, stopped = exchange(method, params)
    decision = result["decision"]
    assert decision in ("accept", "decline", "cancel"), "AMark keeps its own grants: %r" % decision
    common.log({"decision": decision, "method": method})
    if stopped or decision == "cancel":
        raise Stopped()
    return decision == "accept"


def say(text):
    use = new_id("msg")
    item("item/started", type="agentMessage", id=use, text="")
    half = len(text) // 2
    for part in (text[:half], text[half:]):
        turn_notify("item/agentMessage/delta", itemId=use, delta=part)
    item("item/completed", type="agentMessage", id=use, text=text)


def think(text):
    use = new_id("rs")
    item("item/started", type="reasoning", id=use, summary=[], content=[])
    half = len(text) // 2
    for part in (text[:half], text[half:]):
        turn_notify("item/reasoning/summaryTextDelta", itemId=use, summaryIndex=0, delta=part)
    item("item/completed", type="reasoning", id=use, summary=[text], content=[])


def command(own):
    use = new_id("call")
    wrapped = "/bin/zsh -lc " + shlex.quote(own["input"]["command"])
    fields = dict(type="commandExecution", id=use, command=wrapped, cwd=thread["cwd"], commandActions=[])
    item("item/started", status="inProgress", **fields)
    if ask("item/commandExecution/requestApproval", {"itemId": use, "command": wrapped, "cwd": thread["cwd"]}):
        item("item/completed", status="completed", aggregatedOutput=common.apply_effect(own), exitCode=0, **fields)
    else:
        item("item/completed", status="declined", aggregatedOutput=None, exitCode=None, **fields)


def patch_entry(own):
    """One file of an apply_patch, and what applying it does."""
    inp = own["input"]
    if own["tool"] == "Write":
        # `*** Add File` of apply_patch, which also replaces a file.
        return {"path": inp["file_path"], "kind": {"type": "add"}, "diff": inp["content"]}, lambda: common.apply_effect(own)
    if own["tool"] == "Edit":
        diff = "@@ -1 +1 @@\n" + "".join("-" + l for l in inp["old_string"].splitlines(True)) + "".join("+" + l for l in inp["new_string"].splitlines(True))
        return {"path": inp["file_path"], "kind": {"type": "update", "move_path": None}, "diff": diff}, lambda: common.apply_effect(own)
    if own["tool"] == "delete":
        path = inp["path"]
        return {"path": path, "kind": {"type": "delete"}, "diff": open(path).read()}, lambda: os.remove(path)
    if own["tool"] == "move":
        source, target = inp["paths"]
        return {"path": source, "kind": {"type": "update", "move_path": target}, "diff": ""}, lambda: os.rename(source, target)
    raise RuntimeError("no patch for %r" % own)


def file_change(*owns):
    """One apply_patch: Codex changes several files in one item, with one approval request."""
    use = new_id("call")
    entries = [patch_entry(own) for own in owns]
    changes = [e[0] for e in entries]
    item("item/started", type="fileChange", id=use, changes=changes, status="inProgress")
    if ask("item/fileChange/requestApproval", {"itemId": use}):
        for _, effect in entries:
            effect()
        # 0.172 reports no text for an applied change.
        item("item/completed", type="fileChange", id=use, changes=changes, status="completed")
    else:
        item("item/completed", type="fileChange", id=use, changes=changes, status="declined")


def read_or_search(own):
    """Codex reads and searches with commands it runs in its sandbox without asking, and says
    what they are (`commandActions`)."""
    use = new_id("call")
    inp = own["input"]
    if own["tool"] == "Read":
        line = "cat -- " + common.quote(inp["file_path"])
        actions = [{"type": "read", "command": line, "name": os.path.basename(inp["file_path"]), "path": inp["file_path"]}]
    else:
        line = "rg -- " + common.quote(inp["pattern"])
        actions = [{"type": "search", "command": line, "query": inp["pattern"], "path": None}]
    wrapped = "/bin/zsh -lc " + shlex.quote(line)
    fields = dict(type="commandExecution", id=use, command=wrapped, cwd=thread["cwd"], commandActions=actions)
    item("item/started", status="inProgress", **fields)
    item("item/completed", status="completed", aggregatedOutput=own.get("output", ""), exitCode=0, **fields)


def web_search(own):
    """Codex's own web search: no approval request, the query known only at the end."""
    use = new_id("ws")
    item("item/started", type="webSearch", id=use, query="", action=None)
    item("item/completed", type="webSearch", id=use, query=own["input"]["query"], action={"type": "search", "query": own["input"]["query"]})


def amark(call):
    use = new_id("call")
    fields = dict(type="mcpToolCall", id=use, server="amark", tool=call["tool"], arguments=call["input"])
    item("item/started", status="inProgress", **fields)
    # The row is on its way before the server hears of the call.
    time.sleep(0.15)
    text, is_error = thread["mcp"].call(call["tool"], call["input"])
    item("item/completed", status="failed" if is_error else "completed", result={"content": [{"type": "text", "text": text}]}, error=None, **fields)


def permissions():
    result, _ = exchange("item/permissions/requestApproval", {"itemId": new_id("call"), "cwd": thread["cwd"], "permissions": {"network": {"enabled": True}}})
    common.log({"answer": result})


def elicit(server):
    result, _ = exchange("mcpServer/elicitation/request", {"serverName": server, "mode": "form", "message": "Your name?", "requestedSchema": {"type": "object", "properties": {"name": {"type": "string"}}}})
    common.log({"answer": result})


def run_step(step):
    if "say" in step:
        say(step["say"])
    elif "think" in step:
        think(step["think"])
    elif "say_resumed" in step:
        say("resumed: " + ("yes" if thread["resumed"] else "no"))
    elif "mcp" in step:
        amark(step["mcp"])
    elif "own" in step and step["own"]["tool"] == "WebSearch":
        web_search(step["own"])
    elif "own" in step:
        own = step["own"]
        tool = own["tool"]
        if tool == "Bash":
            command(own)
        elif tool in ("Read", "Grep"):
            read_or_search(own)
        else:
            file_change(own)
    elif "change" in step:
        file_change(*step["change"])
    elif "delete" in step:
        file_change({"tool": "delete", "input": {"path": step["delete"]}})
    elif "move" in step:
        file_change({"tool": "move", "input": {"paths": step["move"]}})
    elif "permissions" in step:
        permissions()
    elif "elicit" in step:
        elicit(step["elicit"])
    elif "auth_expired" in step:
        raise SignedOut()
    elif "flood" in step:
        common.flood()
    elif "crash" in step:
        # The process dies mid-turn, silently, as a killed or crashed agent would.
        sys.stdout.flush()
        os._exit(step["crash"])
    elif "wait_interrupt" in step:
        while not during_turn(next_message()):
            pass
        raise Stopped()
    else:
        raise RuntimeError("unknown step %r" % step)


def turn(message):
    thread["turn"] = new_id("turn")
    common.log({"user": message["params"]["input"]})
    reply(message, {"turn": {"id": thread["turn"], "items": [], "status": "inProgress"}})
    notify("turn/started", {"threadId": thread["id"], "turn": {"id": thread["turn"], "items": [], "status": "inProgress"}})
    status = "completed"
    try:
        for step in common.next_turn(state):
            run_step(step)
            # A stop that came while the step ran ends the turn here.
            if poll():
                raise Stopped()
    except Stopped:
        status = "interrupted"
    except SignedOut:
        notify("turn/completed", {"threadId": thread["id"], "turn": {"id": thread["turn"], "items": [], "status": "failed", "durationMs": 5,
                                                                      "error": {"message": "unexpected status 401 Unauthorized", "codexErrorInfo": "unauthorized"}}})
        thread["turn"] = None
        return
    spent = {"inputTokens": 100, "cachedInputTokens": 40, "outputTokens": 20, "reasoningOutputTokens": 5, "totalTokens": 120}
    thread["total"] = thread.get("total", 0) + 120
    turn_notify("thread/tokenUsage/updated", tokenUsage={"last": spent, "total": dict(spent, totalTokens=thread["total"])})
    notify("turn/completed", {"threadId": thread["id"], "turn": {"id": thread["turn"], "items": [], "status": status, "error": None, "durationMs": 5}})
    thread["turn"] = None


def conversation(message, resume):
    p = message["params"]
    config = p["config"]
    servers = config["mcp_servers"]
    assert p["approvalPolicy"] == "untrusted" and p["approvalsReviewer"] == "user" and "sandbox" not in p, p
    assert p["developerInstructions"].startswith("You are the built-in assistant of AMark"), "the briefing"
    profile = config["default_permissions"]
    assert profile.startswith("amark-") and len(profile) > 30 and list(config["permissions"]) == [profile], config
    assert profile != state.get("profile"), "a new profile name for every conversation"
    state["profile"] = profile
    assert config["permissions"][profile]["extends"] == ":read-only", config
    assert "deny" in config["permissions"][profile]["filesystem"].values(), config
    assert servers["theirs"] == {"enabled": False} and config["web_search"] == "cached", config
    if resume and common.forgotten(p["threadId"], state):
        return fail(message, "no rollout found for thread id " + p["threadId"])
    if not resume:
        common.new_conversation(state)
    server = servers["amark"]
    assert server["required"] and server["tool_timeout_sec"] >= 12 * 60 * 60, server
    thread.update(id=state["session"], cwd=p["cwd"], resumed=resume, mcp=common.Mcp(server["url"], server["http_headers"]))
    assert "approve" not in thread["mcp"].tool_names(), "the server asks by itself"
    common.log({"thread": "resume" if resume else "start", "model": p.get("model")})
    reply(message, {
        "thread": {"id": thread["id"]},
        "model": p.get("model") or "codex-stub-1",
        "approvalPolicy": setting("approval_policy", "untrusted"),
        "approvalsReviewer": "user",
        "sandbox": {"type": "readOnly", "networkAccess": False},
        "activePermissionProfile": {"id": setting("profile", profile), "extends": ":read-only"},
    })


initialized = False
while True:
    message = next_message()
    assert "jsonrpc" not in message, message
    method = message.get("method")
    if method == "initialize":
        assert message["params"]["clientInfo"]["name"] == "amark", message
        reply(message, {"userAgent": "amark/%s (stub)" % VERSION, "codexHome": common.path("codex-home"), "platformFamily": "unix", "platformOs": "macos"})
    elif method == "initialized":
        initialized = True
    elif not initialized:
        fail(message, "Not initialized")
    elif method == "account/read":
        account = None if setting("logged_out", "") else {"type": "chatgpt", "email": "stub@example.invalid", "planType": "plus"}
        reply(message, {"account": account, "requiresOpenaiAuth": True})
    elif method == "model/list":
        reply(message, {"data": [{"model": "codex-stub-1", "displayName": "Codex Stub", "hidden": False, "isDefault": True}], "nextCursor": None})
    elif method == "config/read":
        servers = {"theirs": {"command": "/bin/false"}}
        if setting("own_amark", ""):
            servers["amark"] = {"command": "amark", "args": ["mcp"]}
        reply(message, {"config": {"model": None, "mcp_servers": servers}, "origins": {}})
    elif method in ("thread/start", "thread/resume"):
        conversation(message, method == "thread/resume")
    elif method == "turn/start":
        assert message["params"]["threadId"] == thread["id"], message
        turn(message)
    elif method == "turn/interrupt":
        fail(message, "no active turn to interrupt")
    elif method == "turn/steer":
        fail(message, "no active turn to steer")
    elif method is not None:
        fail(message, "unknown method " + method)
