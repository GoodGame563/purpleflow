"""Synthetic loopback MCP endpoint; it never contacts an external service."""

from __future__ import annotations

import json
import ssl
import threading
import time
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class LocalMcpServer:
    def __init__(self, mode: str = "pages", response_body: bytes | None = None,
                 tls_certificate: str | None = None, tls_key: str | None = None,
                 raw_http_head: bytes | None = None):
        self.mode = mode
        self.response_body = response_body
        self.raw_http_head = raw_http_head
        self.requests: list[dict] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _format: str, *_args) -> None:
                return

            def _respond(self, status: int, content_type: str, body: bytes, headers=None):
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                if body:
                    try:
                        self.wfile.write(body)
                    except OSError:
                        # Expected when the timeout probe closes the socket early.
                        pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                request = json.loads(raw.decode("utf-8"), parse_float=Decimal)
                owner.requests.append({"path": self.path, "headers": dict(self.headers), "request": request})
                if owner.mode == "denied":
                    self._respond(403, "text/plain", b"SENSITIVE_REVIEW_SENTINEL")
                    return
                if owner.mode == "redirect":
                    self._respond(307, "text/plain", b"", {"Location": "/elsewhere"})
                    return
                if owner.mode == "http-error":
                    self._respond(503, "text/plain", b"private server error")
                    return
                if owner.mode == "timeout":
                    time.sleep(0.25)
                response_id = request["id"] + 1 if owner.mode == "wrong-id" else request["id"]
                if owner.mode == "oversized":
                    body = b"{" + (b" " * 512) + b"}"
                    self._respond(200, "application/json", body)
                    return
                page = request.get("params", {}).get("cursor")
                if page is None:
                    result = {"resultType":"complete", "tools":[
                        {"name":"fixture.lookup-alpha", "description":"HIDDEN_DESCRIPTION",
                         "inputSchema":{"type":"object","properties":{"amount":{"type":"number","minimum":0.125}}}},
                    ], "nextCursor":"cursor-2", "numericExample":12.5}
                else:
                    result = {"resultType":"complete", "tools":[
                        {"name":"fixture.lookup-beta", "description":"SECOND_HIDDEN_DESCRIPTION",
                         "inputSchema":{"type":"object","properties":{},"additionalProperties":False}},
                    ]}
                if owner.mode == "missing-result-type":
                    result.pop("resultType", None)
                if owner.mode == "sse":
                    message = json.dumps({"jsonrpc":"2.0","id":response_id,"result":result}, separators=(",", ":"))
                    notification = json.dumps({"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}, separators=(",", ":"))
                    body = f": heartbeat\n\ndata: {notification}\n\ndata: {message}\n\n".encode("utf-8")
                    self._respond(200, "text/event-stream", body)
                    return
                if owner.mode == "sse-no-final":
                    notification = json.dumps({"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}, separators=(",", ":"))
                    self._respond(200, "text/event-stream", f"data: {notification}\n\n".encode("utf-8"))
                    return
                response = {"jsonrpc":"2.0","id":response_id,"result":result}
                if owner.mode == "duplicate-json-key":
                    body = b'{"jsonrpc":"2.0","id":1,"id":1,"result":{"resultType":"complete","tools":[]}}'
                else:
                    body = json.dumps(response, separators=(",", ":")).encode("utf-8")
                if owner.mode == "raw-json":
                    body = owner.response_body if owner.response_body is not None else b""
                if owner.mode == "raw-http":
                    body = owner.response_body if owner.response_body is not None else body
                    head = owner.raw_http_head or (
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                        + str(len(body)).encode("ascii"))
                    self.connection.sendall(head + b"\r\n\r\n" + body)
                    return
                if owner.mode == "slow-headers":
                    raw = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                           + str(len(body)).encode("ascii") + b"\r\nConnection: close\r\n\r\n" + body)
                    for byte in raw:
                        try:
                            self.connection.sendall(bytes((byte,)))
                        except OSError:
                            return
                        time.sleep(0.005)
                    return
                if owner.mode in ("slow-body", "open-sse", "sse-cr-only", "sse-single-cr", "sse-two-final", "truncated", "chunked", "slow-chunked", "chunked-truncated", "chunked-zero-cr", "chunked-zero-line", "chunked-trailer-open"):
                    content_type = "text/event-stream" if owner.mode in ("open-sse", "sse-cr-only", "sse-single-cr", "sse-two-final") else "application/json"
                    if owner.mode == "open-sse":
                        message = body.decode("utf-8")
                        body = f"data: {message}\r\n\r\n".encode("utf-8")
                    elif owner.mode == "sse-cr-only":
                        message = body.decode("utf-8")
                        body = f"data: {message}\r\r".encode("utf-8")
                    elif owner.mode == "sse-single-cr":
                        message = body.decode("utf-8")
                        body = f"data: {message}\r".encode("utf-8")
                    elif owner.mode == "sse-two-final":
                        message = body.decode("utf-8")
                        body = (f"data: {message}\n\n" * 2).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", content_type)
                    if owner.mode in ("slow-body",):
                        self.send_header("Content-Length", str(len(body)))
                    elif owner.mode == "truncated":
                        self.send_header("Content-Length", str(len(body) + 20))
                        self.send_header("Connection", "close")
                    elif owner.mode in ("chunked", "slow-chunked", "chunked-truncated", "chunked-zero-cr", "chunked-zero-line", "chunked-trailer-open"):
                        self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    try:
                        if owner.mode == "open-sse":
                            for offset in range(0, len(body), 3):
                                self.wfile.write(body[offset:offset + 3])
                                self.wfile.flush()
                        elif owner.mode in ("chunked", "slow-chunked", "chunked-truncated", "chunked-zero-cr", "chunked-zero-line", "chunked-trailer-open"):
                            for offset in range(0, len(body), 8):
                                chunk = body[offset:offset + 8]
                                self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii") + chunk + b"\r\n")
                                self.wfile.flush()
                                if owner.mode == "slow-chunked":
                                    time.sleep(0.025)
                            if owner.mode == "chunked-zero-cr":
                                self.wfile.write(b"0\r")
                                self.close_connection = True
                            elif owner.mode == "chunked-zero-line":
                                self.wfile.write(b"0\r\n")
                                self.close_connection = True
                            elif owner.mode == "chunked-trailer-open":
                                self.wfile.write(b"0\r\nX-Test: done\r\n")
                                self.close_connection = True
                            elif owner.mode != "chunked-truncated":
                                self.wfile.write(b"0\r\n\r\n")
                            else:
                                self.close_connection = True
                        elif owner.mode == "slow-body":
                            for offset in range(0, len(body), 8):
                                self.wfile.write(body[offset:offset + 8])
                                self.wfile.flush()
                                time.sleep(0.025)
                        else:
                            self.wfile.write(body)
                            self.wfile.flush()
                            if owner.mode == "open-sse":
                                time.sleep(0.3)
                            if owner.mode == "truncated":
                                self.close_connection = True
                        if owner.mode in ("open-sse", "sse-cr-only"):
                            time.sleep(0.3)
                    except OSError:
                        pass
                    return
                self._respond(200, "application/json", body)

        class QuietServer(ThreadingHTTPServer):
            def handle_error(self, _request, _client_address) -> None:
                # Socket closure is expected in deadline/size boundary probes.
                return

        self._httpd = QuietServer(("127.0.0.1", 0), Handler)
        self._httpd.daemon_threads = True
        if tls_certificate is not None and tls_key is not None:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(tls_certificate, tls_key)
            self._httpd.socket = context.wrap_socket(self._httpd.socket, server_side=True)
        self._thread = threading.Thread(target=self._httpd.serve_forever,
                                        kwargs={"poll_interval": 0.01}, daemon=True)
        self._thread.start()

    @property
    def endpoint(self) -> str:
        host, port = self._httpd.server_address
        return f"http://{host}:{port}/mcp"

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)

    def __enter__(self) -> "LocalMcpServer":
        return self

    def __exit__(self, *_args) -> None:
        self.close()
