#!/usr/bin/env -S python3 -I -B
"""A stand-in for Google's Gemini API on 127.0.0.1, for the opt-in test that runs the real Gemini
CLI (see gemini.rs). The "model" calls the tool named in a message written as
`TOOL:<name>:<json arguments>:END`, else it thinks and says hello. Prints its port."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

USAGE = {"promptTokenCount": 11, "candidatesTokenCount": 3, "totalTokenCount": 14}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        contents = request.get("contents") or [{}]
        parts = contents[-1].get("parts", [])
        said = " ".join(p.get("text", "") for p in parts)
        if "countTokens" in self.path:
            return self.reply({"totalTokens": 10})
        if any("functionResponse" in p for p in parts):
            out = [{"text": "after tool."}]
        elif "TOOL:" in said:
            name, arguments = said.split("TOOL:", 1)[1].split(":END")[0].split(":", 1)
            out = [{"functionCall": {"name": name, "args": json.loads(arguments)}}]
        else:
            out = [{"text": "**Plan** think a bit", "thought": True}, {"text": "Hello "}, {"text": "there."}]
        if "streamGenerateContent" not in self.path:
            return self.reply({"candidates": [{"content": {"role": "model", "parts": [{"text": "{}"}]}, "finishReason": "STOP"}], "usageMetadata": USAGE})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for i, part in enumerate(out):
            chunk = {"candidates": [{"content": {"role": "model", "parts": [part]}, "index": 0}]}
            if i == len(out) - 1:
                chunk["candidates"][0]["finishReason"] = "STOP"
                chunk["usageMetadata"] = USAGE
            self.wfile.write(("data: " + json.dumps(chunk) + "\r\n\r\n").encode())
            self.wfile.flush()


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_port, flush=True)
server.serve_forever()
