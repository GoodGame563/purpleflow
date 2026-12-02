import unittest
from decimal import Decimal

from adapters.tinvest.mcp import McpError, PROTOCOL_VERSION, StreamableHttp, catalog
from server import LocalMcpServer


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


if __name__ == "__main__":
    unittest.main()
