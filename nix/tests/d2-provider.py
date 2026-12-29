#!/usr/bin/env python3
"""Deterministic loopback model provider for the D2 joint VM test.

Runs inside the disposable NixOS test VM only. It serves the OpenAI-compatible
chat endpoint that the installed controller image points its loopback provider
at, blocks each scheduled turn on a gate until the driver confirms node
authentication, and resolves placeholders from actual tool results. It never
runs in product deployments and has no credentials beyond the dummy local env
value.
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
    raise SystemExit("usage: d2-provider.py PORT SCENARIO LOG GATE")

PORT = int(sys.argv[1])
SCENARIO_PATH, LOG_PATH, GATE_PATH = sys.argv[2], sys.argv[3], sys.argv[4]
# Concrete address of the host side of the private Podman bridge; never a
# wildcard listener.
BIND = "10.89.50.1"

with open(SCENARIO_PATH, encoding="utf-8") as handle:
    SCENARIO = json.load(handle)

STEPS = list(SCENARIO.get("steps", []))
CHILD_STEPS = list(SCENARIO.get("child_steps", []))
CHILD_TASK = SCENARIO.get("child_task")
MARKERS = list(SCENARIO.get("markers", []))
FORGET_MARKER = SCENARIO.get("forget_marker")

STATE_LOCK = threading.Lock()
LOG_LOCK = threading.Lock()

discovered = {"node": None, "ws": None, "child": None}
items = {}
result_hint = None
step_index = {"parent": 0, "child": 0}
request_index = 0


def record(entry):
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


def observe(messages):
    global result_hint
    tool_text = latest_tool_text(messages)
    if discovered["node"] is None:
        match = re.search(r"\|\s*(node:[A-Za-z0-9._-]+)\s*\|", tool_text)
        if match:
            discovered["node"] = match.group(1)
    if discovered["ws"] is None:
        match = re.search(r"target=(ws:[^\s]+)", tool_text)
        if match:
            discovered["ws"] = match.group(1)
    if discovered["child"] is None:
        match = re.search(r"started subagent\s+([A-Za-z0-9._-]+)", tool_text)
        if match:
            discovered["child"] = match.group(1)
    for line in tool_text.splitlines():
        cleaned = re.sub(r"^\s*\d+\s*[:|]\s?", "", line)
        for marker in MARKERS:
            if marker not in cleaned:
                continue
            id_match = re.search(r'"id"\s*:\s*"([^"]+)"', cleaned)
            rev_match = re.search(r'"revision"\s*:\s*"([^"]+)"', cleaned)
            if id_match and rev_match:
                items[marker] = (id_match.group(1), rev_match.group(1))
    hint = re.search(
        r'read \{ target: \\*"result\\*", path: \\*"([0-9a-f]{32})\\*", selector: (\[[^\]\n]*\]) \}',
        tool_text,
    )
    if hint:
        selector_text = hint.group(2).replace('\\"', '"')
        result_hint = (hint.group(1), json.loads(selector_text))


def resolve(value, messages):
    if isinstance(value, list):
        return [resolve(item, messages) for item in value]
    if isinstance(value, dict):
        return {key: resolve(item, messages) for key, item in value.items()}
    if not isinstance(value, str):
        return value
    if value == "$NODE_TARGET":
        if discovered["node"] is None:
            raise RuntimeError("no node target discovered from node_ls")
        return discovered["node"]
    if value == "$OPEN_TARGET":
        if discovered["ws"] is None:
            raise RuntimeError("no workspace target discovered from ws_open")
        return discovered["ws"]
    if value == "$CHILD_ID":
        if discovered["child"] is None:
            raise RuntimeError("no child subagent id discovered")
        return discovered["child"]
    if value == "$FORGET_ITEM_ID":
        if FORGET_MARKER not in items:
            raise RuntimeError("no recalled forget item")
        return items[FORGET_MARKER][0]
    if value == "$FORGET_ITEM_REVISION":
        if FORGET_MARKER not in items:
            raise RuntimeError("no recalled forget item")
        return items[FORGET_MARKER][1]
    if value == "$RESULT_PATH":
        if result_hint is None:
            raise RuntimeError("no stored-result read hint found")
        return result_hint[0]
    if value == "$RESULT_SELECTOR":
        if result_hint is None:
            raise RuntimeError("no stored-result read hint found")
        return list(result_hint[1])
    for key, replacement in (
        ("$NODE_TARGET", discovered["node"]),
        ("$OPEN_TARGET", discovered["ws"]),
        ("$CHILD_ID", discovered["child"]),
    ):
        if replacement is not None and key in value:
            value = value.replace(key, replacement)
    return value


def branch_of(messages):
    if CHILD_TASK:
        first_assistant = next(
            (
                index
                for index, message in enumerate(messages)
                if isinstance(message, dict) and message.get("role") == "assistant"
            ),
            len(messages),
        )
        for message in messages[:first_assistant]:
            if (
                isinstance(message, dict)
                and message.get("role") == "user"
                and CHILD_TASK in text_of(message.get("content"))
            ):
                return "child"
    return "parent"


def wait_for_file(path, timeout=180.0):
    deadline = time.time() + timeout
    while not os.path.exists(path):
        if time.time() > deadline:
            return False
        time.sleep(0.1)
    return True


def base_chunk(model):
    return {
        "id": "chatcmpl-d2",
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
            send_sse(self, text_chunks(model, "D2 harness"))
            return

        last_tool = latest_tool_text(messages)
        instructions = "\n".join(
            text_of(message.get("content"))
            for message in messages
            if message.get("role") in ("system", "developer")
        )
        if not wait_for_file(GATE_PATH):
            record({"kind": "error", "request": current_request, "error": "gate timeout"})
            self.send_response(500)
            self.send_header("content-length", "0")
            self.end_headers()
            return

        branch = branch_of(messages)
        notice_messages = [
            text_of(message.get("content"))
            for message in messages
            if isinstance(message, dict)
            and message.get("role") == "user"
            and "[subagent finished]" in text_of(message.get("content"))
        ]
        notices = len(notice_messages)
        notice_text = "\n".join(notice_messages)
        with STATE_LOCK:
            observe(messages)
            steps = CHILD_STEPS if branch == "child" else STEPS
            index = step_index[branch]
            if index < len(steps):
                step = steps[index]
            else:
                step = {"text": "SCRIPT_EXHAUSTED"}
            step_number = index
            step_index[branch] = index + 1

        record(
            {
                "kind": "request",
                "branch": branch,
                "request": step_number,
                "step": step,
                "last_tool": last_tool,
                "tool_names": [tool["function"]["name"] for tool in tools],
                "code_mode_guide": bool(re.search(r"\b(code[ _]mode|kernel)\b", instructions, re.I)),
                "code_mode_description": any(
                    re.search(r"\bcode[ _]mode\b", tool["function"].get("description", ""), re.I)
                    for tool in tools
                ),
                "shell_guide": "targetcall ls" in instructions,
                "notices": notices,
                "notice_text": notice_text,
                "last_role": messages[-1].get("role") if messages and isinstance(messages[-1], dict) else None,
            }
        )
        try:
            resolved = resolve(step, messages)
        except Exception as error:
            record({"kind": "error", "request": step_number, "error": str(error)})
            self.send_response(500)
            self.send_header("content-length", "0")
            self.end_headers()
            return

        if isinstance(resolved, dict) and resolved.get("signal"):
            with open(resolved["signal"], "w", encoding="utf-8") as handle:
                handle.write("signal\n")
        if isinstance(resolved, dict) and resolved.get("wait_for"):
            if not wait_for_file(resolved["wait_for"]):
                record({"kind": "error", "request": step_number, "error": "wait_for timeout"})
                self.send_response(500)
                self.send_header("content-length", "0")
                self.end_headers()
                return

        if isinstance(resolved, dict) and "tool" in resolved:
            tool = resolved["tool"]
            args = resolved.get("args", {})
            record({"kind": "emit_tool", "request": step_number, "tool": tool, "args": args})
            send_sse(self, tool_chunks(model, tool, args, f"call_{step_number}"))
            return

        text = resolved.get("text", "ok") if isinstance(resolved, dict) else "ok"
        record({"kind": "emit_text", "request": step_number, "text": text})
        send_sse(self, text_chunks(model, str(text)))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self):
        # The private bridge address is assigned when the controller container
        # attaches; allow the concrete bind before that address appears.
        self.socket.setsockopt(socket.IPPROTO_IP, socket.IP_FREEBIND, 1)
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


httpd = Server((BIND, PORT), Handler)
print(f"provider listening on {BIND}:{PORT}", flush=True)
httpd.serve_forever()
