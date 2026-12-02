import unittest
from decimal import Decimal
import ssl
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch
import subprocess

from adapters.tinvest.mcp import (
    McpError, PROTOCOL_VERSION, StreamableHttp, _canonical_json, _decode_json, catalog,
)
from adapters.tinvest import mcp as mcp_module
from server import LocalMcpServer


_TEST_TLS_CERT = """-----BEGIN CERTIFICATE-----
MIICzTCCAbWgAwIBAgICA+kwDQYJKoZIhvcNAQELBQAwFDESMBAGA1UEAwwJbG9j
YWxob3N0MB4XDTI2MDEwMTAwMDAwMFoXDTM2MDEwMTAwMDAwMFowFDESMBAGA1UE
AwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAobJV
hX/HcdS/FO/Xu5yg0xfNAyKI2vHo/8ARK2zyY0nZq6xSjUckjQRHFRfAbnFeKO6D
oTnI4q8md+9Mx/w3cLePEreYLRB6NC23EF4963kI7dZr3V0ZOy69Wxe8jlrnPDmM
VP78hDhTVELs87A21dLGoWsWcpoaew6qt2flsnL6eSOh8Nd3t3fwrzPszQS+J0PW
ZWHkLuC0mUren+TaCTNh2S06hK18Phl5cgiXtWaU6CbuWk/NqLQyo3fmfj54a2Vq
u2P1Dr7jEoaKBOTuDbnDNTqfCIqCw+iFmSABG60Bj+anNyMYp37HXgoo+FjsyeB8
OUh0ixgPat6YtMg4WwIDAQABoykwJzAUBgNVHREEDTALgglsb2NhbGhvc3QwDwYD
VR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAMGiQYfHWJyJDI53dWb2G
w3FHdbXvjGjYzhqthyZz09rAAT+raMk0VIh7nGxX++YNsKTMvpRBWJ13EdCSVtMN
fOdpdzWxOxd0sbsijrpGQ2vjUExqFMMhVbCZNNAFCrKkCd0JneyvXZ13LX7vaY1m
X4cZpPva0f1KGnbPupgE6ceELiv72pIT1IHII5W80i6EEAtUWMyActSh2b+SydKH
aE86kFEMXGqEfp6cutWf7bbEuJN25Rww40xjT7PaKpzkG8OqQE248C84ctbWRXCW
y9mLO4kl2ojwYDqrgfvbctFVo0l1Brq1wNtw5Gkdnxv0XkbiWoC/LCX60Plnfr8x
7A==
-----END CERTIFICATE-----
"""

_TEST_TLS_KEY = """-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEAobJVhX/HcdS/FO/Xu5yg0xfNAyKI2vHo/8ARK2zyY0nZq6xS
jUckjQRHFRfAbnFeKO6DoTnI4q8md+9Mx/w3cLePEreYLRB6NC23EF4963kI7dZr
3V0ZOy69Wxe8jlrnPDmMVP78hDhTVELs87A21dLGoWsWcpoaew6qt2flsnL6eSOh
8Nd3t3fwrzPszQS+J0PWZWHkLuC0mUren+TaCTNh2S06hK18Phl5cgiXtWaU6Cbu
Wk/NqLQyo3fmfj54a2Vqu2P1Dr7jEoaKBOTuDbnDNTqfCIqCw+iFmSABG60Bj+an
NyMYp37HXgoo+FjsyeB8OUh0ixgPat6YtMg4WwIDAQABAoIBABUiHz5XAIS2pxC/
9iS9qGFek3ts6JEhG/BNNJFF6HoknU/sMk/ns/XAUOAHXi2xIHreDZMlX8WM2czE
GHds1fwj6Y2rNDbzl904+lunzZT4mTuokil48QLErZf5xrmeVOmQpfA38V4AlJeH
Nbv11Hzm0vIm8mShEoPx20skR6emXQIGvXX3CqB6t8HN88+gzLXhwD7A1XR/5CZj
r2jbOzFZxRY2tJNd5ZrVYGiF7EBMTSlV22xtNmkJRAIm6mL55OUV4B1SU5GQBxJY
iEKRPAPmw5QyDjF7xE9SHqF3nRO2DC411qIgp+9MfXYpTR6bCSDXOZvWJUChTiTx
Mmc2YmkCgYEA3tL9WsiSa+NOg+4fQu16DRR/4aj26w48o8siUrLoadIeNC9CG7Ce
H6jz0DllMP0pc6uLo6maurvBSW4GBosl3xxKQ5Y6T+DKmMJ9CbHhqtw+X8hOZ/K/
wjDr0ijoqa5L7sdafwJg0Ygaa6BDQ/EI9OPliyU0IP8C690EwPGi5PMCgYEAucVy
+CEJcrcdr92WRD0pGXMMdXnAdaxLR+TsKkwoedJNwckv0qDg9mA/QJay478ry9/Z
x0g3lPU8wuF2s1DrQ3z1yaqn/0sL9QDF1Up+uX+N53gNPndUnSAK4ki+Hf0xfvfE
19M6VVmwhLouvqfv7u+UFgCdegiqjWwwBw/MWPkCgYAW+9x2SMoRptiqcx12Ydh9
EOg/9pXBmS5YFtPrg9jFUY8cAuPmx0kIKv07NTBi5TopXECDGTOEn2lIkbi9ZAz7
/ocKgaxyINXE/Aq5vUdxwFYOuzKbNkbhWPp6Kw4Uso3Si22iPDSQaGGRSG6ny20J
FZjPyX6fCK7cdWfQHxyWUQKBgQC19ior0yhO/gANH+2s/38/V0qP0ubqHA5M6HVO
5PQMhyr0spyuIjjX+uRZ3oJww/MhKi1Fnn4a4K9Yb8F12L/ohgC2PPt6+0ZGADDH
P8Wq6r7TR+spEXeGxDkE9p2KAFQ3+ncLs/GCYmydRUS+KP7COlcByi51twFfruXI
NPhC+QKBgQCDLeFVCOIOJGMohjhL/llJMTE5cnXjC5NUYEhy7h4aR6Iv8g5xBMDJ
KSrKxmnRKN8SMIYAghp/4UBM0aJszdDJa0ywWI4w0jln/dbZAdLpGmYJelJkWZ2D
qQWBgr8IG3Q82BbFS2WC6JVJYFvEMWte0oP0QQTHytcVUUTkrtMRNg==
-----END RSA PRIVATE KEY-----
"""


class CatalogTests(unittest.TestCase):
    def test_reads_all_pages_and_emits_only_safe_schema_hashes(self):
        with LocalMcpServer() as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION)
            result = catalog(lambda method, params: transport.tools_list(params.get("cursor")),
                             protocol_version=transport.protocol_version)
        self.assertEqual(result["pageCount"], 2)
        self.assertEqual([tool["name"] for tool in result["tools"]],
                         ["fixture.lookup-alpha", "fixture.lookup-beta"])
        self.assertTrue(all(tool["enabled"] is False for tool in result["tools"]))
        encoded = str(result)
        self.assertNotIn("HIDDEN_DESCRIPTION", encoded)
        self.assertNotIn("SECOND_HIDDEN_DESCRIPTION", encoded)
        self.assertNotIn("inputSchema", encoded)
        requests = server.requests
        self.assertEqual([row["request"]["method"] for row in requests], ["tools/list", "tools/list"])
        self.assertEqual([row["request"]["id"] for row in requests], [1, 2])
        for row in requests:
            self.assertEqual(row["headers"]["MCP-Protocol-Version"], PROTOCOL_VERSION)
            self.assertEqual(row["headers"]["Mcp-Method"], "tools/list")
            self.assertEqual(row["request"]["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"], PROTOCOL_VERSION)
            self.assertNotIn("Authorization", row["headers"])
        self.assertFalse(any(row["request"]["method"] == "tools/call" for row in requests))

    def test_repeated_cursor_calls_page_then_fails(self):
        seen = []

        def page(method, params):
            seen.append((method, params))
            return {"tools": [], "nextCursor": "repeat"}

        with self.assertRaises(McpError) as caught:
            catalog(page)
        self.assertEqual(caught.exception.code, "repeated-pagination-cursor")
        self.assertEqual(seen, [("tools/list", {}), ("tools/list", {"cursor": "repeat"})])

    def test_catalog_is_order_independent_and_rejects_binary_float(self):
        alpha = {"name":"fake.alpha", "inputSchema":{"type":"object"}}
        beta = {"name":"fake.beta", "inputSchema":{"type":"array"}}

        def pages(rows):
            remaining = list(rows)

            def rpc(_method, params):
                if not params:
                    return {"tools": [remaining.pop(0)], "nextCursor":"next"}
                return {"tools": [remaining.pop(0)]}
            return rpc

        first = catalog(pages([alpha, beta]))
        second = catalog(pages([beta, alpha]))
        self.assertEqual(first["catalogHash"], second["catalogHash"])
        with self.assertRaises(McpError) as caught:
            catalog(lambda _method, _params: {"tools": [{"name":"bad", "inputSchema":{"minimum":0.1}}]})
        self.assertEqual(caught.exception.code, "invalid-tools-list-json")

    def test_duplicate_names_and_size_limits_fail_closed(self):
        duplicate = {"name":"fake.same", "inputSchema":{"type":"object"}}
        calls = 0

        def repeated(_method, _params):
            nonlocal calls
            calls += 1
            return {"tools": [duplicate], "nextCursor":"p"} if calls == 1 else {"tools": [duplicate]}

        with self.assertRaises(McpError) as caught:
            catalog(repeated)
        self.assertEqual(caught.exception.code, "duplicate-tool-name")
        with self.assertRaises(McpError) as caught:
            catalog(lambda _method, _params: {"tools": [], "padding":"x" * 100}, max_catalog_bytes=10)
        self.assertEqual(caught.exception.code, "catalog-too-large")

    def test_output_schema_is_part_of_catalog_identity(self):
        def result(output_type):
            return catalog(lambda _method, _params: {"tools": [{
                "name": "fixture.read", "inputSchema": {"type": "object"},
                "outputSchema": {"type": output_type},
            }]})
        first, second = result("object"), result("array")
        self.assertNotEqual(first["catalogHash"], second["catalogHash"])
        self.assertNotEqual(first["tools"][0]["outputSchemaHash"],
                            second["tools"][0]["outputSchemaHash"])
        absent = catalog(lambda _method, _params: {"tools": [{
            "name": "fixture.read", "inputSchema": {"type": "object"},
        }]})
        self.assertNotEqual(first["catalogHash"], absent["catalogHash"])

    def test_combined_schema_hash_matches_the_pinned_formula(self):
        result = catalog(lambda _method, _params: {"tools": [{
            "name": "fixture.read", "inputSchema": {"type": "object"},
            "outputSchema": {"type": "array"},
        }]})
        self.assertEqual(result["tools"][0]["schemaHash"],
                         "220a33b88787898b6540b5ca83dd1357596c2dcbf701fac63bd858a4af7a177b")

    def test_catalog_bounds_injected_deep_and_numeric_values(self):
        too_deep = {"tools": [], "extra": [[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[0]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]}
        with self.assertRaises(McpError) as caught:
            catalog(lambda _method, _params: too_deep)
        self.assertEqual(caught.exception.code, "invalid-tools-list-json")

    def test_exact_canonical_byte_budget_and_remaining_page_budget(self):
        fixtures = [{"tools": []}, {"tools": [], "padding": "x" * 100},
                    {"tools": [], "padding": "Я" * 40}]
        for result in fixtures:
            exact = len(_canonical_json(result).encode("utf-8"))
            with self.subTest(bytes=exact):
                catalog(lambda _method, _params: result, max_catalog_bytes=exact)
                with self.assertRaises(McpError) as caught:
                    catalog(lambda _method, _params: result, max_catalog_bytes=exact - 1)
                self.assertEqual(caught.exception.code, "catalog-too-large")
        pages = [{"tools": [], "nextCursor": "second"}, {"tools": [], "padding": "x" * 80}]
        total = sum(len(_canonical_json(page).encode("utf-8")) for page in pages)
        self.assertEqual(catalog(lambda _m, p: pages[bool(p)], max_catalog_bytes=total)["pageCount"], 2)

    def test_decimal_fraction_and_expansion_limits_are_exact(self):
        number = "0." + "1" * 3000
        value = _decode_json(("{\"tools\":[],\"n\":" + number + "}").encode())
        self.assertEqual(value["n"], Decimal(number))
        self.assertEqual(catalog(lambda _method, _params: value)["pageCount"], 1)
        for raw in (b'{"n":1e1000000}', b'{"n":0.' + b"1" * 4095 + b"}"):
            with self.subTest(length=len(raw)), self.assertRaises(McpError) as caught:
                _decode_json(raw)
            self.assertEqual(caught.exception.code, "invalid-json")
        for value in ("1e4095", "-1e4094", "1e-4094"):
            with self.subTest(value=value):
                self.assertLessEqual(len(_canonical_json(Decimal(value))), 4096)
                _decode_json(("{\"n\":" + value + "}").encode())
        for value in ("1e4096", "-1e4095", "1e-4095"):
            with self.subTest(value=value), self.assertRaises(McpError):
                _decode_json(("{\"n\":" + value + "}").encode())
        self.assertEqual(_canonical_json({"tools": [], "n": Decimal("1.2300")}).encode("utf-8"),
                         b'{"n":1.23,"tools":[]}')
        with self.assertRaises(McpError) as caught:
            catalog(lambda _method, _params: {"tools": [], "number": Decimal("1e1000000")})
        self.assertEqual(caught.exception.code, "invalid-tools-list-json")


class StreamableHttpTests(unittest.TestCase):
    def test_json_response_checks_id_and_decodes_decimal_without_float(self):
        with LocalMcpServer() as server:
            result = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
        self.assertEqual(result["numericExample"], Decimal("12.5"))

        with LocalMcpServer(mode="wrong-id") as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION)
            with self.assertRaises(McpError) as caught:
                transport.tools_list()
        self.assertEqual(caught.exception.code, "response-id-mismatch")

        with LocalMcpServer(mode="duplicate-json-key") as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION)
            with self.assertRaises(McpError) as caught:
                transport.tools_list()
        self.assertEqual(caught.exception.code, "invalid-json")

        with LocalMcpServer(mode="missing-result-type") as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION)
            with self.assertRaises(McpError) as caught:
                transport.tools_list()
        self.assertEqual(caught.exception.code, "incomplete-tools-list-result")

    def test_sse_notifications_then_final_response_and_termination(self):
        with LocalMcpServer(mode="sse") as server:
            result = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
        self.assertEqual(len(result["tools"]), 1)

        with LocalMcpServer(mode="sse-no-final") as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION)
            with self.assertRaises(McpError) as caught:
                transport.tools_list()
        self.assertEqual(caught.exception.code, "sse-ended-without-response")

    def test_access_denial_size_deadline_and_redirect_do_not_retry_post(self):
        cases = [
            ("denied", 1024, 1, "access-denied", 5.0),
            ("oversized", 128, 1, "response-too-large", 5.0),
            ("http-error", 1024, 1, "http-status", 5.0),
            ("redirect", 1024, 1, "redirect-denied", 5.0),
            ("timeout", 1024, 1, "deadline-exceeded", 0.05),
        ]
        for mode, response_limit, expected_count, expected_code, timeout in cases:
            with self.subTest(mode=mode), LocalMcpServer(mode=mode) as server:
                transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                                            timeout_seconds=timeout, max_response_bytes=response_limit)
                with self.assertRaises(McpError) as caught:
                    transport.tools_list()
                self.assertEqual(caught.exception.code, expected_code)
                self.assertEqual(len(server.requests), expected_count)
                self.assertNotIn("SENSITIVE_REVIEW_SENTINEL", str(caught.exception))

    def test_remote_plain_http_and_non_discovery_methods_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "loopback"):
            StreamableHttp("http://example.test/mcp", protocol_version=PROTOCOL_VERSION)
        with LocalMcpServer() as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION)
            with self.assertRaises(McpError) as caught:
                transport._request("tools/call", {"name":"fixture.write", "arguments":{}})
        self.assertEqual(caught.exception.code, "method-not-allowed")
        self.assertEqual(server.requests, [])

    def test_protocol_version_must_be_explicit_and_supported(self):
        with self.assertRaisesRegex(ValueError, "unsupported MCP protocol version"):
            StreamableHttp("https://example.test/mcp", protocol_version="2025-11-25")

    def test_absolute_deadline_covers_trickling_headers_body_and_chunked_framing(self):
        for mode in ("slow-headers", "slow-body", "slow-chunked"):
            with self.subTest(mode=mode), LocalMcpServer(mode=mode) as server:
                transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                                           timeout_seconds=0.06)
                started = time.monotonic()
                with self.assertRaises(McpError) as caught:
                    transport.tools_list()
                elapsed = time.monotonic() - started
                self.assertEqual(caught.exception.code, "deadline-exceeded")
                self.assertLess(elapsed, 0.15)
                self.assertEqual(len(server.requests), 1)

    def test_slow_header_timeout_closes_owned_socket_before_fixture_cleanup(self):
        sockets = []
        real_connect = mcp_module._connect_ex

        def capture_socket(sock, address):
            sockets.append(sock)
            return real_connect(sock, address)

        with LocalMcpServer(mode="slow-headers") as server, \
             patch("adapters.tinvest.mcp._connect_ex", side_effect=capture_socket):
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                               timeout_seconds=0.06).tools_list()
            self.assertEqual(caught.exception.code, "deadline-exceeded")
            self.assertEqual(len(server.requests), 1)
            self.assertEqual(len(sockets), 1)
            self.assertEqual(sockets[0].fileno(), -1)

    def test_streaming_sse_returns_at_final_event_before_eof(self):
        with LocalMcpServer(mode="open-sse") as server:
            transport = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                                       timeout_seconds=0.08)
            started = time.monotonic()
            result = transport.tools_list()
            self.assertLess(time.monotonic() - started, 0.15)
        self.assertEqual(result["resultType"], "complete")
        self.assertEqual(len(server.requests), 1)

        with LocalMcpServer(mode="sse-two-final") as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
        self.assertEqual(caught.exception.code, "multiple-sse-responses")

        with LocalMcpServer(mode="sse-cr-only") as server:
            result = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                                    timeout_seconds=0.15).tools_list()
        self.assertEqual(result["resultType"], "complete")

        with LocalMcpServer(mode="sse-single-cr") as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                               timeout_seconds=0.5).tools_list()
        self.assertEqual(caught.exception.code, "sse-ended-without-response")

    def test_sse_checks_all_already_buffered_body_bytes_without_more_reads(self):
        response = {"jsonrpc": "2.0", "id": 1,
                    "result": {"resultType": "complete", "tools": []}}
        event = b"data: " + _canonical_json(response).encode("utf-8") + b"\r\r"

        def chunk(payload: bytes) -> bytes:
            return f"{len(payload):x}\r\n".encode("ascii") + payload + b"\r\n"

        def read_buffered(payload: bytes, framing: str, expected_length: int | None = None,
                          cap: int = 1_048_576):
            reader = mcp_module._SocketReader(None, None, time.monotonic() + 2)
            reader.buffer.extend(payload)
            transport = StreamableHttp("http://127.0.0.1", protocol_version=PROTOCOL_VERSION,
                                       max_response_bytes=cap)
            with patch("adapters.tinvest.mcp._recv_some",
                       side_effect=AssertionError("buffer drain attempted a network read")):
                result = transport._read_sse_body(reader, framing, expected_length, 1)
            return result, bytes(reader.buffer)

        prefix = b":" + b"x" * (8188 - len(event) - 3) + b"\r\r"
        first_near_buffer_edge = prefix + event
        duplicates = [
            ("same-chunk", chunk(event + event) + b"0\r\n\r\n", "chunked", None),
            ("neighbor-chunks", chunk(event) + chunk(event) + b"0\r\n\r\n", "chunked", None),
            ("second-response-split-across-chunks",
             chunk(event) + chunk(event[:17]) + chunk(event[17:]) + b"0\r\n\r\n",
             "chunked", None),
            ("partial-second-chunk", chunk(event)
             + f"{len(event) + 5:x}\r\n".encode("ascii") + event, "chunked", None),
            ("length-over-8192", first_near_buffer_edge + event,
             "length", len(first_near_buffer_edge + event)),
            ("close-over-8192", first_near_buffer_edge + event, "close", None),
        ]
        for label, payload, framing, declared in duplicates:
            with self.subTest(case=label):
                reader = mcp_module._SocketReader(None, None, time.monotonic() + 2)
                reader.buffer.extend(payload)
                transport = StreamableHttp("http://127.0.0.1", protocol_version=PROTOCOL_VERSION)
                with patch("adapters.tinvest.mcp._recv_some",
                           side_effect=AssertionError("duplicate check attempted a network read")):
                    with self.assertRaises(McpError) as caught:
                        transport._read_sse_body(reader, framing, declared, 1)
                self.assertEqual(caught.exception.code, "multiple-sse-responses")

        positive = [
            (f"{len(event):x}\r\n".encode("ascii") + event + b"\r", "chunked", None),
            (chunk(event) + b"4", "chunked", None),
            (chunk(event) + f"{len(event):x}\r\n".encode("ascii") + event[:5],
             "chunked", None),
            (chunk(event) + b"0\r\nX-Trace: done\r\n\r\n", "chunked", None),
            (event + b"data: {\"jsonrpc\"", "length", len(event) + len(b"data: {\"jsonrpc\"")),
            (event + b"data: {\"jsonrpc\"", "close", None),
        ]
        for payload, framing, declared in positive:
            with self.subTest(prefix=payload[-12:], framing=framing):
                result, _buffered = read_buffered(payload, framing, declared)
                self.assertEqual(result["resultType"], "complete")

        valid_size_prefixes = [(b"0", len(event)), (b"0" * 16, len(event)),
                               (b"1", len(event) + 1), (b"4", len(event) + 4),
                               (b"0004", len(event) + 4)]
        for size_prefix, cap in valid_size_prefixes:
            with self.subTest(size_prefix=size_prefix, remaining=cap - len(event)):
                result, _buffered = read_buffered(chunk(event) + size_prefix,
                                                  "chunked", cap=cap)
                self.assertEqual(result["resultType"], "complete")

        invalid_size_prefixes = [(b"1000000", 1_048_576),
                                 (b"1000000\r", 1_048_576),
                                 (b"1000000;extension", 1_048_576),
                                 (b"1", len(event))]
        for size_prefix, cap in invalid_size_prefixes:
            reader = mcp_module._SocketReader(None, None, time.monotonic() + 2)
            reader.buffer.extend(chunk(event) + size_prefix)
            transport = StreamableHttp("http://127.0.0.1", protocol_version=PROTOCOL_VERSION,
                                       max_response_bytes=cap)
            with self.subTest(oversized_prefix=size_prefix, remaining=cap - len(event)), \
                 patch("adapters.tinvest.mcp._recv_some",
                       side_effect=AssertionError("size overflow check attempted a network read")):
                with self.assertRaises(McpError) as caught:
                    transport._read_sse_body(reader, "chunked", None, 1)
                self.assertEqual(caught.exception.code, "response-too-large")

        for suffix in (b"x", b"\rX", b"0\r\nContent-Length:"):
            payload = chunk(event) + suffix
            reader = mcp_module._SocketReader(None, None, time.monotonic() + 2)
            reader.buffer.extend(payload)
            transport = StreamableHttp("http://127.0.0.1", protocol_version=PROTOCOL_VERSION)
            with self.subTest(bad_chunk_suffix=suffix), \
                 patch("adapters.tinvest.mcp._recv_some",
                       side_effect=AssertionError("invalid framing check attempted a network read")):
                with self.assertRaises(McpError) as caught:
                    transport._read_sse_body(reader, "chunked", None, 1)
                self.assertEqual(caught.exception.code, "invalid-http-framing")

        with LocalMcpServer(
                mode="raw-http", response_body=chunk(event) + chunk(event) + b"0\r\n\r\n",
                raw_http_head=(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                               b"Transfer-Encoding: chunked")) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
            self.assertEqual(caught.exception.code, "multiple-sse-responses")
            self.assertEqual(len(server.requests), 1)

    def test_http_json_requires_complete_content_length_and_chunked_body(self):
        with LocalMcpServer(mode="truncated") as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
        self.assertEqual(caught.exception.code, "incomplete-response")

        with LocalMcpServer(mode="chunked") as server:
            result = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
        self.assertEqual(result["resultType"], "complete")
        with LocalMcpServer(mode="chunked-truncated") as server:
            with self.assertRaises(McpError):
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
        for mode in ("chunked-zero-cr", "chunked-zero-line", "chunked-trailer-open"):
            with self.subTest(mode=mode), LocalMcpServer(mode=mode) as server:
                with self.assertRaises(McpError):
                    StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()

    def test_http_numeric_framing_is_bounded_before_conversion(self):
        body = b'{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","tools":[]}}'

        oversized_head = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                          + b"9" * 5000)
        with LocalMcpServer(mode="raw-http", response_body=body,
                            raw_http_head=oversized_head) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
            self.assertEqual(caught.exception.code, "response-too-large")
            self.assertEqual(len(server.requests), 1)

        length = str(len(body)).encode("ascii")
        leading_zero_head = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                            + b"0" * 5000 + length)
        with LocalMcpServer(mode="raw-http", response_body=body,
                            raw_http_head=leading_zero_head) as server:
            result = StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                                    max_response_bytes=len(body)).tools_list()
        self.assertEqual(result["resultType"], "complete")

        with LocalMcpServer(mode="raw-http", response_body=body,
                            raw_http_head=leading_zero_head) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                               max_response_bytes=len(body) - 1).tools_list()
            self.assertEqual(caught.exception.code, "response-too-large")

        over_header_cap = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                           + b"0" * 66000 + length)
        with LocalMcpServer(mode="raw-http", response_body=body,
                            raw_http_head=over_header_cap) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                               max_response_bytes=len(body)).tools_list()
            self.assertEqual(caught.exception.code, "invalid-http-framing")

        for value in (b"", b"+" + length, b"-" + length, length[:1] + b" " + length[1:],
                      length + b", " + length, "١".encode("utf-8")):
            head = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                    + value)
            with self.subTest(content_length=value), LocalMcpServer(
                    mode="raw-http", response_body=body, raw_http_head=head) as server:
                with self.assertRaises(McpError) as caught:
                    StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
                self.assertEqual(caught.exception.code, "invalid-content-length")

        duplicate_length_head = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                 + b"Content-Length: " + length + b"\r\nContent-Length: " + length)
        with LocalMcpServer(mode="raw-http", response_body=body,
                            raw_http_head=duplicate_length_head) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
            self.assertEqual(caught.exception.code, "invalid-http-framing")

        zero_length_head = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                            + b"0" * 5000)
        with LocalMcpServer(mode="raw-http", response_body=b"", raw_http_head=zero_length_head) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
            self.assertEqual(caught.exception.code, "invalid-json")

        for status in (b"+200", b"0200", b"2000", b"9" * 5000):
            head = (b"HTTP/1.1 " + status
                    + b" Error\r\nContent-Type: application/json\r\nContent-Length: " + length)
            with self.subTest(status=status[:12]), LocalMcpServer(
                    mode="raw-http", response_body=body, raw_http_head=head) as server:
                with self.assertRaises(McpError) as caught:
                    StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
                self.assertEqual(caught.exception.code, "invalid-http-headers")

        chunked_head = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked"
        for chunk_line in (b"g", b"10000000000000000", b"f" * 8193):
            with self.subTest(chunk_line=chunk_line[:12]), LocalMcpServer(
                    mode="raw-http", response_body=chunk_line + b"\r\n",
                    raw_http_head=chunked_head) as server:
                with self.assertRaises(McpError) as caught:
                    StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
                self.assertIn(caught.exception.code, ("invalid-http-framing", "response-too-large"))

        with LocalMcpServer(mode="raw-http", response_body=b"81\r\n",
                            raw_http_head=chunked_head) as server:
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                               max_response_bytes=128).tools_list()
            self.assertEqual(caught.exception.code, "response-too-large")

    def test_small_wire_json_depth_and_numeric_expansion_are_safe_errors(self):
        body = (b'{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","tools":[],"x":'
                + b"[" * 65 + b"0" + b"]" * 65 + b"}}")
        cases = [body,
                 b'{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","tools":[],"x":1e1000000000000000000}}',
                 b'{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","tools":[],"x":1' + b"0" * 4096 + b"}}"]
        for raw in cases:
            with self.subTest(size=len(raw)), LocalMcpServer(mode="raw-json", response_body=raw) as server:
                with self.assertRaises(McpError) as caught:
                    StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION).tools_list()
                self.assertEqual(caught.exception.code, "invalid-json")

    def test_hostname_dns_is_owned_and_cancelled_before_any_post(self):
        with LocalMcpServer() as server:
            endpoint = server.endpoint.replace("127.0.0.1", "localhost")
            result = StreamableHttp(endpoint, protocol_version=PROTOCOL_VERSION,
                                    timeout_seconds=3.0).tools_list()
            self.assertEqual(result["resultType"], "complete")
            self.assertEqual(len(server.requests), 1)

        real_popen = subprocess.Popen
        processes = []
        launch_args = []

        def capture_process(*args, **kwargs):
            process = real_popen(*args, **kwargs)
            processes.append(process)
            launch_args.append((args, kwargs))
            return process

        with LocalMcpServer() as server, \
             patch("adapters.tinvest.mcp._RESOLVER_CODE",
                  "import json,sys,time;time.sleep(.35);sys.stdout.buffer.write(json.dumps({'attempt':sys.argv[2],'host':sys.argv[1],'addresses':[[4,'127.0.0.1']]}).encode());sys.stdout.buffer.flush()"), \
             patch("adapters.tinvest.mcp.subprocess.Popen", side_effect=capture_process):
            endpoint = server.endpoint.replace("127.0.0.1", "localhost")
            started = time.monotonic()
            with self.assertRaises(McpError) as caught:
                StreamableHttp(endpoint, protocol_version=PROTOCOL_VERSION,
                               timeout_seconds=0.2).tools_list()
            elapsed = time.monotonic() - started
            self.assertEqual(caught.exception.code, "deadline-exceeded")
            self.assertLess(elapsed, 0.6)
            self.assertEqual(len(processes), 1)
            self.assertIsNotNone(processes[0].pid)
            self.assertIsNotNone(processes[0].poll())
            self.assertTrue(processes[0].stdout.closed)
            args, kwargs = launch_args[0]
            self.assertIn("-I", args[0])
            self.assertIn("-S", args[0])
            self.assertIn("-B", args[0])
            self.assertFalse(kwargs["shell"])
            self.assertEqual(set(kwargs["env"]), {"SystemRoot"})
            self.assertNotIn(str(int(server.endpoint.rsplit(":", 1)[1].split("/", 1)[0])), args[0])
            self.assertEqual(server.requests, [])

    def test_expired_connect_cannot_send_post_after_wait_releases(self):
        saved = []
        entered = threading.Event()
        deadline_observed = []
        release = threading.Event()
        late = []
        real_connect = mcp_module._connect_ex

        def pending_connect(sock, address):
            saved.append((sock, address))
            entered.set()
            return mcp_module.errno.EINPROGRESS

        def wait_until_deadline(_selector, _sock, _events, deadline):
            while time.monotonic() < deadline:
                time.sleep(min(0.001, max(0, deadline - time.monotonic())))
            deadline_observed.append(time.monotonic())
            raise McpError("deadline-exceeded")

        def delayed_completion():
            release.wait(0.5)
            if saved:
                sock, address = saved[0]
                try:
                    late.append(real_connect(sock, address))
                except OSError as exc:
                    late.append(type(exc).__name__)

        late_worker = threading.Thread(target=delayed_completion, daemon=True)
        late_worker.start()
        with LocalMcpServer() as server, \
             patch("adapters.tinvest.mcp._connect_ex", side_effect=pending_connect), \
             patch("adapters.tinvest.mcp._wait_socket", side_effect=wait_until_deadline):
            started = time.monotonic()
            with self.assertRaises(McpError) as caught:
                StreamableHttp(server.endpoint, protocol_version=PROTOCOL_VERSION,
                               timeout_seconds=0.04).tools_list()
            self.assertEqual(caught.exception.code, "deadline-exceeded")
            self.assertLess(time.monotonic() - started, 0.15)
            self.assertTrue(entered.is_set())
            self.assertTrue(deadline_observed)
            self.assertGreaterEqual(deadline_observed[0], started + 0.04)
            self.assertEqual(server.requests, [])
            release.set()
            late_worker.join(0.3)
            self.assertFalse(late_worker.is_alive())
            time.sleep(0.05)
            self.assertEqual(server.requests, [])
            time.sleep(0.08)
            self.assertEqual(server.requests, [])

    def test_resolver_output_is_bound_to_attempt_and_bounded(self):
        outputs = [
            "import json,sys;sys.stdout.write(json.dumps({'attempt':'stale','host':sys.argv[1],'addresses':[[4,'127.0.0.1']]}))",
            "import sys;sys.stdout.write('x'*1025)",
            "import json,sys;sys.stdout.write(json.dumps({'attempt':sys.argv[2],'host':sys.argv[1],'addresses':[[4,'not-an-ip']]}))",
            "import sys;sys.exit(2)",
        ]
        for program in outputs:
            with self.subTest(program=program), LocalMcpServer() as server, \
                 patch("adapters.tinvest.mcp._RESOLVER_CODE", program):
                endpoint = server.endpoint.replace("127.0.0.1", "localhost")
                with self.assertRaises(McpError) as caught:
                    StreamableHttp(endpoint, protocol_version=PROTOCOL_VERSION,
                                   timeout_seconds=2.0).tools_list()
                self.assertEqual(caught.exception.code, "host-resolution-failed")
                self.assertEqual(server.requests, [])

    def test_https_hostname_verification_precedes_http_post(self):
        with tempfile.TemporaryDirectory() as directory:
            cert_path = Path(directory) / "fixture-cert.pem"
            key_path = Path(directory) / "fixture-key.pem"
            cert_path.write_text(_TEST_TLS_CERT, encoding="ascii")
            key_path.write_text(_TEST_TLS_KEY, encoding="ascii")
            with LocalMcpServer(tls_certificate=str(cert_path), tls_key=str(key_path)) as server:
                trusted = ssl.create_default_context(cadata=_TEST_TLS_CERT)
                endpoint = server.endpoint.replace("http://127.0.0.1", "https://localhost")
                with patch("adapters.tinvest.mcp.ssl.create_default_context", return_value=trusted):
                    result = StreamableHttp(endpoint, protocol_version=PROTOCOL_VERSION,
                                            timeout_seconds=3.0).tools_list()
                self.assertEqual(result["resultType"], "complete")
                self.assertEqual(len(server.requests), 1)

                wrong_host = server.endpoint.replace("http://", "https://")
                with patch("adapters.tinvest.mcp.ssl.create_default_context", return_value=trusted):
                    with self.assertRaises(McpError):
                        StreamableHttp(wrong_host, protocol_version=PROTOCOL_VERSION,
                                       timeout_seconds=1.0).tools_list()
                self.assertEqual(len(server.requests), 1)

                with self.assertRaises(McpError):
                    StreamableHttp(endpoint, protocol_version=PROTOCOL_VERSION,
                                   timeout_seconds=1.0).tools_list()
                self.assertEqual(len(server.requests), 1)


if __name__ == "__main__":
    unittest.main()
