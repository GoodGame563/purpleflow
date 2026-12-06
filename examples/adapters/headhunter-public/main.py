"""Anonymous HH public reads. No account identity, authentication or write operations."""

import datetime as dt
import email.utils
import hashlib
import html.parser
import json
import re
import socket
import ssl
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

ORIGIN = "https://api.hh.ru"
CONTACT = "https://github.com/GoodGame563/purpleflow"
USER_AGENT = "Harness-HHPublic/1.0.0 (+" + CONTACT + ")"
MAX_BYTES = 1024 * 1024
ROUNDING = 300
UTC = dt.timezone.utc


class HHError(Exception):
    def __init__(self, code, detail=""):
        super().__init__(code)
        self.code = code
        self.detail = detail


def fail(code="HH_SCHEMA", detail=""):
    raise HHError(code, detail)


def exact(value, required, optional=()):
    if not isinstance(value, dict):
        fail()
    keys = set(value)
    if not set(required) <= keys or not keys <= set(required) | set(optional):
        fail()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            fail()
        result[key] = value
    return result


def parse_json(raw):
    try:
        return json.loads(raw, object_pairs_hook=unique, parse_constant=lambda _: fail())
    except (ValueError, UnicodeError, RecursionError):
        fail()


def integer(value, low=0, high=2**31 - 1, code="HH_SCHEMA"):
    if type(value) is not int or not low <= value <= high:
        fail(code)
    return value


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", value):
        fail("HH_BAD_REQUEST")
    return value


class PlainText(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.hidden = []

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "template"):
            self.hidden.append(tag)
        if not self.hidden:
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if self.hidden and tag == self.hidden[-1]:
            self.hidden.pop()
        if not self.hidden:
            self.parts.append(" ")

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def plain(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        fail()
    parser = PlainText()
    parser.feed(value)
    parser.close()
    return unicodedata.normalize("NFC", re.sub(r"\s+", " ", "".join(parser.parts)).strip())


def named(value):
    if value is None:
        return ""
    if not isinstance(value, dict) or not isinstance(value.get("name"), str):
        fail()
    return plain(value["name"])


def normalize(raw, projection, expected_id=None):
    if not isinstance(raw, dict):
        fail()
    vacancy_id = raw.get("id")
    if not isinstance(vacancy_id, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", vacancy_id):
        fail()
    if expected_id is not None and vacancy_id != expected_id:
        fail("HH_SCHEMA")
    title = plain(raw.get("name"))
    if not title:
        fail()
    public_url = "https://hh.ru/vacancy/" + vacancy_id
    if raw.get("alternate_url") not in (None, public_url):
        fail()
    if projection == "search-snippet":
        snippet = raw.get("snippet")
        if not isinstance(snippet, dict):
            fail()
        text = plain(snippet.get("requirement")) + " " + plain(snippet.get("responsibility"))
        text = text.strip()
    else:
        if not isinstance(raw.get("description"), str):
            fail()
        text = plain(raw["description"])
    fields = {
        "title": title, "company": named(raw.get("employer")),
        "location": named(raw.get("area")), "employment": named(raw.get("employment")),
        "text": text, "url": public_url,
    }
    content = {"format": "hh-public/" + projection + "/v1", "id": vacancy_id, "fields": fields}
    revision = hashlib.sha256(canonical(content).encode("utf-8")).hexdigest()
    return {"kind": "vacancy", "id": vacancy_id, "revision": revision, "fields": fields}


def timestamp(value):
    if not isinstance(value, str) or len(value) > 40:
        fail("HH_BAD_REQUEST")
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            fail("HH_BAD_REQUEST")
        return parsed.astimezone(UTC).replace(microsecond=0)
    except (ValueError, OverflowError):
        fail("HH_BAD_REQUEST")


def floor_time(value):
    return value.replace(minute=(value.minute // 5) * 5, second=0, microsecond=0)


def iso(value):
    return value.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def cursor(value):
    if not isinstance(value, str) or len(value.encode("utf-8")) > 16384:
        fail("HH_BAD_REQUEST")
    result = parse_json(value)
    exact(result, ["v", "op", "query", "phase", "cycle"], ["from", "to", "page", "limited"])
    if type(result["v"]) is not int or result["v"] != 1 or result["op"] not in ("search", "get") or not re.fullmatch(r"[a-f0-9]{64}", str(result["query"])):
        fail("HH_BAD_REQUEST")
    integer(result["cycle"], 0, 10**9, "HH_BAD_REQUEST")
    return result


def config_check(config):
    exact(config, ["projectContact"])
    if config["projectContact"] != CONTACT:
        fail("HH_BAD_REQUEST")


def validate_input(operation, value):
    if operation == "search":
        exact(value, ["text", "per_page", "date_from", "firstPageOfPass"], ["area", "date_to", "cursor"])
        if not isinstance(value["text"], str) or not value["text"].strip() or len(value["text"]) > 1000:
            fail("HH_BAD_REQUEST")
        integer(value["per_page"], 1, 100, "HH_BAD_REQUEST")
        timestamp(value["date_from"])
        if "date_to" in value:
            timestamp(value["date_to"])
        if "area" in value:
            identifier(value["area"])
    elif operation == "get":
        exact(value, ["id", "firstPageOfPass"], ["cursor"])
        identifier(value["id"])
    else:
        fail("HH_BAD_REQUEST")
    if type(value["firstPageOfPass"]) is not bool:
        fail("HH_BAD_REQUEST")
    if "cursor" in value:
        cursor(value["cursor"])
    elif not value["firstPageOfPass"]:
        fail("HH_BAD_REQUEST")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if fp is not None:
            fp.close()
        fail("HH_REDIRECT")


def tls_probe():
    # TLS/certificate connectivity only: not HH HTTP access, login or account verification.
    context = ssl.create_default_context()
    with socket.create_connection(("api.hh.ru", 443), timeout=5) as raw:
        with context.wrap_socket(raw, server_hostname="api.hh.ru") as secured:
            if not secured.getpeercert():
                fail("HH_UNAVAILABLE")


def make_opener():
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}), NoRedirect(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()),
    )


class Client:
    def __init__(self, opener=None):
        self.opener = opener if opener is not None else make_opener()

    def get(self, path, params=None):
        if not re.fullmatch(r"/vacancies(?:/[1-9][0-9]{0,19})?", path):
            fail("HH_BAD_REQUEST")
        url = ORIGIN + path
        if params:
            url += "?" + urllib.parse.urlencode(sorted(params.items()))
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}, method="GET")
        try:
            with self.opener.open(request, timeout=8) as response:
                if response.geturl() != url or response.status != 200:
                    fail("HH_REDIRECT" if response.geturl() != url else "HH_UNAVAILABLE")
                raw = response.read(MAX_BYTES + 1)
                if len(raw) > MAX_BYTES:
                    fail("HH_SCHEMA")
                try:
                    body = parse_json(raw.decode("utf-8"))
                except UnicodeError:
                    fail("HH_SCHEMA")
                if isinstance(body, dict) and "errors" in body:
                    fail("HH_CAPTCHA" if "captcha" in canonical(body).lower() else "HH_ACCESS")
                return body
        except urllib.error.HTTPError as error:
            try:
                body = error.read(MAX_BYTES + 1)
            finally:
                error.close()
            if error.code in (401, 403):
                fail("HH_CAPTCHA" if b"captcha" in body.lower() else "HH_ACCESS")
            if error.code == 429:
                retry = error.headers.get("Retry-After", "")
                detail = "retry_after=" + retry if re.fullmatch(r"[0-9]{1,8}", retry) else "retry_after=unknown"
                if detail == "retry_after=unknown":
                    try:
                        parsed = email.utils.parsedate_to_datetime(retry)
                        if parsed.tzinfo is not None:
                            detail = "retry_after_at=" + iso(parsed)
                    except (ValueError, TypeError, OverflowError):
                        pass
                fail("HH_LIMIT", detail)
            if error.code == 404:
                fail("HH_NOT_FOUND")
            if error.code == 400:
                fail("HH_BAD_REQUEST")
            if 300 <= error.code < 400:
                fail("HH_REDIRECT")
            fail("HH_UNAVAILABLE")
        except (urllib.error.URLError, OSError, UnicodeError):
            fail("HH_UNAVAILABLE")


def search(client, value, now):
    base_from = floor_time(timestamp(value["date_from"]))
    filters = {key: value[key] for key in ("text", "area", "per_page") if key in value}
    filters["date_from"] = iso(base_from)
    if "date_to" in value:
        filters["date_to"] = iso(floor_time(timestamp(value["date_to"])))
    query = hashlib.sha256(canonical(filters).encode("utf-8")).hexdigest()
    prior = cursor(value["cursor"]) if "cursor" in value else None
    if prior and (prior["op"] != "search" or prior["query"] != query):
        fail("HH_BAD_REQUEST")
    cycle = 0
    start = base_from
    end = floor_time(timestamp(value["date_to"])) if "date_to" in value else floor_time(now)
    page_no = 0
    limited = False
    if prior:
        exact(prior, ["v", "op", "query", "phase", "cycle", "from", "to", "page", "limited"])
        if type(prior["limited"]) is not bool:
            fail("HH_BAD_REQUEST")
        limited = prior["limited"]
        integer(prior["page"], 1, 2000, "HH_BAD_REQUEST")
        old_from, old_to = timestamp(prior["from"]), timestamp(prior["to"])
        if (
            prior["from"] != iso(old_from) or prior["to"] != iso(old_to)
            or floor_time(old_from) != old_from or floor_time(old_to) != old_to
            or old_from < base_from or old_from >= old_to or old_to > floor_time(now)
            or ("date_to" in value and old_to != end)
            or (prior["cycle"] == 0 and old_from != base_from)
        ):
            fail("HH_BAD_REQUEST")
        cycle = prior["cycle"]
        if prior["phase"] == "blocked":
            fail("HH_LIMIT", "depth=2000; narrow_filters")
        if prior["phase"] == "watermark":
            if limited:
                fail("HH_BAD_REQUEST")
            if not value["firstPageOfPass"]:
                return {"items": [], "coverage": "partial"}
            start = max(base_from, old_to - dt.timedelta(seconds=ROUNDING))
            cycle += 1
            if end < old_to:
                fail("HH_BAD_REQUEST")
        elif prior["phase"] == "page" and not value["firstPageOfPass"]:
            start, end = old_from, old_to
            page_no = integer(prior["page"], 1, 2000)
        else:
            fail("HH_BAD_REQUEST")
    if start >= end or end > floor_time(now):
        fail("HH_BAD_REQUEST")
    per_page = value["per_page"]
    max_pages = 2000 // per_page
    if page_no >= max_pages:
        fail("HH_LIMIT", "depth=2000; narrow_filters")
    params = {key: value[key] for key in ("text", "area", "per_page") if key in value}
    params.update(page=page_no, date_from=timestamp(iso(start)).strftime("%Y-%m-%dT%H:%M:%S%z"), date_to=end.strftime("%Y-%m-%dT%H:%M:%S%z"))
    body = client.get("/vacancies", params)
    if not isinstance(body, dict) or not isinstance(body.get("items"), list):
        fail()
    for field in ("page", "pages", "per_page", "found"):
        integer(body.get(field))
    if body["page"] != page_no or body["per_page"] != per_page or len(body["items"]) > per_page:
        fail()
    # Validate this response's own slice, not counts from a previous request:
    # live results may shrink/reorder between pages. A contradictory slice cannot
    # establish an end-of-window checkpoint. HH may cap pages at its depth limit.
    expected_pages = (body["found"] + per_page - 1) // per_page
    allowed_pages = {expected_pages}
    if body["found"] == 0:
        allowed_pages.add(1)
    elif body["found"] > 2000:
        allowed_pages.add((2000 + per_page - 1) // per_page)
    expected_items = min(per_page, max(0, body["found"] - page_no * per_page))
    if body["pages"] not in allowed_pages or len(body["items"]) != expected_items:
        fail()
    items = [normalize(item, "search-snippet") for item in body["items"]]
    if len({item["id"] for item in items}) != len(items):
        fail()
    next_page = page_no + 1
    truncated = limited or body["found"] > max_pages * per_page or body["pages"] > max_pages
    if truncated and (next_page >= max_pages or next_page >= body["pages"]):
        phase = "blocked"
    elif next_page < body["pages"]:
        phase = "page"
    else:
        phase = "watermark"
    checkpoint = {"v": 1, "op": "search", "query": query, "phase": phase, "cycle": cycle, "from": iso(start), "to": iso(end), "page": next_page, "limited": truncated}
    return {"items": items, "next": canonical(checkpoint), "coverage": "partial"}


def get_vacancy(client, value):
    query = hashlib.sha256(canonical({"id": value["id"]}).encode("utf-8")).hexdigest()
    cycle = 0
    if "cursor" in value:
        prior = cursor(value["cursor"])
        exact(prior, ["v", "op", "query", "phase", "cycle"])
        if prior["op"] != "get" or prior["query"] != query or prior["phase"] != "watermark":
            fail("HH_BAD_REQUEST")
        if not value["firstPageOfPass"]:
            return {"items": [], "coverage": "partial"}
        cycle = prior["cycle"] + 1
    item = normalize(client.get("/vacancies/" + identifier(value["id"])), "full-detail", value["id"])
    checkpoint = {"v": 1, "op": "get", "query": query, "phase": "watermark", "cycle": cycle}
    return {"items": [item], "next": canonical(checkpoint), "coverage": "partial"}


def run(stdin, stdout, stderr, opener=None, connection_probe=tls_probe, now=None):
    request = None
    try:
        raw = stdin.read(MAX_BYTES + 1)
        if len(raw.encode("utf-8")) > MAX_BYTES:
            fail("HH_BAD_REQUEST")
        request = parse_json(raw)
        exact(request, ["protocol", "method", "key", "operation", "connectionId", "destination", "config", "input", "secrets"])
        if type(request["protocol"]) is not int or request["protocol"] != 1 or request["method"] not in ("preflight", "execute") or request["operation"] not in ("search", "get"):
            fail("HH_BAD_REQUEST")
        if not isinstance(request["key"], str) or not request["key"] or request["secrets"] != {}:
            fail("HH_BAD_REQUEST")
        if not isinstance(request["connectionId"], str) or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", request["connectionId"]) or request["destination"] != ORIGIN:
            fail("HH_BAD_REQUEST")
        config_check(request["config"])
        validate_input(request["operation"], request["input"])
        reply = {key: request[key] for key in ("protocol", "method", "key", "operation")}
        if request["method"] == "preflight":
            connection_probe()
            reply.update(state="ready", checked=["runtime", "config", "connection"])
        else:
            client = Client(opener)
            output = search(client, request["input"], now or dt.datetime.now(UTC)) if request["operation"] == "search" else get_vacancy(client, request["input"])
            reply.update(state="succeeded", output=output, artifacts={})
        encoded = canonical(reply)
        if len(encoded.encode("utf-8")) > MAX_BYTES:
            fail("HH_SCHEMA")
        stdout.write(encoded)
        return 0
    except Exception as error:
        # Protocol diagnostics deliberately exclude exception text, URLs, response bodies and headers.
        code = error.code if isinstance(error, HHError) else "HH_UNAVAILABLE" if isinstance(error, OSError) else "HH_SCHEMA"
        detail = error.detail if isinstance(error, HHError) else ""
        stderr.write(code + (" " + detail if detail else "") + "\n")
        if isinstance(request, dict) and type(request.get("protocol")) is int and request.get("protocol") == 1 and request.get("method") in ("preflight", "execute") and isinstance(request.get("key"), str) and request.get("key") and request.get("operation") in ("search", "get"):
            reply = {key: request[key] for key in ("protocol", "method", "key", "operation")}
            if request["method"] == "preflight":
                reason = "access" if code in ("HH_CAPTCHA", "HH_ACCESS") else "dependency" if code == "HH_UNAVAILABLE" else "unsupported"
                reply.update(state="unavailable", reason=reason)
            else:
                reply.update(state="rejected")
            stdout.write(canonical(reply))
            return 0
        return 2


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    raise SystemExit(run(sys.stdin, sys.stdout, sys.stderr))
