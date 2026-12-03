#!/usr/bin/env -S python3 -I -B
"""Scripted stand-in for the `claude` CLI, for recording the README media: no model, no account.

record.py copies this file, next to `stub_common.py` of the parity suite
(src-tauri/src/agent/parity/), into the run's work folder as `claude`, with the scene's
`agent.json` as `script.json`. It speaks the stream-json AMark reads, asks through AMark's
`approve` tool where Claude Code would, and calls AMark's tools over MCP.

Steps of a turn:
  {"say": text}                      a piece of the reply
  {"pause": seconds}
  {"wait": name}                     until record.py writes flags/<name>
  {"mcp": {"tool", "input"}, "save": {name: regex}}
                                     a tool call; each regex's first group is kept from the
                                     result and replaces "$name" in later inputs
"""

import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import stub_common as common  # noqa: E402

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("2.1.333 (Claude Code stub)")
    sys.exit(0)
if args[:2] == ["auth", "status"]:
    print('{"loggedIn":true,"email":"stand-in@acme.invalid"}')
    sys.exit(0)


def option(name):
    return args[args.index(name) + 1] if name in args else None


with open(option("--mcp-config")) as f:
    server = json.load(f)["mcpServers"]["amark"]
mcp = common.Mcp(server["url"], server["headers"])
allowed = option("--allowedTools").split(",")
state = common.load_state("stand-in-conversation")
incoming = common.Incoming()
counter = [0]
saved = {}


def new_id(prefix):
    counter[0] += 1
    return "%s_%d_%d" % (prefix, os.getpid(), counter[0])


def stream(text):
    message = new_id("msg")

    def event(e):
        common.emit({"type": "stream_event", "event": e, "api_message_id": message})

    event({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    words = text.split(" ")
    for i, word in enumerate(words):
        event({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": word + (" " if i + 1 < len(words) else "")}})
        time.sleep(0.04)
    common.emit({"type": "assistant", "message": {"id": message, "content": [{"type": "text", "text": text}]}})
    event({"type": "content_block_stop", "index": 0})


def fill(value):
    if isinstance(value, str):
        for name, found in saved.items():
            value = value.replace("$" + name, found)
        return value
    if isinstance(value, dict):
        return {k: fill(v) for k, v in value.items()}
    if isinstance(value, list):
        return [fill(v) for v in value]
    return value


def tool(call, save):
    name = "mcp__amark__" + call["tool"]
    inp = fill(call["input"])
    use = new_id("toolu")
    common.emit({"type": "assistant", "message": {"id": new_id("msg"), "content": [{"type": "tool_use", "id": use, "name": name, "input": inp}]}})
    ok, message = True, ""
    if name not in allowed:
        text, _ = mcp.call("approve", {"tool_name": name, "input": inp, "tool_use_id": use})
        decision = json.loads(text)
        ok, message = decision.get("behavior") == "allow", decision.get("message", "")
    if ok:
        text, is_error = mcp.call(call["tool"], inp)
    else:
        text, is_error = message, True
    common.log({"tool": call["tool"], "error": is_error, "result": text[:2000]})
    common.emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": use, "content": text, "is_error": is_error}]}})
    for key, pattern in save.items():
        found = re.search(pattern, text)
        if found:
            saved[key] = found.group(1)
        else:
            common.log({"not found": key, "pattern": pattern})


def wait(name):
    flag = os.path.join(HERE, "flags", name)
    end = time.time() + 120
    while not os.path.exists(flag) and time.time() < end:
        time.sleep(0.05)


def turn():
    common.emit({"type": "system", "subtype": "init", "session_id": state["session"], "model": "claude-stand-in", "tools": []})
    for step in common.next_turn(state):
        if "say" in step:
            stream(step["say"])
        elif "pause" in step:
            time.sleep(step["pause"])
        elif "wait" in step:
            wait(step["wait"])
        elif "mcp" in step:
            tool(step["mcp"], step.get("save", {}))
    common.emit({"type": "result", "subtype": "success", "is_error": False, "result": "", "session_id": state["session"], "total_cost_usd": 0,
                 "duration_ms": 5, "num_turns": 1, "usage": {"input_tokens": 100, "output_tokens": 20}})


while True:
    line = incoming.next()
    if line is None:
        break
    if line.get("type") == "user":
        common.log({"user": line["message"]["content"]})
        turn()
    elif line.get("type") == "control_request":
        common.emit({"type": "control_response", "response": {"subtype": "success", "request_id": line["request_id"]}})
