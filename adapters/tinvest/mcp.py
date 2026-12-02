"""Read-only MCP discovery over the 2026-07-28 Streamable HTTP transport.

This module intentionally exposes only tools/list. It does not implement a
generic tools/call proxy or retry POST requests.
"""

from __future__ import annotations

import hashlib
import json
import errno
import os
import selectors
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import uuid
from decimal import Decimal, DecimalException
from ipaddress import ip_address
from typing import Any, Callable
from urllib.parse import urlsplit


PROTOCOL_VERSION = "2026-07-28"
_PROTOCOL_META = "io.modelcontextprotocol/protocolVersion"


class McpError(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class _CanonicalLimitError(ValueError):
    pass


_MAX_JSON_DEPTH = 64
_MAX_NUMBER_CHARS = 4096


def _decimal_text(value: Decimal) -> str:
    if not value.is_finite():
        raise ValueError("non-finite JSON decimal")
    if value.is_zero():
        return "0"
    sign, digits, exponent = value.as_tuple()
    if not isinstance(exponent, int):
        raise ValueError("invalid JSON decimal")
    significant = list(digits)
    while significant and significant[-1] == 0:
        significant.pop()
        exponent += 1
    digit_text = "".join(str(digit) for digit in significant)
    count = len(digit_text)
    point = count + exponent
    if exponent >= 0:
        length = count + exponent
    elif point > 0:
        length = count + 1
    else:
        length = 2 - point + count
    length += int(bool(sign))
    if length > _MAX_NUMBER_CHARS:
        raise ValueError("JSON decimal is too large")
    if exponent >= 0:
        text = digit_text + ("0" * exponent)
    elif point > 0:
        text = digit_text[:point] + "." + digit_text[point:]
    else:
        text = "0." + ("0" * (-point)) + digit_text
    return ("-" if sign else "") + text


def _canonical_json(value: Any, *, max_bytes: int | None = None) -> str:
    """Canonical JSON that preserves Decimal as a JSON number and rejects float."""
    def validate(node: Any, depth: int) -> None:
        if depth > _MAX_JSON_DEPTH:
            raise ValueError("JSON nesting is too deep")
        if isinstance(node, Decimal):
            _decimal_text(node)
        elif isinstance(node, (list, tuple)):
            for item in node:
                validate(item, depth + 1)
        elif isinstance(node, dict):
            for key, item in node.items():
                if not isinstance(key, str):
                    raise ValueError("JSON object keys must be strings")
                validate(item, depth + 1)
        elif isinstance(node, str) and max_bytes is not None and len(node) > max_bytes:
            raise _CanonicalLimitError("canonical JSON is too large")

    validate(value, 0)
    emitted = 0

    def bounded(text: str) -> str:
        nonlocal emitted
        encoded_length = len(text.encode("utf-8"))
        emitted += encoded_length
        if max_bytes is not None and emitted > max_bytes:
            raise _CanonicalLimitError("canonical JSON is too large")
        return text

    def encode_string(value: str) -> str:
        parts = [bounded('"')]
        run: list[str] = []

        def flush() -> None:
            if run:
                parts.append(bounded("".join(run)))
                run.clear()

        escapes = {
            '"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f",
            "\n": "\\n", "\r": "\\r", "\t": "\\t",
        }
        for char in value:
            escaped = escapes.get(char)
            codepoint = ord(char)
            if escaped is not None:
                flush()
                parts.append(bounded(escaped))
            elif codepoint < 0x20 or 0xD800 <= codepoint <= 0xDFFF:
                flush()
                parts.append(bounded(f"\\u{codepoint:04x}"))
            else:
                run.append(char)
                if len(run) >= 512:
                    flush()
        flush()
        parts.append(bounded('"'))
        return "".join(parts)

    def encode(node: Any, depth: int = 0) -> str:
        if depth > _MAX_JSON_DEPTH:
            raise ValueError("JSON nesting is too deep")
        if node is None:
            return bounded("null")
        if node is True:
            return bounded("true")
        if node is False:
            return bounded("false")
        if isinstance(node, Decimal):
            return bounded(_decimal_text(node))
        if isinstance(node, int):
            if node.bit_length() > 13_607:
                raise ValueError("JSON integer is too large")
            text = str(node)
            if len(text) > _MAX_NUMBER_CHARS:
                raise ValueError("JSON integer is too large")
            return bounded(text)
        if isinstance(node, float):
            raise ValueError("binary JSON floats are not accepted")
        if isinstance(node, str):
            return encode_string(node)
        if isinstance(node, (list, tuple)):
            parts = [bounded("[")]
            for index, item in enumerate(node):
                if index:
                    parts.append(bounded(","))
                parts.append(encode(item, depth + 1))
            parts.append(bounded("]"))
            return "".join(parts)
        if isinstance(node, dict):
            if any(not isinstance(key, str) for key in node):
                raise ValueError("JSON object keys must be strings")
            parts = [bounded("{")]
            for index, key in enumerate(sorted(node)):
                if index:
                    parts.append(bounded(","))
                parts.extend((encode(key, depth + 1), bounded(":"), encode(node[key], depth + 1)))
            parts.append(bounded("}"))
            return "".join(parts)
        raise ValueError("value is not JSON-compatible")

    return encode(value)


def _preflight_json(payload: bytes) -> None:
    depth = 0
    in_string = False
    escaped = False
    index = 0
    size = len(payload)
    while index < size:
        byte = payload[index]
        if in_string:
            if escaped:
                escaped = False
            elif byte == 0x5C:
                escaped = True
            elif byte == 0x22:
                in_string = False
            index += 1
            continue
        if byte == 0x22:
            in_string = True
            index += 1
        elif byte in (0x5B, 0x7B):
            depth += 1
            if depth > _MAX_JSON_DEPTH:
                raise McpError("invalid-json")
            index += 1
        elif byte in (0x5D, 0x7D):
            depth -= 1
            if depth < 0:
                raise McpError("invalid-json")
            index += 1
        elif byte == 0x2D or 0x30 <= byte <= 0x39:
            start = index
            index += 1
            while index < size and payload[index] in b"0123456789+-.eE":
                index += 1
            if index - start > _MAX_NUMBER_CHARS:
                raise McpError("invalid-json")
        else:
            index += 1


def _decode_json(payload: bytes) -> Any:
    def unique_pairs(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate JSON object key")
            value[key] = item
        return value

    def parse_decimal(raw: str) -> Decimal:
        if len(raw) > _MAX_NUMBER_CHARS:
            raise ValueError("JSON number token is too long")
        value = Decimal(raw)
        _decimal_text(value)
        return value

    try:
        _preflight_json(payload)
        return json.loads(
            payload.decode("utf-8", errors="strict"),
            parse_float=parse_decimal,
            parse_int=int,
            parse_constant=lambda _value: (_ for _ in ()).throw(ValueError("non-finite JSON number")),
            object_pairs_hook=unique_pairs,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError,
            OverflowError, DecimalException) as exc:
        raise McpError("invalid-json") from exc


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


_MAX_HTTP_HEADER_BYTES = 64 * 1024
_MAX_HTTP_LINE_BYTES = 8 * 1024
_HEADER_TOKEN = frozenset("!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
_RESOLVER_CODE = (
    "import json,socket,sys;host=sys.argv[1];attempt=sys.argv[2];rows=socket.getaddrinfo(host,None,0,socket.SOCK_STREAM,socket.IPPROTO_TCP);"
    "found=[];seen=set();"
    "[(found.append([4 if family==socket.AF_INET else 6,address[0]]),seen.add((family,address[0]))) "
    "for family,kind,proto,canon,address in rows "
    "if family in (socket.AF_INET,socket.AF_INET6) and (family,address[0]) not in seen and len(found)<12];"
    "found.sort(key=lambda row:row[0]);"
    "payload=json.dumps({'attempt':attempt,'host':host,'addresses':found},separators=(',',':')).encode('ascii');"
    "sys.stdout.buffer.write(payload if len(payload)<=1024 else b'{}');sys.stdout.buffer.flush()"
)


def _resolve_host(host: str, deadline: float, owner: Any) -> list[tuple[int, str]]:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise McpError("deadline-exceeded")
    try:
        ascii_host = host.encode("idna").decode("ascii")
    except UnicodeError as exc:
        raise McpError("host-resolution-failed") from exc
    attempt = uuid.uuid4().hex
    executable = os.path.abspath(sys.executable or "")
    if not os.path.isabs(executable) or not os.path.isfile(executable):
        raise McpError("host-resolution-failed")
    environment = {}
    system_root = os.environ.get("SystemRoot")
    if system_root:
        environment["SystemRoot"] = system_root
    command = [executable, "-I", "-S", "-B", "-c", _RESOLVER_CODE, ascii_host, attempt]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env=environment, close_fds=True,
            shell=False, creationflags=flags,
        )
    except OSError as exc:
        raise McpError("host-resolution-failed") from exc
    output = b""
    expired = False
    cleanup_failed = False
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                expired = True
                break
            try:
                process.wait(timeout=min(0.02, remaining))
                break
            except subprocess.TimeoutExpired:
                continue
    finally:
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass
            try:
                process.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                cleanup_failed = True
        if cleanup_failed:
            owner._resolver_cleanup_pending = process
        elif process.poll() is not None and process.stdout is not None:
            output = process.stdout.read(1025)
            process.stdout.close()
        elif not cleanup_failed and process.stdout is not None:
            process.stdout.close()
    if cleanup_failed:
        raise McpError("resolver-cleanup-failed")
    if expired or time.monotonic() >= deadline:
        raise McpError("deadline-exceeded")
    if process.returncode != 0 or len(output) > 1024:
        raise McpError("host-resolution-failed")
    try:
        value = _decode_json(output)
        if (not isinstance(value, dict) or set(value) != {"attempt", "host", "addresses"}
                or value.get("attempt") != attempt or value.get("host") != ascii_host):
            raise ValueError("resolver identity mismatch")
        rows = value.get("addresses")
        if not isinstance(rows, list) or not rows or len(rows) > 12:
            raise ValueError("resolver result count")
        addresses: list[tuple[int, str]] = []
        for row in rows:
            if not isinstance(row, list) or len(row) != 2 or type(row[0]) is not int:
                raise ValueError("resolver result shape")
            family = socket.AF_INET if row[0] == 4 else socket.AF_INET6 if row[0] == 6 else 0
            if not isinstance(row[1], str) or "%" in row[1]:
                raise ValueError("resolver address value")
            ip = ip_address(row[1])
            if not family or ip.version != (4 if family == socket.AF_INET else 6):
                raise ValueError("resolver address family")
            addresses.append((family, str(ip)))
        return addresses
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, TypeError, McpError) as exc:
        raise McpError("host-resolution-failed") from exc


def _wait_socket(selector: selectors.BaseSelector, sock: socket.socket,
                 events: int, deadline: float) -> None:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise McpError("deadline-exceeded")
    try:
        key = selector.get_key(sock)
    except KeyError:
        selector.register(sock, events)
    else:
        if key.events != events:
            selector.modify(sock, events)
    ready = selector.select(remaining)
    if not ready or time.monotonic() >= deadline:
        raise McpError("deadline-exceeded")


def _connect_ex(sock: socket.socket, address: tuple[Any, ...]) -> int:
    return sock.connect_ex(address)


def _send_all(sock: socket.socket, selector: selectors.BaseSelector,
              payload: bytes, deadline: float) -> None:
    offset = 0
    while offset < len(payload):
        if time.monotonic() >= deadline:
            raise McpError("deadline-exceeded")
        try:
            sent = sock.send(payload[offset:])
        except ssl.SSLWantReadError:
            _wait_socket(selector, sock, selectors.EVENT_READ, deadline)
            continue
        except (ssl.SSLWantWriteError, BlockingIOError):
            _wait_socket(selector, sock, selectors.EVENT_WRITE, deadline)
            continue
        if sent <= 0:
            raise McpError("transport-error")
        offset += sent


def _recv_some(sock: socket.socket, selector: selectors.BaseSelector,
               deadline: float, limit: int = 8192) -> bytes:
    while True:
        if time.monotonic() >= deadline:
            raise McpError("deadline-exceeded")
        try:
            return sock.recv(limit)
        except ssl.SSLWantReadError:
            _wait_socket(selector, sock, selectors.EVENT_READ, deadline)
        except ssl.SSLWantWriteError:
            _wait_socket(selector, sock, selectors.EVENT_WRITE, deadline)
        except BlockingIOError:
            _wait_socket(selector, sock, selectors.EVENT_READ, deadline)


class _SocketReader:
    def __init__(self, sock: socket.socket, selector: selectors.BaseSelector,
                 deadline: float):
        self.sock = sock
        self.selector = selector
        self.deadline = deadline
        self.buffer = bytearray()

    def read_some(self, limit: int = 8192) -> bytes:
        if self.buffer:
            return self.read_buffered(limit)
        return _recv_some(self.sock, self.selector, self.deadline, limit)

    def read_buffered(self, limit: int = 8192) -> bytes:
        if time.monotonic() >= self.deadline:
            raise McpError("deadline-exceeded")
        count = min(limit, len(self.buffer))
        value = bytes(self.buffer[:count])
        del self.buffer[:count]
        return value

    def read_buffered_line(self, limit: int = _MAX_HTTP_LINE_BYTES) -> bytes | None:
        if time.monotonic() >= self.deadline:
            raise McpError("deadline-exceeded")
        index = self.buffer.find(b"\r\n")
        if index < 0:
            if len(self.buffer) >= limit:
                raise McpError("invalid-http-framing")
            return None
        if index + 2 > limit:
            raise McpError("invalid-http-framing")
        value = bytes(self.buffer[:index])
        del self.buffer[:index + 2]
        return value

    def read_until(self, delimiter: bytes, limit: int) -> bytes:
        while True:
            index = self.buffer.find(delimiter)
            if index >= 0:
                end = index + len(delimiter)
                result = bytes(self.buffer[:end])
                del self.buffer[:end]
                return result
            if len(self.buffer) >= limit:
                raise McpError("invalid-http-framing")
            chunk = _recv_some(self.sock, self.selector, self.deadline,
                               min(8192, limit - len(self.buffer)))
            if not chunk:
                raise McpError("incomplete-response")
            self.buffer.extend(chunk)

    def read_exact(self, size: int) -> bytes:
        while len(self.buffer) < size:
            chunk = _recv_some(self.sock, self.selector, self.deadline,
                               min(8192, size - len(self.buffer)))
            if not chunk:
                raise McpError("incomplete-response")
            self.buffer.extend(chunk)
        result = bytes(self.buffer[:size])
        del self.buffer[:size]
        return result

    def read_line(self, limit: int = _MAX_HTTP_LINE_BYTES) -> bytes:
        return self.read_until(b"\r\n", limit)[:-2]


class _SseDecoder:
    def __init__(self, validate: Callable[[Any], dict], request_id: int,
                 max_bytes: int):
        self.validate = validate
        self.request_id = request_id
        self.max_bytes = max_bytes
        self.total_bytes = 0
        self.line = bytearray()
        self.event: list[str] = []
        self.final: dict | None = None
        self.skip_lf = False

    def _finish_event(self) -> None:
        data: list[str] = []
        for value in self.event:
            if value.startswith(":"):
                continue
            field, separator, content = value.partition(":")
            if field == "data":
                data.append(content[1:] if separator and content.startswith(" ") else content)
        self.event = []
        if not data:
            return
        message = _decode_json("\n".join(data).encode("utf-8"))
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            raise McpError("invalid-sse-message")
        if "id" not in message:
            if not isinstance(message.get("method"), str):
                raise McpError("invalid-sse-notification")
            return
        if self.final is not None:
            raise McpError("multiple-sse-responses")
        self.final = self.validate(message, self.request_id)

    def _finish_line(self) -> None:
        try:
            value = self.line.decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise McpError("invalid-sse-utf8") from exc
        self.line.clear()
        if value == "":
            self._finish_event()
        else:
            self.event.append(value)

    def feed(self, payload: bytes) -> dict | None:
        self.total_bytes += len(payload)
        if self.total_bytes > self.max_bytes:
            raise McpError("response-too-large")
        for byte in payload:
            if self.skip_lf:
                self.skip_lf = False
                if byte == 0x0A:
                    continue
            if byte == 0x0D:
                self._finish_line()
                self.skip_lf = True
            elif byte == 0x0A:
                self._finish_line()
            else:
                self.line.append(byte)
        return self.final

    def finish(self) -> dict:
        if self.final is None or self.line or self.event:
            raise McpError("sse-ended-without-response")
        return self.final


class StreamableHttp:
    """One-request-per-POST client for a pinned, supported MCP protocol version."""

    def __init__(self, endpoint: str, *, protocol_version: str,
                 timeout_seconds: float = 5.0, max_response_bytes: int = 1_048_576,
                 client_name: str = "harness-tinvest", client_version: str = "0.1.0"):
        parts = urlsplit(endpoint)
        if parts.scheme not in ("https", "http") or not parts.hostname or parts.username or parts.password:
            raise ValueError("MCP endpoint must be an absolute HTTP(S) URL without userinfo")
        if parts.fragment or parts.query:
            raise ValueError("MCP endpoint must not contain a query or fragment")
        if parts.scheme == "http" and not _is_loopback(parts.hostname):
            raise ValueError("plain HTTP is permitted only for a loopback test server")
        if protocol_version != PROTOCOL_VERSION:
            raise ValueError("unsupported MCP protocol version")
        if not (0 < timeout_seconds <= 60):
            raise ValueError("timeout_seconds must be in (0, 60]")
        if not (1 <= max_response_bytes <= 8 * 1024 * 1024):
            raise ValueError("max_response_bytes is outside the supported bound")
        self._endpoint = parts
        self.protocol_version = protocol_version
        self.timeout_seconds = timeout_seconds
        self.max_response_bytes = max_response_bytes
        self.client_name = client_name
        self.client_version = client_version
        self._next_id = 1
        self._id_lock = threading.Lock()
        self._request_lock = threading.Lock()
        self._resolver_cleanup_pending: subprocess.Popen | None = None

    def tools_list(self, cursor: str | None = None) -> dict:
        params: dict[str, Any] = {}
        if cursor is not None:
            if not isinstance(cursor, str) or not cursor:
                raise ValueError("cursor must be a non-empty string")
            params["cursor"] = cursor
        result = self._request("tools/list", params)
        if result.get("resultType") != "complete":
            raise McpError("incomplete-tools-list-result")
        if result.get("isError") is True:
            raise McpError("tools-list-error")
        return result

    def _request(self, method: str, params: dict[str, Any]) -> dict:
        deadline = time.monotonic() + self.timeout_seconds
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not self._request_lock.acquire(timeout=remaining):
            raise McpError("deadline-exceeded")
        try:
            if time.monotonic() >= deadline:
                raise McpError("deadline-exceeded")
            return self._request_locked(method, params, deadline)
        finally:
            self._request_lock.release()

    def _request_locked(self, method: str, params: dict[str, Any], deadline: float) -> dict:
        if method != "tools/list":
            raise McpError("method-not-allowed")
        self._reap_resolver_cleanup()
        with self._id_lock:
            request_id = self._next_id
            self._next_id += 1
        request = {
            "jsonrpc": "2.0", "id": request_id, "method": method,
            "params": {
                **params,
                "_meta": {
                    _PROTOCOL_META: self.protocol_version,
                    "io.modelcontextprotocol/clientInfo": {
                        "name": self.client_name, "version": self.client_version,
                    },
                    "io.modelcontextprotocol/clientCapabilities": {},
                },
            },
        }
        body = _canonical_json(request).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self.protocol_version,
            "Mcp-Method": method,
            "Connection": "close",
            "Content-Length": str(len(body)),
        }
        host = self._endpoint.hostname
        port = self._endpoint.port or (443 if self._endpoint.scheme == "https" else 80)
        path = self._endpoint.path or "/"
        try:
            address_ip = ip_address(host)
            addresses = [(socket.AF_INET6 if address_ip.version == 6 else socket.AF_INET,
                          str(address_ip))]
        except ValueError:
            addresses = _resolve_host(host, deadline, self)
        if self._endpoint.scheme == "http" and any(not ip_address(address).is_loopback
                                                    for _family, address in addresses):
            raise McpError("endpoint-address-denied")
        if time.monotonic() >= deadline:
            raise McpError("deadline-exceeded")
        family, connect_host = addresses[0]
        address = ((connect_host, port, 0, 0) if family == socket.AF_INET6
                   else (connect_host, port))
        selector = selectors.DefaultSelector()
        stream: socket.socket | ssl.SSLSocket | None = None
        deadline_expired = False
        try:
            raw = socket.socket(family, socket.SOCK_STREAM)
            stream = raw
            raw.setblocking(False)
            if time.monotonic() >= deadline:
                raise McpError("deadline-exceeded")
            connect_error = _connect_ex(raw, address)
            pending = {errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EALREADY, errno.EINTR}
            if connect_error not in (0, errno.EISCONN):
                if connect_error not in pending:
                    raise McpError("transport-error")
                _wait_socket(selector, raw, selectors.EVENT_WRITE, deadline)
                connect_error = raw.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                if connect_error:
                    raise McpError("transport-error")
            if time.monotonic() >= deadline:
                raise McpError("deadline-exceeded")
            if self._endpoint.scheme == "https":
                context = ssl.create_default_context()
                if time.monotonic() >= deadline:
                    raise McpError("deadline-exceeded")
                try:
                    selector.unregister(raw)
                except KeyError:
                    pass
                stream = context.wrap_socket(raw, server_hostname=host,
                                             do_handshake_on_connect=False)
                stream.setblocking(False)
                while True:
                    if time.monotonic() >= deadline:
                        raise McpError("deadline-exceeded")
                    try:
                        stream.do_handshake()
                        break
                    except ssl.SSLWantReadError:
                        _wait_socket(selector, stream, selectors.EVENT_READ, deadline)
                    except ssl.SSLWantWriteError:
                        _wait_socket(selector, stream, selectors.EVENT_WRITE, deadline)
            request_path = path + ("?" + self._endpoint.query if self._endpoint.query else "")
            host_header = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
            request_head = [f"POST {request_path} HTTP/1.1", f"Host: {host_header}"]
            request_head.extend(f"{name}: {value}" for name, value in headers.items())
            request_bytes = ("\r\n".join(request_head) + "\r\n\r\n").encode("ascii") + body
            _send_all(stream, selector, request_bytes, deadline)
            reader = _SocketReader(stream, selector, deadline)
            status, response_headers = self._read_http_headers(reader)
            if 300 <= status < 400:
                raise McpError("redirect-denied")
            if status in (401, 403):
                raise McpError("access-denied")
            if status != 200:
                raise McpError("http-status")
            framing, expected_length = self._response_framing(response_headers)
            content_types = response_headers.get("content-type", [])
            if len(content_types) != 1:
                raise McpError("unsupported-content-type")
            content_type = content_types[0].split(";", 1)[0].strip().lower()
            if content_type == "application/json":
                payload = self._read_json_body(reader, framing, expected_length)
                if time.monotonic() >= deadline:
                    raise McpError("deadline-exceeded")
                message = _decode_json(payload)
                result = self._validate_response(message, request_id)
                if time.monotonic() >= deadline:
                    raise McpError("deadline-exceeded")
                return result
            if content_type == "text/event-stream":
                result = self._read_sse_body(reader, framing, expected_length, request_id)
                if time.monotonic() >= deadline:
                    raise McpError("deadline-exceeded")
                return result
            raise McpError("unsupported-content-type")
        except McpError as exc:
            deadline_expired = exc.code == "deadline-exceeded"
            raise
        except (OSError, ssl.SSLError) as exc:
            raise McpError("transport-error") from exc
        finally:
            selector.close()
            if stream is not None:
                if deadline_expired:
                    try:
                        linger = struct.pack("HH", 1, 0) if os.name == "nt" else struct.pack("ii", 1, 0)
                        stream.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, linger)
                    except OSError:
                        pass
                    stream.close()
                else:
                    try:
                        stream.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    stream.close()

    def _read_http_headers(self, reader: _SocketReader) -> tuple[int, dict[str, list[str]]]:
        raw = reader.read_until(b"\r\n\r\n", _MAX_HTTP_HEADER_BYTES)
        lines = raw[:-4].split(b"\r\n")
        try:
            status_line = lines[0].decode("ascii")
            parts = status_line.split(" ", 2)
            if (len(parts) < 2 or parts[0] not in ("HTTP/1.0", "HTTP/1.1")
                    or len(parts[1]) != 3 or not parts[1].isascii()
                    or not parts[1].isdigit()):
                raise ValueError("bad status line")
            status = int(parts[1])
            if not 100 <= status <= 599:
                raise ValueError("bad status")
            result: dict[str, list[str]] = {}
            for line in lines[1:]:
                if not line or line[:1] in (b" ", b"\t") or b":" not in line:
                    raise ValueError("bad header line")
                name, value = line.split(b":", 1)
                name_text = name.decode("ascii")
                if not name_text or any(char not in _HEADER_TOKEN for char in name_text):
                    raise ValueError("bad header name")
                if any((byte < 0x20 and byte != 0x09) or byte == 0x7F for byte in value):
                    raise ValueError("bad header value")
                value_text = value.decode("latin-1").strip(" \t")
                result.setdefault(name_text.lower(), []).append(value_text)
        except (UnicodeDecodeError, ValueError) as exc:
            raise McpError("invalid-http-headers") from exc
        return status, result

    def _response_framing(self, headers: dict[str, list[str]]) -> tuple[str, int | None]:
        lengths = headers.get("content-length", [])
        transfer = headers.get("transfer-encoding", [])
        if len(lengths) > 1 or (lengths and transfer):
            raise McpError("invalid-http-framing")
        if lengths:
            value = lengths[0]
            if not value or not value.isascii() or not value.isdecimal():
                raise McpError("invalid-content-length")
            normalized = value.lstrip("0") or "0"
            maximum = str(self.max_response_bytes)
            if (len(normalized), normalized) > (len(maximum), maximum):
                raise McpError("response-too-large")
            length = int(normalized)
            return "length", length
        if transfer:
            if len(transfer) != 1 or transfer[0].strip().lower() != "chunked":
                raise McpError("invalid-http-framing")
            return "chunked", None
        return "close", None

    def _read_json_body(self, reader: _SocketReader, framing: str,
                        expected_length: int | None) -> bytes:
        if framing == "length":
            assert expected_length is not None
            payload = reader.read_exact(expected_length)
            if reader.buffer:
                raise McpError("invalid-http-framing")
            return payload
        if framing == "chunked":
            payload = self._read_chunked_body(reader)
            if reader.buffer:
                raise McpError("invalid-http-framing")
            return payload
        chunks: list[bytes] = []
        size = 0
        while True:
            chunk = reader.read_some(min(8192, self.max_response_bytes + 1 - size))
            if not chunk:
                break
            size += len(chunk)
            if size > self.max_response_bytes:
                raise McpError("response-too-large")
            chunks.append(chunk)
        return b"".join(chunks)

    def _read_chunk_size(self, reader: _SocketReader) -> int:
        line = reader.read_line()
        return self._parse_chunk_size(line)

    def _parse_chunk_size(self, line: bytes) -> int:
        size_text = line.split(b";", 1)[0]
        if not size_text or len(size_text) > 16 or any(byte not in b"0123456789abcdefABCDEF" for byte in size_text):
            raise McpError("invalid-http-framing")
        size = int(size_text, 16)
        if size > self.max_response_bytes:
            raise McpError("response-too-large")
        return size

    def _validate_chunk_line_prefix(self, value: bytearray, remaining_body_bytes: int) -> None:
        if not value:
            return
        terminator_bytes = 1 if value.endswith(b"\r") else 2
        if len(value) + terminator_bytes > _MAX_HTTP_LINE_BYTES:
            raise McpError("invalid-http-framing")
        if b"\n" in value:
            raise McpError("invalid-http-framing")
        cr = value.find(b"\r")
        if cr >= 0 and cr != len(value) - 1:
            raise McpError("invalid-http-framing")
        prefix = bytes(value[:-1] if cr == len(value) - 1 else value)
        size_text = prefix.split(b";", 1)[0]
        if (not size_text or len(size_text) > 16
                or any(byte not in b"0123456789abcdefABCDEF" for byte in size_text)):
            raise McpError("invalid-http-framing")
        minimum_size = int(size_text, 16)
        if (minimum_size > self.max_response_bytes
                or minimum_size > remaining_body_bytes):
            raise McpError("response-too-large")

    def _validate_trailer_line(self, line: bytes) -> None:
        if line[:1] in (b" ", b"\t") or b":" not in line:
            raise McpError("invalid-http-framing")
        name, value = line.split(b":", 1)
        if any((byte < 0x20 and byte != 0x09) or byte == 0x7F for byte in value):
            raise McpError("invalid-http-framing")
        try:
            name_text = name.decode("ascii").lower()
        except UnicodeDecodeError as exc:
            raise McpError("invalid-http-framing") from exc
        forbidden = {"content-length", "transfer-encoding", "host", "trailer", "connection"}
        if not name_text or any(char not in _HEADER_TOKEN for char in name_text) or name_text in forbidden:
            raise McpError("invalid-http-framing")

    def _validate_trailer_line_prefix(self, value: bytearray) -> None:
        terminator_bytes = 1 if value.endswith(b"\r") else 2
        if len(value) + terminator_bytes > _MAX_HTTP_LINE_BYTES:
            raise McpError("invalid-http-framing")
        if b"\n" in value:
            raise McpError("invalid-http-framing")
        cr = value.find(b"\r")
        if cr >= 0 and cr != len(value) - 1:
            raise McpError("invalid-http-framing")
        prefix = bytes(value[:-1] if cr == len(value) - 1 else value)
        if not prefix:
            return
        if prefix[:1] in (b" ", b"\t"):
            raise McpError("invalid-http-framing")
        name, separator, field_value = prefix.partition(b":")
        if any(chr(byte) not in _HEADER_TOKEN for byte in name):
            raise McpError("invalid-http-framing")
        if separator:
            if not name:
                raise McpError("invalid-http-framing")
            forbidden = {"content-length", "transfer-encoding", "host", "trailer", "connection"}
            if name.decode("ascii").lower() in forbidden:
                raise McpError("invalid-http-framing")
            if any((byte < 0x20 and byte != 0x09) or byte == 0x7F for byte in field_value):
                raise McpError("invalid-http-framing")

    def _read_trailers(self, reader: _SocketReader) -> None:
        total = 0
        while True:
            line = reader.read_line()
            total += len(line) + 2
            if total > _MAX_HTTP_HEADER_BYTES:
                raise McpError("invalid-http-framing")
            if not line:
                return
            self._validate_trailer_line(line)

    def _drain_buffered_sse(self, reader: _SocketReader, decoder: _SseDecoder,
                            framing: str, *, remaining_body: int | None = None,
                            remaining_chunk: int = 0, body_bytes: int = 0) -> dict:
        if framing != "chunked":
            while reader.buffer and (remaining_body is None or remaining_body > 0):
                limit = min(8192, remaining_body) if remaining_body is not None else 8192
                part = reader.read_buffered(limit)
                if remaining_body is not None:
                    remaining_body -= len(part)
                decoder.feed(part)
            if time.monotonic() >= reader.deadline:
                raise McpError("deadline-exceeded")
            assert decoder.final is not None
            return decoder.final

        trailer_bytes = 0
        while True:
            if time.monotonic() >= reader.deadline:
                raise McpError("deadline-exceeded")
            if remaining_chunk:
                if not reader.buffer:
                    assert decoder.final is not None
                    return decoder.final
                part = reader.read_buffered(min(8192, remaining_chunk))
                remaining_chunk -= len(part)
                body_bytes += len(part)
                if body_bytes > self.max_response_bytes:
                    raise McpError("response-too-large")
                decoder.feed(part)
                continue

            if not reader.buffer:
                assert decoder.final is not None
                return decoder.final
            if reader.buffer[0] != 0x0D:
                raise McpError("invalid-http-framing")
            if len(reader.buffer) == 1:
                assert decoder.final is not None
                return decoder.final
            if reader.buffer[1] != 0x0A:
                raise McpError("invalid-http-framing")
            del reader.buffer[:2]

            line = reader.read_buffered_line()
            if line is None:
                self._validate_chunk_line_prefix(
                    reader.buffer, self.max_response_bytes - body_bytes)
                assert decoder.final is not None
                return decoder.final
            size = self._parse_chunk_size(line)
            if size:
                if body_bytes + size > self.max_response_bytes:
                    raise McpError("response-too-large")
                remaining_chunk = size
                continue

            trailer_bytes = 0
            while True:
                trailer = reader.read_buffered_line()
                if trailer is None:
                    if trailer_bytes + len(reader.buffer) > _MAX_HTTP_HEADER_BYTES:
                        raise McpError("invalid-http-framing")
                    self._validate_trailer_line_prefix(reader.buffer)
                    assert decoder.final is not None
                    return decoder.final
                trailer_bytes += len(trailer) + 2
                if trailer_bytes > _MAX_HTTP_HEADER_BYTES:
                    raise McpError("invalid-http-framing")
                if not trailer:
                    assert decoder.final is not None
                    return decoder.final
                self._validate_trailer_line(trailer)

    def _read_chunked_body(self, reader: _SocketReader) -> bytes:
        chunks: list[bytes] = []
        size = 0
        while True:
            chunk_size = self._read_chunk_size(reader)
            if chunk_size == 0:
                self._read_trailers(reader)
                return b"".join(chunks)
            if size + chunk_size > self.max_response_bytes:
                raise McpError("response-too-large")
            chunk = reader.read_exact(chunk_size)
            if reader.read_exact(2) != b"\r\n":
                raise McpError("invalid-http-framing")
            chunks.append(chunk)
            size += chunk_size

    def _read_sse_body(self, reader: _SocketReader, framing: str,
                       expected_length: int | None, request_id: int) -> dict:
        decoder = _SseDecoder(self._validate_response, request_id, self.max_response_bytes)
        if framing == "length":
            assert expected_length is not None
            remaining = expected_length
            while remaining:
                part = reader.read_some(min(8192, remaining))
                if not part:
                    raise McpError("incomplete-response")
                remaining -= len(part)
                result = decoder.feed(part)
                if result is not None:
                    return self._drain_buffered_sse(reader, decoder, framing,
                                                    remaining_body=remaining)
            return decoder.finish()
        if framing == "chunked":
            total = 0
            while True:
                size = self._read_chunk_size(reader)
                if size == 0:
                    self._read_trailers(reader)
                    return decoder.finish()
                if total + size > self.max_response_bytes:
                    raise McpError("response-too-large")
                remaining = size
                while remaining:
                    part = reader.read_some(min(8192, remaining))
                    if not part:
                        raise McpError("incomplete-response")
                    remaining -= len(part)
                    total += len(part)
                    result = decoder.feed(part)
                    if result is not None:
                        return self._drain_buffered_sse(
                            reader, decoder, framing, remaining_chunk=remaining,
                            body_bytes=total)
                if reader.read_exact(2) != b"\r\n":
                    raise McpError("invalid-http-framing")
        while True:
            part = reader.read_some(8192)
            if not part:
                return decoder.finish()
            result = decoder.feed(part)
            if result is not None:
                return self._drain_buffered_sse(reader, decoder, framing)

    def _validate_response(self, message: Any, request_id: int) -> dict:
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            raise McpError("invalid-json-rpc")
        response_id = message.get("id")
        if type(response_id) not in (int, str) or response_id != request_id:
            raise McpError("response-id-mismatch")
        if "error" in message:
            error = message["error"]
            if not isinstance(error, dict) or type(error.get("code")) is not int:
                raise McpError("invalid-rpc-error")
            raise McpError("remote-rpc-error")
        result = message.get("result")
        if not isinstance(result, dict):
            raise McpError("invalid-rpc-result")
        if result.get("resultType") != "complete":
            raise McpError("incomplete-tools-list-result")
        return result

    def _reap_resolver_cleanup(self) -> None:
        process = self._resolver_cleanup_pending
        if process is None:
            return
        if process.poll() is None:
            try:
                process.kill()
                process.wait(timeout=0.25)
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise McpError("resolver-cleanup-failed") from exc
        if process.poll() is None:
            raise McpError("resolver-cleanup-failed")
        if process.stdout is not None and not process.stdout.closed:
            process.stdout.close()
        self._resolver_cleanup_pending = None


def catalog(rpc: Callable[[str, dict], dict], *, protocol_version: str | None = None,
            max_pages: int = 64, max_tools: int = 2048,
            max_catalog_bytes: int = 8 * 1024 * 1024) -> dict:
    """Read every tools/list page and return a deterministic, safe catalog summary."""
    if max_pages < 1 or max_tools < 1 or max_catalog_bytes < 1:
        raise ValueError("catalog limits must be positive")
    cursor: str | None = None
    cursors: set[str] = set()
    tools_by_name: dict[str, dict] = {}
    page_count = 0
    total_bytes = 0
    while True:
        params = {} if cursor is None else {"cursor": cursor}
        result = rpc("tools/list", params)
        if not isinstance(result, dict) or result.get("isError") is True:
            raise McpError("tools-list-error")
        if protocol_version == PROTOCOL_VERSION and result.get("resultType") != "complete":
            raise McpError("incomplete-tools-list-result")
        remaining_bytes = max_catalog_bytes - total_bytes
        try:
            encoded = _canonical_json(result, max_bytes=remaining_bytes).encode("utf-8")
        except _CanonicalLimitError as exc:
            raise McpError("catalog-too-large") from exc
        except (ValueError, RecursionError, OverflowError, DecimalException) as exc:
            raise McpError("invalid-tools-list-json") from exc
        total_bytes += len(encoded)
        if total_bytes > max_catalog_bytes:
            raise McpError("catalog-too-large")
        page_count += 1
        tools = result.get("tools")
        if not isinstance(tools, list):
            raise McpError("invalid-tools-list")
        for tool in tools:
            if not isinstance(tool, dict):
                raise McpError("invalid-tool-definition")
            name, schema = tool.get("name"), tool.get("inputSchema")
            if not isinstance(name, str) or not name or len(name) > 256 or not isinstance(schema, dict):
                raise McpError("invalid-tool-definition")
            if name in tools_by_name:
                raise McpError("duplicate-tool-name")
            output_schema = tool.get("outputSchema")
            if "outputSchema" in tool and not isinstance(output_schema, dict):
                raise McpError("invalid-tool-definition")
            output_schema_bytes = (_canonical_json(output_schema).encode("utf-8")
                                   if output_schema is not None else None)
            schema_contract = {"inputSchema": schema}
            if output_schema_bytes is not None:
                schema_contract["outputSchema"] = output_schema
            schema_contract_bytes = _canonical_json(schema_contract).encode("utf-8")
            tools_by_name[name] = {
                "name": name,
                "schemaHash": hashlib.sha256(schema_contract_bytes).hexdigest(),
                "outputSchemaHash": (hashlib.sha256(output_schema_bytes).hexdigest()
                                     if output_schema_bytes is not None else None),
                "enabled": False,
            }
            if len(tools_by_name) > max_tools:
                raise McpError("too-many-tools")
        next_cursor = result.get("nextCursor")
        if next_cursor is None:
            break
        if not isinstance(next_cursor, str) or not next_cursor or len(next_cursor) > 4096:
            raise McpError("invalid-pagination-cursor")
        if next_cursor in cursors:
            raise McpError("repeated-pagination-cursor")
        cursors.add(next_cursor)
        if page_count >= max_pages:
            raise McpError("too-many-pages")
        cursor = next_cursor

    tools = [tools_by_name[name] for name in sorted(tools_by_name)]
    summary = {
        "protocolVersion": protocol_version,
        "tools": [{"name": tool["name"], "schemaHash": tool["schemaHash"],
                   "outputSchemaHash": tool["outputSchemaHash"]} for tool in tools],
    }
    catalog_hash = hashlib.sha256(_canonical_json(summary).encode("utf-8")).hexdigest()
    return {"protocolVersion": protocol_version, "catalogHash": catalog_hash,
            "pageCount": page_count, "tools": tools}
