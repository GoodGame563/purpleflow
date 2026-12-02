"""Read-only MCP discovery over the 2026-07-28 Streamable HTTP transport.

This module intentionally exposes only tools/list. It does not implement a
generic tools/call proxy or retry POST requests.
"""

from __future__ import annotations

import hashlib
import http.client
import json
import socket
import ssl
import threading
import time
from decimal import Decimal
from ipaddress import ip_address
from typing import Any, Callable
from urllib.parse import urlsplit


PROTOCOL_VERSION = "2026-07-28"
_PROTOCOL_META = "io.modelcontextprotocol/protocolVersion"


class McpError(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _decimal_text(value: Decimal) -> str:
    if not value.is_finite():
        raise ValueError("non-finite JSON decimal")
    text = format(value, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _canonical_json(value: Any) -> str:
    """Canonical JSON that preserves Decimal as a JSON number and rejects float."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, Decimal):
        return _decimal_text(value)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        raise ValueError("binary JSON floats are not accepted")
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        if any(not isinstance(key, str) for key in value):
            raise ValueError("JSON object keys must be strings")
        return "{" + ",".join(
            _canonical_json(key) + ":" + _canonical_json(value[key])
            for key in sorted(value)
        ) + "}"
    raise ValueError("value is not JSON-compatible")


def _decode_json(payload: bytes) -> Any:
    def unique_pairs(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate JSON object key")
            value[key] = item
        return value

    try:
        return json.loads(
            payload.decode("utf-8", errors="strict"),
            parse_float=Decimal,
            parse_int=int,
            parse_constant=lambda _value: (_ for _ in ()).throw(ValueError("non-finite JSON number")),
            object_pairs_hook=unique_pairs,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise McpError("invalid-json") from exc


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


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
        if method != "tools/list":
            raise McpError("method-not-allowed")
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
            "Content-Length": str(len(body)),
        }
        host = self._endpoint.hostname
        port = self._endpoint.port
        path = self._endpoint.path or "/"
        if self._endpoint.query:
            path += "?" + self._endpoint.query
        deadline = time.monotonic() + self.timeout_seconds
        if self._endpoint.scheme == "https":
            connection: http.client.HTTPConnection = http.client.HTTPSConnection(
                host, port=port, timeout=self.timeout_seconds, context=ssl.create_default_context(),
            )
        else:
            connection = http.client.HTTPConnection(host, port=port, timeout=self.timeout_seconds)
        try:
            connection.request("POST", path, body=body, headers=headers)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise McpError("deadline-exceeded")
            if connection.sock is not None:
                connection.sock.settimeout(remaining)
            response = connection.getresponse()
            if 300 <= response.status < 400:
                raise McpError("redirect-denied")
            if response.status in (401, 403):
                raise McpError("access-denied")
            if response.status != 200:
                raise McpError("http-status")
            length = response.getheader("Content-Length")
            if length is not None:
                try:
                    if int(length) < 0 or int(length) > self.max_response_bytes:
                        raise McpError("response-too-large")
                except ValueError as exc:
                    raise McpError("invalid-content-length") from exc
            payload = self._read_response(response, connection, deadline)
            content_type = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
            if content_type == "application/json":
                message = _decode_json(payload)
                return self._validate_response(message, request_id)
            if content_type == "text/event-stream":
                return self._read_sse(payload, request_id)
            raise McpError("unsupported-content-type")
        except McpError:
            raise
        except (socket.timeout, TimeoutError) as exc:
            raise McpError("deadline-exceeded") from exc
        except (OSError, http.client.HTTPException) as exc:
            raise McpError("transport-error") from exc
        finally:
            connection.close()

    def _read_response(self, response: http.client.HTTPResponse,
                       connection: http.client.HTTPConnection, deadline: float) -> bytes:
        chunks: list[bytes] = []
        size = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise McpError("deadline-exceeded")
            if connection.sock is not None:
                connection.sock.settimeout(remaining)
            chunk = response.read(min(8192, self.max_response_bytes + 1 - size))
            if not chunk:
                break
            size += len(chunk)
            if size > self.max_response_bytes:
                raise McpError("response-too-large")
            chunks.append(chunk)
        return b"".join(chunks)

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

    def _read_sse(self, payload: bytes, request_id: int) -> dict:
        try:
            text = payload.decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise McpError("invalid-sse-utf8") from exc
        events: list[list[str]] = []
        current: list[str] = []
        for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
            if line == "":
                if current:
                    events.append(current)
                    current = []
            else:
                current.append(line)
        if current:
            events.append(current)
        final: dict | None = None
        for lines in events:
            data: list[str] = []
            for line in lines:
                if line.startswith(":"):
                    continue
                field, separator, value = line.partition(":")
                if field == "data":
                    data.append(value[1:] if separator and value.startswith(" ") else value)
            if not data:
                continue
            message = _decode_json("\n".join(data).encode("utf-8"))
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                raise McpError("invalid-sse-message")
            if "id" not in message:
                if not isinstance(message.get("method"), str):
                    raise McpError("invalid-sse-notification")
                continue
            if final is not None:
                raise McpError("multiple-sse-responses")
            final = self._validate_response(message, request_id)
        if final is None:
            raise McpError("sse-ended-without-response")
        return final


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
        try:
            encoded = _canonical_json(result).encode("utf-8")
        except ValueError as exc:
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
            schema_bytes = _canonical_json(schema).encode("utf-8")
            tools_by_name[name] = {
                "name": name,
                "schemaHash": hashlib.sha256(schema_bytes).hexdigest(),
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
        "tools": [{"name": tool["name"], "schemaHash": tool["schemaHash"]} for tool in tools],
    }
    catalog_hash = hashlib.sha256(_canonical_json(summary).encode("utf-8")).hexdigest()
    return {"protocolVersion": protocol_version, "catalogHash": catalog_hash,
            "pageCount": page_count, "tools": tools}
