#!/usr/bin/env python3
"""Deterministic local model provider for the executor VM acceptance tests.

Runs inside the disposable NixOS test VM only. It serves the OpenAI-compatible
chat endpoint used by the packaged controller, records request, notice and tool
evidence with timestamps, and blocks each scheduled step on driver barriers.
It never runs in product deployments and has no credentials beyond the dummy
local env value.
"""

import json
import os
import re
import socket
import socketserver
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if len(sys.argv) != 5:
    raise SystemExit("usage: executor-provider.py PORT SCENARIO LOG GATE")

PORT = int(sys.argv[1])
SCENARIO_PATH, LOG_PATH, GATE_PATH = sys.argv[2], sys.argv[3], sys.argv[4]
# Concrete address of the host side of the private bridge; never a wildcard.
BIND = "10.89.50.1"

with open(SCENARIO_PATH, encoding="utf-8") as handle:
    SCENARIO = json.load(handle)

STEPS = list(SCENARIO.get("steps", []))
STATE_LOCK = threading.Lock()
LOG_LOCK = threading.Lock()
step_index = 0
request_index = 0


def record(entry):
    entry.setdefault("time", time.time())
    with LOG_LOCK:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
            handle.flush()


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text", "")))
        return "".join(parts)
    return ""


def latest_tool_text(messages):
    for message in reversed(messages):
        if isinstance(message, dict) and message.get("role") == "tool":
            return text_of(message.get("content"))
    return ""


def user_tail(messages):
    texts = [
        text_of(message.get("content"))[:4000]
        for message in messages
        if isinstance(message, dict) and message.get("role") == "user"
    ]
    return texts[-8:]


def tool_names_of(tools):
    names = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        function = tool.get("function")
        if isinstance(function, dict) and isinstance(function.get("name"), str):
            names.append(function["name"])
    return names


def wait_for_file(path, timeout=180.0):
    deadline = time.time() + timeout
    while not os.path.exists(path):
        if time.time() > deadline:
            return False
        time.sleep(0.1)
    return True


def base_chunk(model):
    return {
        "id": "chatcmpl-executor",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": model,
    }


def tool_chunks(model, tool, args, call_id):
    return [
        {
            **base_chunk(model),
            "choices": [
                {
                    "index": 0,
                    "delta": {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": call_id,
                                "type": "function",
                                "function": {"name": tool, "arguments": json.dumps(args)},
                            }
                        ],
                    },
                    "finish_reason": None,
                }
            ],
        },
        {
            **base_chunk(model),
            "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
        },
    ]


def text_chunks(model, text):
    return [
        {
            **base_chunk(model),
            "choices": [
                {"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": None}
            ],
        },
        {
            **base_chunk(model),
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        },
    ]


def send_sse(handler, chunks):
    try:
        handler.send_response(200)
        handler.send_header("content-type", "text/event-stream")
        handler.send_header("cache-control", "no-cache")
        handler.send_header("transfer-encoding", "chunked")
        handler.end_headers()

        def write_chunk(data):
            handler.wfile.write(f"{len(data):x}\r\n".encode("ascii") + data + b"\r\n")
            handler.wfile.flush()

        for chunk in chunks:
            write_chunk(("data: " + json.dumps(chunk) + "\n\n").encode("utf-8"))
        write_chunk(b"data: [DONE]\n\n")
        handler.wfile.write(b"0\r\n\r\n")
        handler.wfile.flush()
    except (BrokenPipeError, ConnectionResetError):
        pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        if self.path == "/v1/models":
            body = json.dumps(
                {"object": "list", "data": [{"id": "grimoire-smoke", "object": "model"}]}
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.send_header("content-length", "0")
        self.end_headers()

    def do_POST(self):
        global step_index, request_index
        if not self.path.startswith("/v1/chat/completions"):
            self.send_response(404)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        length = int(self.headers.get("content-length", "0"))
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self.send_response(400)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        if not isinstance(body, dict):
            self.send_response(400)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        model = body.get("model") if isinstance(body.get("model"), str) else "grimoire-smoke"
        raw_messages = body.get("messages")
        messages = raw_messages if isinstance(raw_messages, list) else []
        tools = body.get("tools") if isinstance(body.get("tools"), list) else []
        serialized = json.dumps(messages)

        with STATE_LOCK:
            request_index += 1
            current_request = request_index

        if re.search(r"Create a concise title", serialized, re.I) or len(tools) == 0:
            record({"kind": "title", "request": current_request, "model": model})
            send_sse(self, text_chunks(model, "Executor harness"))
            return

        if not wait_for_file(GATE_PATH):
            record({"kind": "error", "request": current_request, "error": "gate timeout"})
            self.send_response(500)
            self.send_header("content-length", "0")
            self.end_headers()
            return

        with STATE_LOCK:
            index = step_index
            step = STEPS[index] if index < len(STEPS) else {"text": "SCRIPT_EXHAUSTED"}
            step_index = index + 1

        record(
            {
                "kind": "request",
                "request": index,
                "request_index": current_request,
                "step": step,
                "last_tool": latest_tool_text(messages),
                "tool_names": tool_names_of(tools),
                "last_role": messages[-1].get("role")
                if messages and isinstance(messages[-1], dict)
                else None,
                "user_tail": user_tail(messages),
                "message_count": len(messages),
            }
        )

        if isinstance(step, dict) and step.get("signal"):
            with open(step["signal"], "w", encoding="utf-8") as handle:
                handle.write("signal\n")
        if isinstance(step, dict) and step.get("wait_for"):
            if not wait_for_file(step["wait_for"]):
                record({"kind": "error", "request": index, "error": "wait_for timeout"})
                self.send_response(500)
                self.send_header("content-length", "0")
                self.end_headers()
                return

        if isinstance(step, dict) and "tool" in step:
            tool = step["tool"]
            args = step.get("args", {})
            record({"kind": "emit_tool", "request": index, "tool": tool, "args": args})
            send_sse(self, tool_chunks(model, tool, args, f"call_{index}"))
            return

        text = step.get("text", "ok") if isinstance(step, dict) else "ok"
        record({"kind": "emit_text", "request": index, "text": text})
        send_sse(self, text_chunks(model, str(text)))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self):
        # Bind the concrete loopback address before the service attaches it.
        self.socket.setsockopt(socket.IPPROTO_IP, socket.IP_FREEBIND, 1)
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


httpd = Server((BIND, PORT), Handler)
print(f"provider listening on {BIND}:{PORT}", flush=True)
httpd.serve_forever()
