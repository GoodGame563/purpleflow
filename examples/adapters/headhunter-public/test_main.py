"""Local-only contract probes. No HH GET, account, model, or native owner is used."""

import datetime as dt
import http.client
import http.server
import importlib.util
import io
import json
import pathlib
import subprocess
import sys
import threading
import unittest
import urllib.error
import urllib.parse
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("hh_public", HERE / "main.py")
hh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hh)
NOW = dt.datetime(2026, 12, 6, 12, 3, 11, tzinfo=dt.timezone.utc)


def vacancy(vacancy_id="101", description="<p>Build <b>Python</b> tools.</p>"):
    return {
        "id": vacancy_id, "name": "Engineer", "employer": {"name": "Example"},
        "area": {"name": "Remote"}, "employment": {"name": "Full time"},
        "alternate_url": "https://hh.ru/vacancy/" + vacancy_id,
        "snippet": {"requirement": "<highlighttext>Python</highlighttext>", "responsibility": "Build tools"},
        "description": description, "contacts": {"email": "not-imported@example.invalid"},
    }


def listing(page=0, pages=1, found=1, items=None, per_page=100):
    if items is None:
        count = min(per_page, max(0, found - page * per_page))
        items = [vacancy(str(101 + page * per_page + index)) for index in range(count)]
    return {"page": page, "pages": pages, "found": found, "per_page": per_page, "items": items}


def search_input(**extra):
    result = {"text": "Python", "per_page": 100, "date_from": "2026-12-01T10:02:13Z", "firstPageOfPass": True}
    result.update(extra)
    return result


def request(operation="search", method="execute", input_value=None):
    return {
        "protocol": 1, "method": method, "key": "test-key", "operation": operation,
        "connectionId": "c233b406-c8ee-4f2e-8e5e-2b18c207166a", "destination": hh.ORIGIN,
        "config": {"projectContact": hh.CONTACT}, "input": input_value or search_input(), "secrets": {},
    }


class Response(io.BytesIO):
    def __init__(self, value, url, status=200):
        super().__init__(value if isinstance(value, bytes) else json.dumps(value).encode("utf-8"))
        self.url = url
        self.status = status

    def geturl(self):
        return self.url


class Opener:
    def __init__(self, *values):
        self.values = list(values)
        self.requests = []

    def open(self, req, timeout):
        self.requests.append(req)
        if not self.values:
            raise AssertionError("Unexpected HTTP request")
        value = self.values.pop(0)
        if isinstance(value, BaseException):
            raise value
        return Response(value, req.full_url)


class PackageTests(unittest.TestCase):
    def error(self, code, call):
        with self.assertRaises(hh.HHError) as raised:
            call()
        self.assertEqual(raised.exception.code, code)
        return raised.exception

    def execute(self, req, opener):
        stdout, stderr = io.StringIO(), io.StringIO()
        code = hh.run(io.StringIO(json.dumps(req)), stdout, stderr, opener, connection_probe=lambda: None, now=NOW)
        self.assertEqual(code, 0)
        return json.loads(stdout.getvalue()), stderr.getvalue()

    def test_revision_and_projection_have_only_stable_meaningful_fields(self):
        raw = vacancy()
        first = hh.normalize(raw, "full-detail")
        changed_order = dict(reversed(list(raw.items())))
        changed_order.update(fetched_at="later", salary={"from": 100}, contacts={"secret": "ignored"})
        self.assertEqual(first, hh.normalize(changed_order, "full-detail"))
        changed = vacancy(description="Different work")
        self.assertNotEqual(first["revision"], hh.normalize(changed, "full-detail")["revision"])
        self.assertNotEqual(first["revision"], hh.normalize(raw, "search-snippet")["revision"])
        self.assertEqual(set(first["fields"]), {"title", "company", "location", "employment", "text", "url"})
        self.assertNotIn("not-imported", json.dumps(first))

    def test_html_unicode_and_unknown_optional_strings(self):
        self.assertEqual(hh.plain("<p>Cafe\u0301&nbsp;<script>hidden</script><style>secret</style>x</p>"), "Café x")
        raw = vacancy()
        raw.update(employer=None, employment=None)
        item = hh.normalize(raw, "full-detail")
        self.assertEqual(item["fields"]["company"], "")
        self.assertEqual(item["fields"]["employment"], "")
        self.assertNotIn("<", item["fields"]["text"])

    def test_get_checks_exact_id_and_never_uses_card_url(self):
        bad = vacancy("102")
        self.error("HH_SCHEMA", lambda: hh.get_vacancy(hh.Client(Opener(bad)), {"id": "101", "firstPageOfPass": True}))
        bad = vacancy()
        bad["alternate_url"] = "https://other.invalid/vacancy/101"
        self.error("HH_SCHEMA", lambda: hh.normalize(bad, "full-detail"))
        self.error("HH_BAD_REQUEST", lambda: hh.get_vacancy(hh.Client(Opener()), {"id": "../other", "firstPageOfPass": True}))

    def test_search_restart_page_cursor_watermark_terminal_and_new_pass(self):
        opener = Opener(listing(pages=2, found=101), listing(page=1, pages=2, found=101, items=[vacancy("201")]), listing(items=[], found=0, pages=0))
        initial = search_input()
        first = hh.search(hh.Client(opener), initial, NOW)
        saved = json.loads(first["next"])
        self.assertEqual(saved["from"], "2026-12-01T10:00:00Z")
        self.assertEqual(saved["to"], "2026-12-06T12:00:00Z")
        second = hh.search(hh.Client(opener), search_input(cursor=first["next"], firstPageOfPass=False), NOW + dt.timedelta(hours=1))
        self.assertEqual(json.loads(second["next"])["to"], saved["to"], "restart keeps the closed window")
        terminal = hh.search(hh.Client(opener), search_input(cursor=second["next"], firstPageOfPass=False), NOW)
        self.assertEqual(terminal, {"items": [], "coverage": "partial"})
        self.assertEqual(len(opener.requests), 2)
        new_pass = hh.search(hh.Client(opener), search_input(cursor=second["next"]), NOW)
        next_checkpoint = json.loads(new_pass["next"])
        self.assertEqual(next_checkpoint["from"], "2026-12-06T11:55:00Z")
        self.assertEqual(next_checkpoint["cycle"], 1)
        self.assertNotEqual(second["next"], new_pass["next"])
        self.assertIn("next", new_pass, "empty new scan saves watermark before terminal")
        self.assertEqual(len(opener.requests), 3)

    def test_cursor_is_bound_to_filters_and_pass_boundary(self):
        first = hh.search(hh.Client(Opener(listing(pages=2, found=101))), search_input(), NOW)
        self.error("HH_BAD_REQUEST", lambda: hh.search(hh.Client(Opener()), search_input(cursor=first["next"], text="Other", firstPageOfPass=False), NOW))
        self.error("HH_BAD_REQUEST", lambda: hh.search(hh.Client(Opener()), search_input(cursor=first["next"]), NOW))
        self.error("HH_BAD_REQUEST", lambda: hh.validate_input("search", search_input(firstPageOfPass=False)))
        self.error("HH_BAD_REQUEST", lambda: hh.validate_input("search", search_input(per_page=101)))

    def test_truncation_stays_partial_and_cannot_advance_terminal_watermark(self):
        responses = [listing(page=i, pages=20, found=2501) for i in range(20)]
        opener = Opener(*responses)
        value = search_input()
        for _ in range(20):
            result = hh.search(hh.Client(opener), value, NOW)
            self.assertEqual(result["coverage"], "partial")
            value = search_input(cursor=result["next"], firstPageOfPass=False)
        self.assertEqual(json.loads(result["next"])["phase"], "blocked")
        self.error("HH_LIMIT", lambda: hh.search(hh.Client(opener), value, NOW))
        self.error("HH_LIMIT", lambda: hh.search(hh.Client(opener), {**value, "firstPageOfPass": True}, NOW))
        self.assertEqual(len(opener.requests), 20)

    def test_prior_truncation_is_not_erased_by_a_later_shrinking_result(self):
        opener = Opener(listing(pages=20, found=2501), listing(page=1, pages=2, found=101, items=[vacancy("201")]))
        first = hh.search(hh.Client(opener), search_input(), NOW)
        second = hh.search(hh.Client(opener), search_input(cursor=first["next"], firstPageOfPass=False), NOW)
        self.assertEqual(json.loads(second["next"])["phase"], "blocked")

    def test_get_watermark_replays_terminal_but_new_pass_fetches(self):
        opener = Opener(vacancy(), vacancy())
        initial = {"id": "101", "firstPageOfPass": True}
        first = hh.get_vacancy(hh.Client(opener), initial)
        self.assertNotIn("next", hh.get_vacancy(hh.Client(opener), {**initial, "cursor": first["next"], "firstPageOfPass": False}))
        second = hh.get_vacancy(hh.Client(opener), {**initial, "cursor": first["next"]})
        self.assertEqual(first["items"], second["items"])
        self.assertNotEqual(first["next"], second["next"])
        self.assertEqual(len(opener.requests), 2)

    def test_r2_inconsistent_metadata_never_issues_watermark_and_valid_live_slices_work(self):
        for body in [
            listing(found=1, pages=1, per_page=2, items=[]),
            listing(found=5, pages=1, per_page=2, items=[vacancy()]),
            listing(found=5, pages=3, per_page=2, items=[vacancy()]),
            listing(found=0, pages=2, per_page=2, items=[]),
        ]:
            opener = Opener(body)
            reply, diagnostic = self.execute(request(input_value=search_input(per_page=2)), opener)
            self.assertEqual(reply["state"], "rejected")
            self.assertNotIn("output", reply, "no new cursor or terminal may escape a rejected slice")
            self.assertIn("HH_SCHEMA", diagnostic)
            self.assertEqual(len(opener.requests), 1)
        # Metadata is checked within each response; a smaller later consistent
        # live snapshot is allowed, without treating earlier counts as immutable.
        opener = Opener(listing(found=5, pages=3, per_page=2), listing(page=1, found=3, pages=2, per_page=2))
        first = hh.search(hh.Client(opener), search_input(per_page=2), NOW)
        second = hh.search(hh.Client(opener), search_input(per_page=2, cursor=first["next"], firstPageOfPass=False), NOW)
        self.assertEqual(json.loads(second["next"])["phase"], "watermark")
        self.assertEqual(len(second["items"]), 1)
        empty = hh.search(hh.Client(Opener(listing(found=0, pages=0, items=[]))), search_input(), NOW)
        self.assertEqual(json.loads(empty["next"])["phase"], "watermark")

    def test_r2_closed_window_bounds_and_canonical_rounding_are_checked_before_http(self):
        value = search_input(date_to="2026-12-05T10:03:00Z", per_page=2)
        first = hh.search(hh.Client(Opener(listing(found=3, pages=2, per_page=2))), value, NOW)
        original = json.loads(first["next"])
        alterations = [
            {"to": "2026-12-06T10:00:00Z"},  # beyond explicit bound but before now
            {"to": "2026-12-04T10:00:00Z"},  # cannot shrink the saved explicit bound either
            {"to": "2026-12-05T10:01:00Z"},
            {"to": "2026-12-05T10:00:01Z"},
            {"to": "2026-12-05T10:00:00+00:00"},
            {"from": "2026-11-30T10:00:00Z"},  # before requested lower bound
            {"from": "2026-12-01T10:01:00Z"},
            {"from": "2026-12-01T10:00:00+00:00"},
            {"from": "2026-12-01T10:05:00Z"},  # cycle zero begins at base_from
            {"from": original["to"]},
        ]
        for change in alterations:
            opener = Opener()
            corrupted = hh.canonical({**original, **change})
            self.error("HH_BAD_REQUEST", lambda: hh.search(hh.Client(opener), {**value, "cursor": corrupted, "firstPageOfPass": False}, NOW))
            self.assertEqual(len(opener.requests), 0)
        # A dynamic window may keep its earlier end across a restart, but not a
        # future or non-rounded end. Neither case may reach HTTP.
        dynamic = hh.search(hh.Client(Opener(listing(found=3, pages=2, per_page=2))), search_input(per_page=2), NOW)
        saved = json.loads(dynamic["next"])
        for change in [{"to": "2026-12-06T12:05:00Z"}, {"to": "2026-12-06T12:00:01Z"}]:
            opener = Opener()
            self.error("HH_BAD_REQUEST", lambda: hh.search(hh.Client(opener), search_input(per_page=2, cursor=hh.canonical({**saved, **change}), firstPageOfPass=False), NOW))
            self.assertEqual(opener.requests, [])
        opener = Opener(listing(page=1, found=3, pages=2, per_page=2))
        continued = hh.search(hh.Client(opener), search_input(per_page=2, cursor=dynamic["next"], firstPageOfPass=False), NOW + dt.timedelta(hours=1))
        self.assertEqual(json.loads(continued["next"])["to"], saved["to"])

    def test_captcha_access_rate_not_found_and_schema_stop_without_success(self):
        cases = [(403, b'{"errors":[{"value":"captcha_required"}]}', "HH_CAPTCHA"), (403, b'{}', "HH_ACCESS"), (429, b'private response must not leak', "HH_LIMIT"), (404, b'{}', "HH_NOT_FOUND"), (400, b'{}', "HH_BAD_REQUEST"), (503, b'{}', "HH_UNAVAILABLE")]
        for status, body, expected in cases:
            error = urllib.error.HTTPError(hh.ORIGIN, status, "redacted", {"Retry-After": "120"}, io.BytesIO(body))
            opener = Opener(error)
            reply, stderr = self.execute(request(), opener)
            self.assertEqual(reply["state"], "rejected")
            self.assertEqual(set(reply), {"protocol", "method", "key", "operation", "state"})
            self.assertIn(expected, stderr)
            self.assertNotIn("private response", stderr)
            self.assertEqual(len(opener.requests), 1)
        reply, stderr = self.execute(request(), Opener({"errors": [{"value": "captcha_required"}]}))
        self.assertEqual(reply["state"], "rejected")
        self.assertIn("HH_CAPTCHA", stderr)
        reply, stderr = self.execute(request(), Opener({"items": "bad"}))
        self.assertEqual(reply["state"], "rejected")
        self.assertIn("HH_SCHEMA", stderr)

    def test_redirect_proxy_cookies_and_authorization_are_not_accepted(self):
        with mock.patch("urllib.request.getproxies", side_effect=AssertionError("environment proxy inspected")):
            hh.make_opener()
        self.error("HH_REDIRECT", lambda: hh.NoRedirect().redirect_request(None, None, 302, "", {}, "https://other.invalid"))
        opener = Opener(listing())
        hh.search(hh.Client(opener), search_input(), NOW)
        req = opener.requests[0]
        self.assertTrue(req.full_url.startswith(hh.ORIGIN + "/vacancies?"))
        self.assertEqual(req.get_method(), "GET")
        self.assertEqual({key.lower() for key in req.headers}, {"user-agent", "accept"})
        self.assertEqual(req.get_header("User-agent"), hh.USER_AGENT)

    def test_preflight_validates_contact_and_connection_without_http(self):
        req = request(method="preflight")
        result, stderr = self.execute(req, Opener())
        self.assertEqual(result["checked"], ["runtime", "config", "connection"])
        self.assertEqual(stderr, "")
        req["config"]["projectContact"] = "invented@example.invalid"
        result, stderr = self.execute(req, Opener())
        self.assertEqual(result["state"], "unavailable")
        self.assertIn("HH_BAD_REQUEST", stderr)

    def test_limit_http_date_and_body_bounds_are_safe_and_not_retried(self):
        error = urllib.error.HTTPError(hh.ORIGIN, 429, "redacted", {"Retry-After": "Sun, 06 Dec 2026 12:10:00 GMT"}, io.BytesIO(b"never log me"))
        reply, diagnostic = self.execute(request(), Opener(error))
        self.assertEqual(reply["state"], "rejected")
        self.assertIn("retry_after_at=2026-12-06T12:10:00Z", diagnostic)
        self.assertNotIn("never log me", diagnostic)
        oversized = Opener(b"x" * (hh.MAX_BYTES + 1))
        reply, diagnostic = self.execute(request(), oversized)
        self.assertEqual(reply["state"], "rejected")
        self.assertIn("HH_SCHEMA", diagnostic)
        self.assertEqual(len(oversized.requests), 1)
        self.error("HH_SCHEMA", lambda: hh.parse_json('{"id":"101","id":"102"}'))
        # Core's output bound must be checked before anything is written to stdout.
        long_detail = {"id": "101", "name": "E", "description": "x" * (hh.MAX_BYTES - 80)}
        self.assertLess(len(json.dumps(long_detail).encode("utf-8")), hh.MAX_BYTES)
        reply, diagnostic = self.execute(request("get", input_value={"id": "101", "firstPageOfPass": True}), Opener(long_detail))
        self.assertEqual(reply["state"], "rejected")
        self.assertIn("HH_SCHEMA", diagnostic)

    def test_actual_production_redirect_handler_stops_a_local_redirect(self):
        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/must-not-follow")
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            address = "http://127.0.0.1:" + str(server.server_address[1]) + "/redirect"
            self.error("HH_REDIRECT", lambda: hh.make_opener().open(address, timeout=3))
            self.assertEqual(seen, ["/redirect"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def test_local_http_fixture_exercises_fixed_route_headers_and_filters(self):
        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, dict(self.headers)))
                body = json.dumps(listing()).encode("utf-8")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        class LocalOpener:
            def open(self, req, timeout):
                connection = http.client.HTTPConnection(*server.server_address, timeout=timeout)
                try:
                    url = urllib.parse.urlsplit(req.full_url)
                    connection.request("GET", url.path + "?" + url.query, headers=req.headers)
                    response = connection.getresponse()
                    return Response(response.read(), req.full_url, response.status)
                finally:
                    connection.close()

        try:
            output = hh.search(hh.Client(LocalOpener()), search_input(area="1"), NOW)
            self.assertEqual(len(output["items"]), 1)
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(seen[0][0]).query)
            self.assertEqual(query["area"], ["1"])
            self.assertEqual(query["page"], ["0"])
            self.assertNotIn("Authorization", seen[0][1])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def test_production_cli_handler_in_a_real_python_process_with_mock_opener(self):
        driver = "import runpy,sys,io,json; m=runpy.run_path(sys.argv[1]); "
        driver += "class_source='class O:\\n def open(self,r,timeout):\\n  b=io.BytesIO(json.dumps({\\\"id\\\":\\\"101\\\",\\\"name\\\":\\\"Engineer\\\",\\\"description\\\":\\\"Work\\\"}).encode()); b.status=200; b.geturl=lambda:r.full_url; return b'; exec(class_source); "
        driver += "raise SystemExit(m['run'](sys.stdin,sys.stdout,sys.stderr,opener=O(),connection_probe=lambda:None))"
        result = subprocess.run([sys.executable, "-I", "-c", driver, str(HERE / "main.py")], input=json.dumps(request("get", input_value={"id": "101", "firstPageOfPass": True})), text=True, capture_output=True, timeout=10, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)
        reply = json.loads(result.stdout)
        self.assertEqual(reply["state"], "succeeded")
        self.assertEqual(reply["output"]["items"][0]["id"], "101")
        self.assertEqual(result.stderr, "")


if __name__ == "__main__":
    unittest.main()
