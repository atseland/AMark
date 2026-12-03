"""Shared by the agent stubs of the parity suite (see parity/mod.rs): the script, the turn
counter that survives restarts, a minimal MCP client for AMark's server, and a reader thread."""

import json
import os
import queue
import sys
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.realpath(__file__))


def path(name):
    return os.path.join(HERE, name)


def load_state(first_session_id):
    try:
        with open(path("state.json")) as f:
            return json.load(f)
    except FileNotFoundError:
        return {"turn": 0, "session": first_session_id}


def save_state(state):
    with open(path("state.json"), "w") as f:
        json.dump(state, f)


def next_turn(state):
    """The steps of the next message, and counts it."""
    with open(path("script.json")) as f:
        turns = json.load(f)["turns"]
    n = state["turn"]
    state["turn"] = n + 1
    save_state(state)
    return turns[n] if n < len(turns) else [{"say": "(the script has no more turns)"}]


def forgotten(conversation, state):
    """The agent no longer has `conversation`: not its own, or the test wrote `forget` next to
    the stub (as when the agent's own history was deleted)."""
    return conversation != state["session"] or os.path.exists(path("forget"))


def new_conversation(state):
    """A conversation started after the old one was forgotten has a new id."""
    if os.path.exists(path("forget")):
        os.remove(path("forget"))
        state["session"] += "-new"
        save_state(state)


def log(entry):
    with open(path("log.jsonl"), "a") as f:
        f.write(json.dumps(entry) + "\n")


class Incoming:
    """The lines of stdin, read as they come, so that a stop request is seen while a turn runs."""

    def __init__(self):
        self.lines = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in sys.stdin:
            try:
                self.lines.put(json.loads(line))
            except ValueError:
                pass
        self.lines.put(None)

    def next(self):
        return self.lines.get()

    def poll(self):
        try:
            return self.lines.get_nowait()
        except queue.Empty:
            return False


_out = threading.Lock()


def flood():
    """A broken agent: more than AMark's limit of one message (64 MiB) without a line end, then
    the pipe is kept open."""
    with _out:
        try:
            sys.stdout.write("x" * (65 << 20))
            sys.stdout.flush()
        except OSError:
            pass
    time.sleep(3600)


def emit(obj):
    with _out:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


class Mcp:
    """Streamable HTTP, as much of it as a tool call needs."""

    def __init__(self, url, headers):
        self.url = url
        self.headers = dict(headers)
        self.session = None
        self.next_id = 1
        # Never through a proxy: the server is on this machine.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _post(self, body):
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        h.update(self.headers)
        if self.session:
            h["Mcp-Session-Id"] = self.session
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(), headers=h, method="POST")
        with self.opener.open(req, timeout=60) as r:
            self.session = r.headers.get("Mcp-Session-Id") or self.session
            text = r.read().decode()
        for line in text.splitlines():
            if line.startswith("data:") and line[5:].strip().startswith("{"):
                return json.loads(line[5:])
        return json.loads(text) if text.strip() else None

    def _request(self, method, params):
        if self.session is None and method != "initialize":
            self._request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "parity-stub", "version": "1"}})
            self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.next_id += 1
        reply = self._post({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params})
        if not reply or "result" not in reply:
            raise RuntimeError("MCP %s failed: %r" % (method, reply))
        return reply["result"]

    def call(self, tool, arguments):
        """(text, is_error) of a tool call."""
        r = self._request("tools/call", {"name": tool, "arguments": arguments})
        text = "\n".join(c.get("text", "[%s]" % c.get("type")) for c in r.get("content", []))
        return text, bool(r.get("isError"))

    def abandon(self, tool, arguments, after, tell):
        """Calls a tool and gives up on it after `after` seconds, as a client whose own timeout
        ran out: the HTTP request is dropped and, with `tell`, the server is told so."""
        if self.session is None:
            self.tool_names()
        self.next_id += 1
        request = self.next_id
        body = {"jsonrpc": "2.0", "id": request, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Mcp-Session-Id": self.session}
        h.update(self.headers)
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(), headers=h, method="POST")
        try:
            with self.opener.open(req, timeout=after) as r:
                return r.read().decode()
        except OSError:
            pass
        if tell:
            self._post({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": request, "reason": "McpError: MCP error -32001: Request timed out"}})
        return None

    def tool_names(self):
        return [t["name"] for t in self._request("tools/list", {})["tools"]]


def apply_effect(step):
    """What the agent's own tool does once it was allowed."""
    effect = step.get("effect")
    if effect == "write":
        with open(step["input"]["file_path"], "w") as f:
            f.write(step["input"]["content"])
    elif effect == "edit":
        p = step["input"]["file_path"]
        with open(p) as f:
            text = f.read()
        with open(p, "w") as f:
            f.write(text.replace(step["input"]["old_string"], step["input"]["new_string"], 1))
    return step.get("output", "ok")


def quote(word):
    """One word as a shell reads it back, as AMark and Codex quote it."""
    if word and all(c.isascii() and (c.isalnum() or c in "/._-") for c in word):
        return word
    return "'" + word.replace("'", "'\\''") + "'"


def delete_command(path):
    return "rm -- " + quote(path)


def move_command(source, target):
    return "mv -- %s %s" % (quote(source), quote(target))


def whole_text(own):
    """The file an `Edit` step leaves (Gemini's diff and write carry whole files)."""
    with open(own["input"]["file_path"]) as f:
        old = f.read()
    return old, old.replace(own["input"]["old_string"], own["input"]["new_string"], 1)
