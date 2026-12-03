"""Deterministic validation and normalization for private investment snapshots."""

from __future__ import annotations

import hashlib
import json
import re
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, DecimalException, Inexact, localcontext
from typing import Any


_DECIMAL = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?\Z")
_SEQUENCE = re.compile(r"(?:0|[1-9][0-9]*)\Z")
_REF_FIELDS = {"id", "source", "effective", "received", "digest"}
_EVENT_KINDS = {
    "fill", "dividend", "coupon", "fee", "tax", "fund", "withdraw",
    "transfer", "fx", "securityTransfer", "unsupported",
}


def dec(value: str) -> Decimal:
    """Parse an exact I3 decimal string; reject JSON numbers and loose spellings."""
    if not isinstance(value, str) or not _DECIMAL.fullmatch(value):
        raise ValueError("decimal must be a canonical decimal string with at most 18 places")
    digits = value.lstrip("-").replace(".", "")
    if len(digits) > 38:
        raise ValueError("decimal exceeds 38 digits")
    result = Decimal(value)
    if result.is_zero() and value.startswith("-"):
        raise ValueError("negative zero is not allowed")
    return result


def decimal_text(value: Decimal) -> str:
    """Format exact results without reapplying input digit/scale limits."""
    if value.is_zero():
        return "0"
    result = format(value, "f")
    return result.rstrip("0").rstrip(".") if "." in result else result


def _no_binary_floats(value: Any) -> None:
    if isinstance(value, float):
        raise ValueError("JSON binary floats are not accepted; encode numbers as strings")
    if isinstance(value, dict):
        for item in value.values():
            _no_binary_floats(item)
    elif isinstance(value, list):
        for item in value:
            _no_binary_floats(item)


def canonical(value: dict) -> bytes:
    """Encode a JSON-compatible value into stable UTF-8 bytes."""
    _no_binary_floats(value)
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _instant(value: str, field: str) -> datetime:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be an ISO timestamp")
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ValueError(f"{field} must be an ISO timestamp") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError(f"{field} must include a timezone")
    return parsed.astimezone(timezone.utc)


def _ref(ref: Any) -> dict:
    if not isinstance(ref, dict) or not _REF_FIELDS.issubset(ref):
        raise ValueError("ref must include id, source, effective, received and digest")
    for field in ("id", "source", "digest"):
        if not isinstance(ref[field], str) or not ref[field]:
            raise ValueError(f"ref.{field} must be a non-empty string")
    _instant(ref["effective"], "ref.effective")
    _instant(ref["received"], "ref.received")
    result = dict(ref)
    if "supersedes" in result and (not isinstance(result["supersedes"], str) or not result["supersedes"]):
        raise ValueError("ref.supersedes must be a non-empty digest")
    return result


def _validate_decimal_fields(item: dict, fields: tuple[str, ...]) -> None:
    for field in fields:
        if field in item and item[field] is not None:
            item[field] = decimal_text(dec(item[field]))


def _record_conflict(conflicts: list[dict] | None, label: str, scope: tuple[str, str, str],
                     variants: list[dict], reasons: list[str]) -> None:
    if conflicts is None:
        return
    entries = []
    for item in variants:
        ref = item["ref"]
        fingerprint = hashlib.sha256(canonical(item)).hexdigest()
        account, source, ref_id = scope
        reference = "|".join(part for part in (account, source, ref_id, ref["digest"]) if part)
        entries.append({"reference": f"{reference}#sha256={fingerprint}", "contentHash": fingerprint})
    key = (label, *scope)
    current = next((row for row in conflicts if (row["label"], *row["scope"]) == key), None)
    if current is None:
        conflicts.append({"label": label, "scope": list(scope), "reasons": sorted(set(reasons)),
                          "variants": sorted(entries, key=lambda row: row["contentHash"])})
        return
    current["reasons"] = sorted(set(current["reasons"]) | set(reasons))
    merged = {row["contentHash"]: row for row in current["variants"]}
    merged.update({row["contentHash"]: row for row in entries})
    current["variants"] = [merged[digest] for digest in sorted(merged)]


def _unique_versions(items: list[dict], label: str, issues: list[str],
                     conflicts: list[dict] | None = None) -> list[dict]:
    """Deduplicate page overlap and apply only unambiguous digest correction chains."""
    by_id: dict[tuple[str, str, str], dict[str, dict[bytes, dict]]] = {}
    def add(item: dict, *, include_proof: bool = True) -> None:
        item = dict(item)
        proof = item.pop("_correctionProof", [])
        if not isinstance(proof, list) or any(not isinstance(row, dict) for row in proof):
            issues.append(f"invalid correction proof for {label} ref {item.get('ref', {}).get('id', '?')}")
            proof = []
        if include_proof:
            for previous in proof:
                add(previous, include_proof=False)
        ref = item["ref"]
        scope = (item.get("account", ""), ref["source"], ref["id"])
        bucket = by_id.setdefault(scope, {})
        digest = ref["digest"]
        encoded = canonical(item)
        variants = bucket.setdefault(digest, {})
        if encoded in variants:
            return
        if variants:
            display_id = "/".join(part for part in scope if part)
            issues.append(f"conflicting duplicate {label} ref {display_id} digest {digest}")
        variants[encoded] = item

    for item in items:
        add(item)

    result: list[dict] = []
    for (account, source, ref_id), digest_variants in sorted(by_id.items()):
        display_id = "/".join(part for part in (account, source, ref_id) if part)
        versions = {digest: next(iter(variants.values())) for digest, variants in digest_variants.items()}
        conflicted = {digest for digest, variants in digest_variants.items() if len(variants) > 1}
        if conflicted:
            reasons = [f"conflicting duplicate {label} digest {digest}" for digest in sorted(conflicted)]
            for digest, variants in sorted(digest_variants.items()):
                result.extend(variants[key] for key in sorted(variants))
            if len(versions) > 1 or any(item["ref"].get("supersedes") for variants in digest_variants.values() for item in variants.values()):
                issues.append(f"unresolved correction chain for {label} ref {display_id}")
                reasons.append("unresolved correction chain")
            issues.extend(f"conflicting duplicate {label} ref {display_id} digest {digest}" for digest in sorted(conflicted))
            _record_conflict(conflicts, label, (account, source, ref_id),
                             [item for variants in digest_variants.values() for item in variants.values()], reasons)
            continue
        if len(versions) == 1:
            digest, item = next(iter(versions.items()))
            predecessor = item["ref"].get("supersedes")
            if predecessor is not None:
                issues.append(f"unresolved correction predecessor for {label} ref {display_id}: {predecessor}")
                _record_conflict(conflicts, label, (account, source, ref_id), [item],
                                 [f"missing correction predecessor {predecessor}"])
            result.append(item)
            continue
        superseded: dict[str, list[str]] = {}
        for digest, item in versions.items():
            previous = item["ref"].get("supersedes")
            if previous:
                superseded.setdefault(previous, []).append(digest)
        roots = [digest for digest, item in versions.items() if not item["ref"].get("supersedes")]
        leaves = [digest for digest in versions if digest not in superseded]
        valid = len(roots) == 1 and len(leaves) == 1
        if valid:
            cursor = leaves[0]
            visited: set[str] = set()
            while cursor not in visited:
                visited.add(cursor)
                previous = versions[cursor]["ref"].get("supersedes")
                if previous is None:
                    break
                if previous not in versions or len(superseded.get(previous, [])) != 1:
                    valid = False
                    break
                cursor = previous
            valid = valid and len(visited) == len(versions) and cursor == roots[0]
        if valid:
            selected = dict(versions[leaves[0]])
            selected["_correctionProof"] = [dict(versions[digest]) for digest in sorted(versions) if digest != leaves[0]]
            result.append(selected)
        else:
            issues.append(f"unresolved correction chain for {label} ref {display_id}")
            reasons = []
            if len(roots) != 1:
                reasons.append("missing or multiple correction roots")
            if len(leaves) != 1:
                reasons.append("correction chain branches or has no leaf")
            if not valid:
                reasons.append("correction chain is cyclic, disconnected, or has a missing predecessor")
            _record_conflict(conflicts, label, (account, source, ref_id), list(versions.values()), reasons or ["unresolved correction chain"])
            result.extend(versions[digest] for digest in sorted(versions))
    return result


def _event_key(event: dict) -> tuple:
    return (
        _instant(event["ref"]["effective"], "event.effective"),
        int(event["sequence"]), event["account"], event["ref"]["source"],
        event["ref"]["id"], event["ref"]["digest"], canonical(event),
    )


def _refresh_event_acquisition_annotations(event: dict) -> dict:
    """Recompute engine-owned fill diagnostics from retained acquisition evidence."""
    result = dict(event)
    proof = result.get("_correctionProof")
    if isinstance(proof, list):
        result["_correctionProof"] = [
            _refresh_event_acquisition_annotations(row) if isinstance(row, dict) else row
            for row in proof
        ]
    result.pop("acquisitionIssue", None)
    result.pop("nonPositivePrice", None)
    if result.get("kind") != "fill":
        return result
    ref_id = result.get("ref", {}).get("id", "?") if isinstance(result.get("ref"), dict) else "?"
    for field in ("uid", "quantity", "price"):
        value = result.get(field)
        valid = isinstance(value, str) and bool(value.strip())
        number = None
        if valid and field != "uid":
            try:
                number = dec(value)
                valid = number.is_finite() and (number != 0 if field == "quantity" else number > 0)
            except (ValueError, DecimalException):
                valid = False
        if field == "price" and number is not None and number.is_finite() and number <= 0:
            result["nonPositivePrice"] = True
        if not valid and "acquisitionIssue" not in result:
            result["acquisitionIssue"] = f"fill {ref_id} has invalid or missing {field}"
    return result


def _normalize_boundary(boundary: dict, accounts: set[str], label: str, issues: list[str],
                        conflicts: list[dict]) -> dict:
    if not isinstance(boundary, dict) or "at" not in boundary:
        raise ValueError(f"{label} boundary is malformed")
    _instant(boundary["at"], f"{label}.at")
    result = dict(boundary)
    result["at"] = boundary["at"]
    for name in ("cash", "positions", "marks", "bankNav"):
        rows = boundary.get(name, [])
        if not isinstance(rows, list):
            raise ValueError(f"{label}.{name} must be a list")
        normalized = []
        required_fields = {
            "cash": {"account", "currency", "amount"},
            "positions": {"account", "uid", "quantity"},
            "marks": {"uid", "currency", "price"},
            "bankNav": {"account", "currency", "amount"},
        }[name]
        for raw in rows:
            if not isinstance(raw, dict):
                raise ValueError(f"{label}.{name} rows must be objects")
            if not required_fields.issubset(raw):
                raise ValueError(f"{label}.{name} row is missing required fields")
            row = dict(raw)
            row["ref"] = _ref(row.get("ref"))
            effective = _instant(row["ref"]["effective"], f"{label}.{name}.ref.effective")
            received = _instant(row["ref"]["received"], f"{label}.{name}.ref.received")
            if received < effective:
                issues.append(f"invalid boundary evidence time for {label}.{name} ref {row['ref']['id']}: received before effective")
            if effective != _instant(boundary["at"], f"{label}.at"):
                issues.append(f"boundary evidence does not match {label} time for {name} ref {row['ref']['id']}")
            if name != "marks":
                if row.get("account") not in accounts:
                    raise ValueError(f"{label}.{name} row references an unselected account")
            _validate_decimal_fields(row, {
                "cash": ("amount",), "positions": ("quantity",),
                "marks": ("price",), "bankNav": ("amount",),
            }[name])
            if name == "marks" and dec(row["price"]) <= 0:
                issues.append(f"unsupported non-positive share mark for {row['uid']} at {label}")
            for field in ("currency", "uid"):
                if field in row and (not isinstance(row[field], str) or not row[field]):
                    raise ValueError(f"{label}.{name}.{field} must be non-empty")
            normalized.append(row)
        normalized = _unique_versions(normalized, f"{label}.{name}", issues, conflicts)
        if name == "marks":
            by_uid: dict[str, set[tuple[str, str]]] = {}
            for row in normalized:
                by_uid.setdefault(row.get("uid", ""), set()).add((row.get("currency", ""), row.get("price", "")))
            for uid, values in by_uid.items():
                if len(values) > 1:
                    issues.append(f"conflicting boundary marks for {uid} at {label}")
        row_keys = {
            "cash": lambda x: (x.get("account", ""), x.get("currency", ""), x["ref"]["id"]),
            "positions": lambda x: (x.get("account", ""), x.get("uid", ""), x["ref"]["id"]),
            "marks": lambda x: (x.get("uid", ""), x.get("ref", {}).get("id", "")),
            "bankNav": lambda x: (x.get("account", ""), x.get("currency", ""), x["ref"]["id"]),
        }
        result[name] = sorted(normalized, key=lambda row: (*row_keys[name](row), canonical(row)))
    return result


def _normalize(snapshot: dict) -> dict:
    """Validate and deterministically normalize a P10 snapshot.

    Ambiguous data is retained with explicit issues so consumers can show known
    values while refusing to publish a total.
    """
    if not isinstance(snapshot, dict) or snapshot.get("schema") != 1:
        raise ValueError("unsupported snapshot schema")
    if snapshot.get("env") not in ("sandbox", "live"):
        raise ValueError("env must be sandbox or live")
    accounts = snapshot.get("accounts")
    if not isinstance(accounts, list) or not accounts or any(not isinstance(a, str) or not a for a in accounts):
        raise ValueError("accounts must be a non-empty list of aliases")
    if len(set(accounts)) != len(accounts):
        raise ValueError("accounts must not contain duplicates")
    account_set = set(accounts)
    issues = list(snapshot.get("issues", []))
    conflicts: list[dict] = []
    if any(not isinstance(issue, str) for issue in issues):
        raise ValueError("issues must be strings")

    result = dict(snapshot)
    result["accounts"] = sorted(accounts)
    result["issues"] = sorted(set(issues))
    result["a"] = _normalize_boundary(snapshot.get("a"), account_set, "a", issues, conflicts)
    result["b"] = _normalize_boundary(snapshot.get("b"), account_set, "b", issues, conflicts)
    if _instant(result["a"]["at"], "a.at") > _instant(result["b"]["at"], "b.at"):
        raise ValueError("snapshot boundary a must not follow boundary b")

    events = snapshot.get("events", [])
    if not isinstance(events, list):
        raise ValueError("events must be a list")
    processable_events = []
    malformed_transfer_events = []
    for raw in events:
        if not isinstance(raw, dict):
            raise ValueError("events must be objects")
        if raw.get("kind") != "securityTransfer":
            processable_events.append(raw)
            continue
        invalid_fields = []
        for field in ("link", "uid", "currency"):
            if not isinstance(raw.get(field), str) or not raw[field]:
                invalid_fields.append(field)
        account = raw.get("account")
        if not isinstance(account, str) or account not in account_set:
            invalid_fields.append("account")
        ref_id = raw.get("ref", {}).get("id", "?") if isinstance(raw.get("ref"), dict) else "?"
        try:
            _ref(raw.get("ref"))
        except ValueError:
            invalid_fields.append("ref")
        for field in ("quantity", "cash"):
            try:
                value = dec(raw[field])
            except (KeyError, ValueError):
                invalid_fields.append(field)
                continue
            if field == "quantity" and value.is_zero():
                invalid_fields.append(field)
            if field == "cash" and not value.is_zero():
                invalid_fields.append(field)
        if not isinstance(raw.get("sequence"), str) or not _SEQUENCE.fullmatch(raw["sequence"]):
            invalid_fields.append("sequence")
        if invalid_fields:
            issues.append(f"invalid securityTransfer proof shape at event {ref_id}: "
                          f"invalid or missing {', '.join(sorted(set(invalid_fields)))}")
            malformed_transfer_events.append(dict(raw))
        else:
            processable_events.append(raw)
    events = processable_events
    normalized_events = []
    for raw in events:
        event = dict(raw)
        event["ref"] = _ref(event.get("ref"))
        acquisition_problem = None
        if "supersedes" in event:
            if not isinstance(event["supersedes"], str) or not event["supersedes"]:
                raise ValueError("event.supersedes must be a non-empty digest")
            if "supersedes" in event["ref"] and event["ref"]["supersedes"] != event["supersedes"]:
                issues.append(f"conflicting supersedes declarations for event {event['ref']['id']}")
                event["ref"]["supersedes"] = f"__conflict__:{event['supersedes']}|{event['ref']['supersedes']}"
            else:
                event["ref"]["supersedes"] = event["supersedes"]
            event.pop("supersedes")
        if event.get("account") not in account_set:
            raise ValueError("event references an unselected account")
        if event.get("kind") not in _EVENT_KINDS:
            raise ValueError(f"unknown event kind {event.get('kind')!r}")
        if event["kind"] == "unsupported":
            issues.append(f"unsupported event {event['ref']['id']}")
        if not isinstance(event.get("currency"), str) or not event["currency"]:
            raise ValueError("event currency is required")
        if not isinstance(event.get("sequence"), str) or not _SEQUENCE.fullmatch(event["sequence"]):
            raise ValueError("event sequence must be a canonical non-negative integer string")
        event["cash"] = decimal_text(dec(event.get("cash")))
        if event["kind"] == "fill":
            event = _refresh_event_acquisition_annotations(event)
            acquisition_problem = event.get("acquisitionIssue")
        for field in ("quantity", "price"):
            if field in event and not acquisition_problem:
                event[field] = decimal_text(dec(event[field]))
        if event["kind"] == "securityTransfer":
            for field in ("link", "uid"):
                if not isinstance(event.get(field), str) or not event[field]:
                    issues.append(f"securityTransfer {event['ref']['id']} requires non-empty {field}")
            if "quantity" not in event or dec(event.get("quantity", "0")) == 0:
                issues.append(f"securityTransfer {event['ref']['id']} requires non-zero quantity")
            if dec(event["cash"]) != 0:
                issues.append(f"securityTransfer {event['ref']['id']} requires zero cash")
        if event["kind"] == "fill":
            if acquisition_problem:
                normalized_events.append(event)
                continue
            qty, price, cash = dec(event["quantity"]), dec(event["price"]), dec(event["cash"])
            if qty.is_zero():
                raise ValueError("fill quantity must be non-zero")
            if price <= 0:
                event["nonPositivePrice"] = True
            try:
                expected_cash = -(qty * price)
            except DecimalException:
                issues.append(f"precision failure validating fill {event['ref']['id']}")
            else:
                if cash != expected_cash:
                    raise ValueError("fill cash must equal negative signed quantity times price")
        if event["kind"] == "fund" and dec(event["cash"]) <= 0:
            issues.append(f"funding must be strictly positive for {event['ref']['id']}")
        if event["kind"] == "withdraw" and dec(event["cash"]) >= 0:
            issues.append(f"withdrawal must be strictly negative for {event['ref']['id']}")
        if event["kind"] in ("fee", "tax") and dec(event["cash"]) > 0 and not event.get("link"):
            issues.append(f"positive {event['kind']} must be a linked refund {event['ref']['id']}")
        _instant(event["ref"]["effective"], "event.effective")
        if _instant(event["ref"]["received"], "event.received") < _instant(event["ref"]["effective"], "event.effective"):
            issues.append(f"invalid event evidence time for {event['ref']['id']}: received before effective")
        normalized_events.append(event)
    normalized_events = [_refresh_event_acquisition_annotations(event) for event in normalized_events]
    normalized_events = _unique_versions(normalized_events, "event", issues, conflicts)
    normalized_events = [_refresh_event_acquisition_annotations(event) for event in normalized_events]
    for event in normalized_events:
        if event.get("acquisitionIssue"):
            issues.append(event["acquisitionIssue"])
        if event.get("nonPositivePrice"):
            issues.append(f"unsupported non-positive ordinary share execution price for {event['ref']['id']}")
    normalized_events.sort(key=_event_key)
    tied: dict[tuple, list[dict]] = {}
    for event in normalized_events:
        tie = (_instant(event["ref"]["effective"], "event.effective"), event["account"], event["sequence"])
        tied.setdefault(tie, []).append(event)
    for rows in tied.values():
        if len(rows) > 1:
            issues.append("ambiguous event ordering for " + ", ".join(sorted(x["ref"]["id"] for x in rows)))
    linked: dict[tuple[str, str], list[dict]] = {}
    for event in normalized_events:
        if event["kind"] in ("transfer", "fx", "securityTransfer"):
            if not isinstance(event.get("link"), str) or not event["link"]:
                issues.append(f"unlinked {event['kind']} event {event['ref']['id']}")
            else:
                linked.setdefault((event["kind"], event["link"]), []).append(event)
    for (kind, link), rows in linked.items():
        if len(rows) != 2:
            issues.append(f"unmatched {kind} pair {link}")
            continue
        if _instant(rows[0]["ref"]["effective"], "event.effective") != _instant(rows[1]["ref"]["effective"], "event.effective"):
            issues.append(f"mismatched effective times in {kind} pair {link}")
        if kind == "transfer" and (rows[0]["currency"] != rows[1]["currency"] or dec(rows[0]["cash"]) + dec(rows[1]["cash"]) != 0):
            issues.append(f"unbalanced transfer pair {link}")
        if kind == "transfer" and rows[0]["account"] == rows[1]["account"]:
            issues.append(f"transfer pair must cross accounts {link}")
        if kind == "fx" and rows[0]["currency"] == rows[1]["currency"]:
            issues.append(f"FX pair must use distinct currencies {link}")
        if kind == "fx" and dec(rows[0]["cash"]) * dec(rows[1]["cash"]) >= 0:
            issues.append(f"FX pair must have opposite cash directions {link}")
        if kind == "securityTransfer":
            if rows[0].get("uid") != rows[1].get("uid") or dec(rows[0].get("quantity", "0")) + dec(rows[1].get("quantity", "0")) != 0:
                issues.append(f"unbalanced security transfer pair {link}")
            if rows[0]["account"] == rows[1]["account"]:
                issues.append(f"security transfer pair must cross accounts {link}")
    normalized_events.sort(key=_event_key)

    rates = snapshot.get("rates", [])
    if not isinstance(rates, list):
        raise ValueError("rates must be a list")
    normalized_rates = []
    for raw in rates:
        rate = dict(raw)
        rate["ref"] = _ref(rate.get("ref"))
        if not isinstance(rate.get("currency"), str) or not rate["currency"]:
            raise ValueError("rate currency is required")
        rate_date = rate.get("date")
        if not isinstance(rate_date, str):
            issues.append(f"invalid FX calendar date for rate {rate.get('ref', {}).get('id', '?')}")
            continue
        try:
            if len(rate_date) != 10 or date.fromisoformat(rate_date).isoformat() != rate_date:
                raise ValueError
        except ValueError:
            issues.append(f"invalid FX calendar date for rate {rate.get('ref', {}).get('id', '?')}: expected YYYY-MM-DD")
            continue
        effective = _instant(rate["ref"]["effective"], "rate.ref.effective")
        effective_moscow_date = (effective + timedelta(hours=3)).date().isoformat()
        if rate_date != effective_moscow_date:
            issues.append(f"FX calendar date does not match effective Moscow date for rate {rate['ref']['id']}")
            continue
        report_end_moscow = (_instant(result["b"]["at"], "b.at") + timedelta(hours=3)).date().isoformat()
        if rate_date > report_end_moscow:
            issues.append(f"future FX rate {rate['ref']['id']} is outside report period")
            continue
        nominal, value = dec(rate.get("nominal")), dec(rate.get("value"))
        if nominal <= 0 or value <= 0:
            raise ValueError("rate nominal and value must be positive")
        rate["nominal"], rate["value"] = decimal_text(nominal), decimal_text(value)
        normalized_rates.append(rate)
    normalized_rates = _unique_versions(normalized_rates, "rate", issues, conflicts)
    normalized_rates.sort(key=lambda r: (r["date"], r["currency"], r["ref"]["id"], r["ref"]["digest"], canonical(r)))

    coverage = snapshot.get("coverage", [])
    if not isinstance(coverage, list):
        raise ValueError("coverage must be a list")
    normalized_coverage = []
    for raw in coverage:
        row = dict(raw)
        row["ref"] = _ref(row.get("ref"))
        if row.get("account") not in account_set or not isinstance(row.get("stream"), str) or not row["stream"]:
            raise ValueError("coverage requires a selected account and stream")
        start, end = _instant(row.get("from"), "coverage.from"), _instant(row.get("to"), "coverage.to")
        if not isinstance(row.get("complete"), bool):
            raise ValueError("coverage completeness flag is invalid")
        if end < start:
            issues.append(f"invalid coverage interval for {row['account']} {row['stream']}: from after to")
        if _instant(row["ref"]["received"], "coverage.received") < end:
            issues.append(f"incomplete coverage evidence for {row['account']} {row['stream']}: data received before window end")
        if "opened" in row:
            _instant(row["opened"], "coverage.opened")
        normalized_coverage.append(row)
    normalized_coverage = _unique_versions(normalized_coverage, "coverage", issues, conflicts)
    normalized_coverage.sort(key=lambda r: (r["account"], r["stream"], r["from"], r["to"], r["ref"]["id"], canonical(r)))

    initial_lots = snapshot.get("initialLots", [])
    if not isinstance(initial_lots, list):
        raise ValueError("initialLots must be a list")
    normalized_lots = []
    for raw in initial_lots:
        if not isinstance(raw, dict):
            raise ValueError("initial lots must be objects")
        lot = dict(raw)
        lot["ref"] = _ref(lot.get("ref"))
        if lot.get("account") not in account_set or not isinstance(lot.get("uid"), str) or not lot["uid"]:
            raise ValueError("initial lot requires a selected account and UID")
        quantity, unit_rub = dec(lot.get("quantity")), dec(lot.get("unitRub"))
        if quantity == 0:
            raise ValueError("initial lot quantity must be non-zero")
        if unit_rub <= 0:
            issues.append(f"unsupported non-positive initial share basis for {lot['ref']['id']}")
        if quantity < 0 and lot.get("shortConfirmed") is not True:
            issues.append(f"unconfirmed initial short lot {lot['ref']['id']}")
        lot["quantity"], lot["unitRub"] = decimal_text(quantity), decimal_text(unit_rub)
        acquired = _instant(lot.get("acquired"), "initialLot.acquired")
        effective = _instant(lot["ref"]["effective"], "initialLot.ref.effective")
        if _instant(lot["ref"]["received"], "initialLot.ref.received") < effective:
            issues.append(f"invalid initial lot evidence time for {lot['ref']['id']}: received before effective")
        if acquired > effective or effective > _instant(result["a"]["at"], "a.at"):
            issues.append(f"invalid initial lot acquisition evidence for {lot['ref']['id']}")
        if not isinstance(lot.get("currency"), str) or not lot["currency"]:
            issues.append(f"initial lot currency is missing or invalid for {lot['ref']['id']}")
        has_link, has_acquired_ref = "transferLink" in lot, "acquiredRef" in lot
        if has_link != has_acquired_ref:
            issues.append(f"initial lot {lot['ref']['id']} has an incomplete transfer reference pair")
        for field in ("transferLink", "acquiredRef"):
            if field in lot and (not isinstance(lot[field], str) or not lot[field]):
                issues.append(f"initial lot {lot['ref']['id']} requires non-empty {field}")
        normalized_lots.append(lot)
    normalized_lots = _unique_versions(normalized_lots, "initial lot", issues, conflicts)
    normalized_lots.sort(key=lambda r: (r["account"], r["uid"], r["acquired"], r["ref"]["id"], canonical(r)))

    malformed_transfer_events = {canonical(event): event for event in malformed_transfer_events}
    result["events"] = (normalized_events + [malformed_transfer_events[key] for key in sorted(malformed_transfer_events)]
                         if malformed_transfer_events else normalized_events)
    result["rates"] = normalized_rates
    result["coverage"] = normalized_coverage
    result["initialLots"] = normalized_lots
    result.pop("versionConflicts", None)
    if conflicts:
        result["versionConflicts"] = sorted(conflicts, key=lambda row: (row["label"], *row["scope"]))
    result["issues"] = sorted(set(issues))
    return result


def normalize(snapshot: dict) -> dict:
    """Normalize under the same high precision and exactness policy as reports."""
    with localcontext() as ctx:
        ctx.prec = 160
        ctx.traps[Inexact] = True
        return _normalize(snapshot)
