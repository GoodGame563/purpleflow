"""Exact FIFO ledger and independently reconciled ruble report (fifo-rub-1)."""

from __future__ import annotations

import hashlib
import json
import sys
from collections import defaultdict, deque
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, DecimalException, Inexact, ROUND_HALF_EVEN, localcontext

from .history import canonical, dec, decimal_text, normalize


ZERO = Decimal("0")
ONE = Decimal("1")
_REQUIRED_STREAMS = ("events", "cash", "positions", "marks")


def _dt(value: str) -> datetime:
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        raise ValueError("timestamp must have timezone")
    return parsed.astimezone(timezone.utc)


def _moscow_date(value: str) -> str:
    from datetime import timedelta
    return (_dt(value) + timedelta(hours=3)).date().isoformat()


def _s(value: Decimal | None) -> str | None:
    if value is None:
        return None
    if value.is_zero():
        return "0"
    return decimal_text(value)


def _display(value: Decimal | None) -> str | None:
    if value is None:
        return None
    with localcontext() as ctx:
        ctx.prec = 160
        ctx.traps[Inexact] = False
        return _s(value.quantize(Decimal("0.01"), rounding=ROUND_HALF_EVEN))


def _ref_key(ref: dict, account: str | None = None) -> str:
    prefix = f"{account}|" if account is not None else ""
    return prefix + "|".join(str(ref.get(k, "")) for k in ("source", "id", "digest"))


def _refs(rows: list[dict]) -> list[str]:
    return sorted({_ref_key(row["ref"], row.get("account")) for row in rows})


@dataclass
class Lot:
    quantity: Decimal
    unit_rub: Decimal | None
    currency: str
    acquired: str
    refs: tuple[str, ...]
    sequence: int | None = None
    origin_account: str = ""


class MissingRate(ValueError):
    pass


def _insert_lot(queue: deque[Lot], lot: Lot, issues: list[str], key: tuple[str, str]) -> None:
    current = list(queue)
    for existing in current:
        if _dt(existing.acquired) == _dt(lot.acquired):
            ordered_same_account = (
                existing.origin_account == lot.origin_account
                and existing.sequence is not None and lot.sequence is not None
                and existing.sequence != lot.sequence
            )
            if not ordered_same_account:
                issues.append(f"ambiguous FIFO acquisition order for {key[0]} {key[1]} at {lot.acquired}")
    current.append(lot)
    current.sort(key=lambda item: (
        _dt(item.acquired), item.sequence if item.sequence is not None else -1,
        item.origin_account, item.refs,
    ))
    queue.clear()
    queue.extend(current)


def _rates(snapshot: dict) -> dict[tuple[str, str], Decimal]:
    result: dict[tuple[str, str], Decimal] = {}
    for row in snapshot["rates"]:
        key = (row["currency"], row["date"][:10])
        rate = dec(row["value"]) / dec(row["nominal"])
        if key in result and result[key] != rate:
            raise ValueError(f"conflicting FX rates for {key[0]} on {key[1]}")
        result[key] = rate
    return result


def _rate(currency: str, at: str, table: dict[tuple[str, str], Decimal]) -> Decimal:
    if currency == "RUB":
        return ONE
    key = (currency, _moscow_date(at))
    if key not in table:
        raise MissingRate(f"missing official rate {currency} for Moscow date {key[1]}")
    return table[key]


def _rate_refs(snapshot: dict, currency: str, at: str) -> list[str]:
    if currency == "RUB":
        return []
    date_key = _moscow_date(at)
    return sorted({
        _ref_key(row["ref"])
        for row in snapshot["rates"]
        if row["currency"] == currency and row["date"][:10] == date_key
    })


def _position_map(boundary: dict) -> dict[tuple[str, str], Decimal]:
    result: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
    for row in boundary["positions"]:
        key = (row["account"], row["uid"])
        result[key] += dec(row["quantity"])
    return dict(result)


def _mark_map(boundary: dict) -> dict[str, tuple[Decimal | None, str, list[dict]]]:
    result: dict[str, tuple[Decimal | None, str, list[dict]]] = {}
    for row in boundary["marks"]:
        uid = row["uid"]
        if uid in result and (result[uid][0] != dec(row["price"]) or result[uid][1] != row["currency"]):
            result[uid] = (None, "", result[uid][2] + [row])
            continue
        if uid in result:
            result[uid][2].append(row)
        else:
            result[uid] = (dec(row["price"]), row["currency"], [row])
    return result


def _cash_map(boundary: dict) -> dict[tuple[str, str], Decimal]:
    result: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
    for row in boundary["cash"]:
        result[(row["account"], row["currency"])] += dec(row["amount"])
    return dict(result)


def _cash_reconciliation(snapshot: dict, period_events: list[dict]) -> tuple[list[dict], list[str]]:
    opening, ending = _cash_map(snapshot["a"]), _cash_map(snapshot["b"])
    movements: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
    refs: dict[tuple[str, str], list[str]] = defaultdict(list)
    for event in period_events:
        key = (event["account"], event["currency"])
        movements[key] += dec(event["cash"])
        refs[key].extend(_refs([event]))
    rows: list[dict] = []
    issues: list[str] = []
    for boundary in (snapshot["a"], snapshot["b"]):
        for cash in boundary["cash"]:
            refs[(cash["account"], cash["currency"])].extend(_refs([cash]))
    for account, currency in sorted(set(opening) | set(ending) | set(movements)):
        key = (account, currency)
        expected = opening.get(key, ZERO) + movements.get(key, ZERO)
        actual = ending.get(key, ZERO)
        delta = expected - actual
        row_issues = []
        if delta != 0:
            reason = f"cash reconciliation mismatch for {account} {currency}: expected {_s(expected)}, observed {_s(actual)}, delta {_s(delta)}"
            issues.append(reason)
            row_issues.append(reason)
        rows.append({
            "account": account, "currency": currency,
            "opening": _s(opening.get(key, ZERO)), "movement": _s(movements.get(key, ZERO)),
            "expectedEnding": _s(expected), "observedEnding": _s(actual), "delta": _s(delta),
            "refs": sorted(set(refs[key])), "issues": row_issues,
        })
    return rows, issues


def _coverage(snapshot: dict, a: str, b: str, *, all_time: bool = False) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    for account in snapshot["accounts"]:
        for stream in _REQUIRED_STREAMS:
            sources, source_issues = _coverage_sources(snapshot, account, stream)
            reasons.extend(source_issues)
            if not sources:
                continue
            cursor_start = _dt(a)
            if all_time:
                opened = [r.get("opened") for r in snapshot["coverage"]
                          if r["account"] == account and r["stream"] == stream and r["ref"]["source"] in sources and r.get("opened")]
                if not opened:
                    reasons.append(f"unknown opening date for {account} {stream}")
                    continue
                cursor_start = min(_dt(v) for v in opened)
            for source in sorted(sources):
                rows = [r for r in snapshot["coverage"] if r["account"] == account and r["stream"] == stream
                        and r["ref"]["source"] == source]
                intervals = sorted(rows, key=lambda row: (_dt(row["from"]), _dt(row["to"]), row["ref"]["id"]))
                cursor = cursor_start
                for row in intervals:
                    start, end = _dt(row["from"]), _dt(row["to"])
                    if not row["complete"] or _dt(row["ref"]["received"]) < end or end < start or end < cursor:
                        continue
                    if start > cursor:
                        break
                    cursor = max(cursor, end)
                    if cursor >= _dt(b):
                        break
                if cursor < _dt(b):
                    reasons.append(f"incomplete {stream} coverage for {account} source {source}")
    return not reasons, reasons


def _interval_covered(rows: list[dict], start: datetime, end: datetime) -> bool:
    if not rows:
        return False
    cursor = start
    covered = False
    for row in sorted(rows, key=lambda item: (_dt(item["from"]), _dt(item["to"]), item["ref"]["id"])):
        left, right = _dt(row["from"]), _dt(row["to"])
        if not row["complete"] or right < left or _dt(row["ref"]["received"]) < right or right < cursor:
            continue
        if left > cursor:
            return False
        covered = True
        cursor = max(cursor, right)
        if cursor >= end:
            return True
    return covered and cursor >= end


def _coverage_gap(rows: list[dict], start: datetime, end: datetime) -> tuple[datetime, datetime] | None:
    cursor = start
    for row in sorted(rows, key=lambda item: (_dt(item["from"]), _dt(item["to"]), item["ref"]["id"])):
        left, right = _dt(row["from"]), _dt(row["to"])
        if not row["complete"] or right < left or _dt(row["ref"]["received"]) < right or right < cursor:
            continue
        if left > cursor:
            return cursor, min(left, end)
        cursor = max(cursor, right)
        if cursor >= end:
            return None
    if cursor < end or not rows:
        return cursor, end
    return None


def _account_sources(snapshot: dict, account: str) -> set[str]:
    sources = {row["ref"]["source"] for row in snapshot["events"] if row["account"] == account}
    sources.update(row["ref"]["source"] for boundary_name in ("a", "b")
                   for group in ("cash", "positions", "bankNav")
                   for row in snapshot[boundary_name][group] if row["account"] == account)
    sources.update(row["ref"]["source"] for row in snapshot.get("initialLots", []) if row["account"] == account)
    return sources


def _stream_sources(snapshot: dict, account: str, stream: str) -> set[str]:
    if stream == "events":
        return {row["ref"]["source"] for row in snapshot["events"] if row["account"] == account}
    if stream == "cash":
        return {row["ref"]["source"] for name in ("a", "b") for group in ("cash", "bankNav")
                for row in snapshot[name][group] if row["account"] == account}
    if stream == "positions":
        sources = {row["ref"]["source"] for name in ("a", "b") for row in snapshot[name]["positions"]
                   if row["account"] == account}
        sources.update(row["ref"]["source"] for row in snapshot["events"]
                       if row["account"] == account and row["kind"] in ("fill", "securityTransfer"))
        return sources
    if stream == "marks":
        uids = {row["uid"] for name in ("a", "b") for row in snapshot[name]["positions"] if row["account"] == account}
        uids.update(row["uid"] for row in snapshot.get("initialLots", []) if row["account"] == account)
        return {row["ref"]["source"] for name in ("a", "b") for row in snapshot[name]["marks"]
                if row["uid"] in uids}
    if stream == "initialLots":
        return {row["ref"]["source"] for row in snapshot.get("initialLots", []) if row["account"] == account}
    return set()


def _coverage_sources(snapshot: dict, account: str, stream: str) -> tuple[set[str], list[str]]:
    rows = [row for row in snapshot["coverage"] if row["account"] == account and row["stream"] == stream]
    actual = _stream_sources(snapshot, account, stream)
    if not actual:
        actual = _account_sources(snapshot, account)
    sources = {row["ref"]["source"] for row in rows}
    issues: list[str] = []
    if not rows:
        return set(), [f"missing {stream} coverage for {account}"]
    if not sources or not sources.issubset(actual) or not actual.intersection(sources):
        issues.append(f"unbound {stream} coverage source for {account}: coverage {sorted(sources)}, facts {sorted(actual)}")
        return set(), issues
    missing = actual - sources
    if missing:
        issues.append(f"{stream} facts lack matching coverage source for {account}: {sorted(missing)}")
    return actual & sources, issues


def _boundary_evidence_valid(boundary: dict) -> bool:
    at = _dt(boundary["at"])
    return (all(_dt(row["ref"]["effective"]) == at and _dt(row["ref"]["received"]) >= at
                for name in ("cash", "positions", "marks", "bankNav") for row in boundary[name])
            and all(dec(row["price"]) > 0 for row in boundary["marks"]))


def _event_order(event: dict) -> tuple[datetime, int]:
    return (_dt(event["ref"]["effective"]), int(event["sequence"]))


def _event_fact_key(snapshot: dict, event: dict) -> tuple[str, str, str, str]:
    return (snapshot["env"], event["account"], event["ref"]["source"], event["ref"]["id"])


def _refund_issues(snapshot: dict) -> tuple[set[tuple[str, str, str, str]], list[str]]:
    """Return invalid refund IDs; refunds must be cumulative, linked, and provenance-backed."""
    invalid: set[tuple[str, str, str, str]] = set()
    issues: list[str] = []
    events = snapshot["events"]
    for kind in ("fee", "tax"):
        rows = [event for event in events if event["kind"] == kind]
        refunds: dict[tuple[str, str, str, str, str, str], list[dict]] = defaultdict(list)
        for event in rows:
            if dec(event["cash"]) > 0:
                refunds[(snapshot["env"], event["account"], event["ref"]["source"], kind,
                         event["currency"], event.get("link", ""))].append(event)
        for (env, account, source, _kind, currency, link), group in refunds.items():
            charges = [event for event in rows if event["account"] == account and event["currency"] == currency
                       and event["ref"]["source"] == source
                       and event.get("link") == link and dec(event["cash"]) < 0]
            if not link or len(charges) != 1:
                invalid.update(_event_fact_key(snapshot, event) for event in group)
                issues.append(f"{kind} refund {env}/{account}/{source}/{currency}/{link or '<unlinked>'} lacks a unique preceding charge")
                continue
            charge = charges[0]
            source = charge["ref"]["source"]
            charge_order = _event_order(charge)
            stream_rows = [row for row in snapshot["coverage"] if row["account"] == account
                           and row["stream"] == "events" and row["ref"]["source"] == source]
            total = ZERO
            for refund in sorted(group, key=lambda event: (*_event_order(event), event["ref"]["id"])):
                refund_order = _event_order(refund)
                total += dec(refund["cash"])
                refund_at = refund_order[0]
                if (refund["ref"]["source"] != source or refund_order <= charge_order or total > -dec(charge["cash"])
                        or not _interval_covered(stream_rows, charge_order[0], refund_at)):
                    invalid.add(_event_fact_key(snapshot, refund))
                    issues.append(f"{kind} refund {env}/{account}/{source}/{currency}/{link} lacks a preceding charge, order, or continuous history")
    return invalid, issues


def _opening_dates(snapshot: dict) -> tuple[dict[str, datetime], list[str]]:
    by_account: dict[str, set[datetime]] = defaultdict(set)
    for row in snapshot["coverage"]:
        if row.get("opened"):
            by_account[row["account"]].add(_dt(row["opened"]))
    result: dict[str, datetime] = {}
    issues: list[str] = []
    first_events: dict[str, datetime] = {}
    for event in snapshot["events"]:
        at = _dt(event["ref"]["effective"])
        account = event["account"]
        first_events[account] = min(first_events.get(account, at), at)
    b_dt = _dt(snapshot["b"]["at"])
    for account in snapshot["accounts"]:
        dates = by_account.get(account, set())
        if len(dates) > 1:
            issues.append(f"conflicting account opening dates for {account}")
            continue
        if not dates:
            continue
        opened = next(iter(dates))
        result[account] = opened
        if opened > b_dt:
            issues.append(f"account opening for {account} is after report end")
        first = first_events.get(account)
        if first is not None and first < opened:
            issues.append(f"account activity for {account} precedes its declared opening")
    return result, issues


def _zero_before_opening(snapshot: dict, account: str, opened: datetime) -> tuple[bool, list[str]]:
    a = _dt(snapshot["a"]["at"])
    if opened <= a:
        return True, []
    issues: list[str] = []
    if opened > _dt(snapshot["b"]["at"]):
        return False, [f"account {account} opens after report end"]
    cash_rows = [row for row in snapshot["a"]["cash"] if row["account"] == account]
    if any(dec(row["amount"]) != 0 for row in cash_rows):
        issues.append(f"nonzero cash for {account} before its opening")
    positions = [row for row in snapshot["a"]["positions"] if row["account"] == account]
    if any(dec(row["quantity"]) != 0 for row in positions):
        issues.append(f"nonzero position for {account} before its opening")
    nav_rows = [row for row in snapshot["a"]["bankNav"] if row["account"] == account]
    if not nav_rows or any(dec(row["amount"]) != 0 for row in nav_rows):
        issues.append(f"opening NAV for {account} does not prove a zero state before opening")
    if any(_dt(event["ref"]["effective"]) < opened for event in snapshot["events"] if event["account"] == account):
        issues.append(f"economic activity for {account} precedes its declared opening")
    for stream in _REQUIRED_STREAMS:
        sources, source_issues = _coverage_sources(snapshot, account, stream)
        issues.extend(source_issues)
        if not sources or any(not _interval_covered(
                [row for row in snapshot["coverage"] if row["account"] == account and row["stream"] == stream
                 and row["ref"]["source"] == source], a, opened) for source in sources):
            issues.append(f"no continuous {stream} proof of zero state for {account} before opening")
    return not issues, sorted(set(issues))


def _initial_lot_transfer_proven(snapshot: dict, lot: dict, opened: datetime, at_a: datetime,
                                coverage_problems: list[str] | None = None,
                                proof_problems: list[str] | None = None) -> bool:
    """Prove one transferred opening lot against a source-account FIFO replay."""
    link = lot.get("transferLink")
    acquired_ref = lot.get("acquiredRef")
    if (not isinstance(link, str) or not link or not isinstance(acquired_ref, str) or not acquired_ref
            or not isinstance(lot.get("ref"), dict) or not isinstance(lot.get("account"), str)
            or not isinstance(lot.get("uid"), str) or not lot["uid"]):
        return False
    source = lot["ref"]["source"]
    pair = [event for event in snapshot["events"] if event["kind"] == "securityTransfer"
            and event["ref"]["source"] == source and event.get("link") == link]
    if len(pair) != 2:
        return False
    for event in pair:
        missing = [field for field in ("account", "ref", "link", "uid", "currency", "quantity", "cash")
                   if field not in event or event[field] is None or event[field] == ""]
        if missing:
            if proof_problems is not None:
                proof_problems.extend(f"securityTransfer {event.get('ref', {}).get('id', '?')} requires {field} for transferred-lot proof"
                                      for field in missing)
            return False
        if (not isinstance(event.get("account"), str)
                or not isinstance(event.get("ref"), dict)
                or not isinstance(event.get("link"), str)
                or not isinstance(event.get("uid"), str)
                or not isinstance(event.get("currency"), str)):
            return False
    if pair[0].get("uid") != lot["uid"] or pair[1].get("uid") != lot["uid"]:
        return False
    outgoing = next((event for event in pair if dec(event["quantity"]) < 0), None)
    incoming = next((event for event in pair if dec(event["quantity"]) > 0), None)
    if (outgoing is None or incoming is None or incoming["account"] != lot["account"]
            or outgoing["account"] == incoming["account"]
            or -dec(outgoing["quantity"]) != dec(incoming["quantity"])
            or dec(incoming["quantity"]) <= 0 or dec(incoming["quantity"]) != dec(lot["quantity"])):
        return False
    moved_at = _dt(incoming["ref"]["effective"])
    openings, opening_issues = _opening_dates(snapshot)
    sender_opened = openings.get(outgoing["account"])
    if (opening_issues or sender_opened is None or _dt(outgoing["ref"]["effective"]) != moved_at
            or moved_at < max(opened, sender_opened) or moved_at > at_a
            or _dt(lot["ref"]["effective"]) < moved_at
            or _dt(lot["ref"]["effective"]) > at_a):
        return False
    if any(dec(event.get("cash", "0")) != 0 for event in pair):
        return False
    if any(row["account"] == outgoing["account"] and row["uid"] == lot["uid"]
           for row in snapshot.get("initialLots", [])):
        # This minimal proof starts from a newly opened, empty sending account.
        return False
    acquisition_key = (snapshot["env"], outgoing["account"], source, acquired_ref)
    acquisitions = [event for event in snapshot["events"]
                    if _event_fact_key(snapshot, event) == acquisition_key]
    if len(acquisitions) != 1:
        if proof_problems is not None:
            proof_problems.append(f"initial lot {lot['ref']['id']} acquiredRef {acquired_ref} does not identify one event for {outgoing['account']} source {source}")
        return False
    acquisition = acquisitions[0]
    if acquisition.get("kind") != "fill":
        if proof_problems is not None:
            proof_problems.append(f"initial lot {lot['ref']['id']} acquiredRef {acquired_ref} points to kind {acquisition.get('kind')}, expected fill")
        return False
    missing_acquisition_fields = [field for field in ("uid", "quantity", "price", "cash", "currency")
                                  if field not in acquisition or acquisition[field] is None or acquisition[field] == ""]
    if missing_acquisition_fields:
        if proof_problems is not None:
            proof_problems.extend(f"acquired event {acquired_ref} requires {field} for transferred-lot proof"
                                  for field in missing_acquisition_fields)
        return False
    if (not isinstance(acquisition.get("uid"), str) or not acquisition["uid"]
            or not isinstance(acquisition.get("currency"), str)
            or not acquisition["currency"] or acquisition["account"] != outgoing["account"]
            or acquisition["uid"] != lot["uid"]
            or dec(acquisition["quantity"]) <= 0 or dec(acquisition["quantity"]) < dec(lot["quantity"])
            or _dt(acquisition["ref"]["effective"]) != _dt(lot["acquired"])
            or _dt(acquisition["ref"]["effective"]) < sender_opened
            or _event_order(acquisition) >= _event_order(outgoing)
            or acquisition["currency"] != lot["currency"]
            or outgoing["currency"] != lot["currency"] or incoming["currency"] != lot["currency"]):
        return False
    if outgoing["ref"]["source"] != incoming["ref"]["source"] or outgoing["ref"]["source"] != acquisition["ref"]["source"]:
        return False
    receiver_opened = openings.get(incoming["account"])
    if receiver_opened is None:
        return False
    for account, start in ((outgoing["account"], sender_opened), (incoming["account"], receiver_opened)):
        sources, source_issues = _coverage_sources(snapshot, account, "events")
        if source_issues or not sources:
            if coverage_problems is not None:
                coverage_problems.extend(source_issues or [f"missing events coverage for {account}"])
            return False
        for relevant_source in sources:
            source_rows = [row for row in snapshot["coverage"] if row["account"] == account
                           and row["stream"] == "events" and row["ref"]["source"] == relevant_source]
            gap = _coverage_gap(source_rows, start, at_a)
            if gap is not None:
                if coverage_problems is not None:
                    coverage_problems.append(
                        f"incomplete events coverage for {account} source {relevant_source} interval [{gap[0].isoformat()}, {gap[1].isoformat()}]")
                return False
    recipient_events = [event for event in snapshot["events"] if event["account"] == incoming["account"]
                        and event.get("uid") == lot["uid"] and _event_order(event) > _event_order(incoming)
                        and _dt(event["ref"]["effective"]) <= at_a]
    if recipient_events:
        return False
    # Replay every source-account fill from its declared opening. A known FIFO queue
    # must show that this specific purchase, rather than a competing older lot, left.
    source_events = sorted((event for event in snapshot["events"]
                            if event["account"] == outgoing["account"] and event.get("uid") == lot["uid"]
                            and sender_opened <= _dt(event["ref"]["effective"])
                            and _event_order(event) <= _event_order(outgoing)),
                           key=lambda event: (*_event_order(event), event["ref"]["id"]))
    queue: deque[list] = deque()
    acquisition_key = _event_fact_key(snapshot, acquisition)
    moved_from_acquisition = ZERO
    for event in source_events:
        if event["kind"] == "fill":
            qty = dec(event["quantity"])
            if qty > 0:
                queue.append([_event_fact_key(snapshot, event) == acquisition_key, qty])
                continue
            if qty == 0:
                continue
            remaining = -qty
        elif event["kind"] == "securityTransfer":
            if event.get("link") != link or event is not outgoing:
                return False
            remaining = -dec(event["quantity"])
            if remaining <= 0:
                return False
        else:
            continue
        while remaining > 0 and queue:
            tagged, available = queue[0]
            take = min(remaining, available)
            if tagged and event is outgoing:
                moved_from_acquisition += take
            available -= take
            remaining -= take
            if available == 0:
                queue.popleft()
            else:
                queue[0][1] = available
        if remaining != 0:
            return False
    if moved_from_acquisition != dec(lot["quantity"]):
        return False
    try:
        price_rub = dec(acquisition["price"]) * _rate(acquisition["currency"], acquisition["ref"]["effective"], _rates(snapshot))
    except (MissingRate, ValueError):
        return False
    return price_rub == dec(lot["unitRub"])


def _initial_lot_accounts(snapshot: dict) -> tuple[set[str], bool, list[str]]:
    """Find accounts whose full inventory at a has an independent complete lot census."""
    at_a = _dt(snapshot["a"]["at"])
    positions = _position_map(snapshot["a"])
    lots = snapshot.get("initialLots", [])
    lot_totals: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
    invalid_lot_accounts: set[str] = set()
    issues: list[str] = []
    for lot in lots:
        lot_totals[(lot["account"], lot["uid"])] += dec(lot["quantity"])
        effective = _dt(lot["ref"]["effective"])
        if (dec(lot["unitRub"]) <= 0 or _dt(lot["acquired"]) > effective or effective > at_a
                or _dt(lot["ref"]["received"]) < effective or not lot.get("currency")):
            invalid_lot_accounts.add(lot["account"])
        marks = [row for name in ("a", "b") for row in snapshot[name]["marks"] if row["uid"] == lot["uid"]]
        if marks and any(row["currency"] != lot.get("currency") for row in marks):
            invalid_lot_accounts.add(lot["account"])
    openings, _ = _opening_dates(snapshot)
    for lot in lots:
        opened = openings.get(lot["account"])
        has_pair_field = "acquiredRef" in lot or "transferLink" in lot
        needs_transfer = _dt(lot["acquired"]) < opened if opened is not None else True
        transfer_coverage_problems: list[str] = []
        proof_problems: list[str] = []
        if opened is None or ((has_pair_field or needs_transfer)
                              and not _initial_lot_transfer_proven(snapshot, lot, opened, at_a,
                                                                   transfer_coverage_problems, proof_problems)):
            invalid_lot_accounts.add(lot["account"])
            issues.extend(transfer_coverage_problems)
            issues.extend(proof_problems)
    pair_counts: dict[tuple[str, str], list[str]] = defaultdict(list)
    for lot in lots:
        if isinstance(lot.get("transferLink"), str) and lot["transferLink"]:
            pair_counts[(lot["ref"]["source"], lot["transferLink"])].append(lot["account"])
    for (source, link), accounts in pair_counts.items():
        if len(accounts) > 1:
            invalid_lot_accounts.update(accounts)
            issues.append(f"security transfer {link} from {source} is reused by multiple initial lots")
    census_sources: dict[str, set[str]] = {}
    for account in snapshot["accounts"]:
        matched, _ = _coverage_sources(snapshot, account, "initialLots")
        census_sources[account] = matched
    census_accounts = {
        row["account"] for row in snapshot["coverage"]
        if row["stream"] == "initialLots" and row["complete"]
        and row["ref"]["source"] in census_sources.get(row["account"], set())
        and _dt(row["from"]) <= at_a == _dt(row["to"])
        and _dt(row["ref"]["effective"]) == at_a
        and _dt(row["ref"]["received"]) >= at_a
    }
    seeded: set[str] = set()
    complete = True
    for account in snapshot["accounts"]:
        account_keys = {key for key, quantity in positions.items() if key[0] == account and quantity != 0}
        account_lot_keys = {key for key, quantity in lot_totals.items() if key[0] == account and quantity != 0}
        if account in census_accounts:
            if account in invalid_lot_accounts:
                complete = False
                issues.append(f"initial lot evidence is invalid for {account}")
                continue
            if any(positions.get(key, ZERO) != lot_totals.get(key, ZERO) for key in account_keys | account_lot_keys):
                complete = False
                issues.append(f"initial lot census does not reconcile to opening positions for {account}")
            elif any(lot["account"] == account for lot in lots) or not account_keys:
                seeded.add(account)
            continue
        if account_lot_keys:
            complete = False
            issues.append(f"initial lots for {account} lack a complete census at boundary a")
            continue
        if not account_keys:
            continue
        opened = openings.get(account)
        event_sources, source_issues = _coverage_sources(snapshot, account, "events")
        issues.extend(source_issues)
        missing_sources = []
        if opened is not None and opened <= at_a:
            for source in sorted(event_sources):
                event_rows = [row for row in snapshot["coverage"] if row["account"] == account
                              and row["stream"] == "events" and row["ref"]["source"] == source]
                gap = _coverage_gap(event_rows, opened, at_a)
                if gap is not None:
                    missing_sources.append(source)
                    issues.append(f"incomplete events coverage for opening inventory of {account} source {source} interval [{gap[0].isoformat()}, {gap[1].isoformat()}]")
        if opened is None or opened > at_a or not event_sources or missing_sources or source_issues:
            complete = False
            if not missing_sources:
                issues.append(f"missing continuous event history or initial lot census for opening inventory of {account}")
    return seeded, complete, issues


def _initial_lot_refs(snapshot: dict, lot: dict) -> tuple[str, ...]:
    refs = {_ref_key(lot["ref"], lot["account"])}
    link, acquired_ref = lot.get("transferLink"), lot.get("acquiredRef")
    if isinstance(link, str) and link and isinstance(acquired_ref, str) and acquired_ref:
        source = lot["ref"]["source"]
        pair = [event for event in snapshot["events"] if event["kind"] == "securityTransfer"
                and event["ref"]["source"] == source and event.get("link") == link]
        refs.update(_ref_key(event["ref"], event["account"]) for event in pair)
        outgoing = next((event for event in pair if dec(event.get("quantity", "0")) < 0), None)
        sender = outgoing["account"] if outgoing else None
        fills = [event for event in snapshot["events"] if event["kind"] == "fill"
                 and event["ref"]["source"] == source and event["ref"]["id"] == acquired_ref
                 and event["account"] == sender]
        refs.update(_ref_key(event["ref"], event["account"]) for event in fills)
        if fills:
            fill = fills[0]
            refs.update(_rate_refs(snapshot, fill["currency"], fill["ref"]["effective"]))
    return tuple(sorted(refs))


def replay(snapshot: dict) -> dict:
    """Replay lots account by account, retaining source refs and realized FIFO."""
    normalized = normalize(snapshot)
    with localcontext() as ctx:
        ctx.prec = 160
        ctx.traps[Inexact] = True
        issues = list(normalized["issues"])
        acquisition_issues = [e["acquisitionIssue"] for e in normalized["events"] if e.get("acquisitionIssue")]
        if acquisition_issues:
            return {"closed": None, "closedRefs": [], "lots": {}, "startPositions": {},
                    "endPositions": {}, "issues": sorted(set(issues + acquisition_issues))}
        if normalized.get("versionConflicts"):
            issues.append("ambiguous fact versions prevent FIFO replay")
            return {"closed": None, "closedRefs": [], "lots": {}, "startPositions": {},
                    "endPositions": {}, "issues": sorted(set(issues))}
        malformed_transfer_issues = [issue for issue in issues
                                     if issue.startswith("securityTransfer ")
                                     or issue.startswith("invalid securityTransfer proof shape")
                                     or issue.startswith("unlinked securityTransfer ")]
        if malformed_transfer_issues:
            return {"closed": None, "closedRefs": [], "lots": {}, "startPositions": {},
                    "endPositions": {}, "issues": sorted(set(issues))}
        seeded_accounts, inventory_complete, inventory_issues = _initial_lot_accounts(normalized)
        issues.extend(inventory_issues)
        if inventory_issues or not inventory_complete:
            return {"closed": None, "closedRefs": [], "lots": {}, "startPositions": {},
                    "endPositions": {}, "issues": sorted(set(issues or ["opening inventory is incomplete"]))}
        try:
            table = _rates(normalized)
        except ValueError as exc:
            table = {}
            issues.append(f"FX table unavailable: {exc}")
        a_at, b_at = normalized["a"]["at"], normalized["b"]["at"]
        at_a, at_b = _dt(a_at), _dt(b_at)
        queues: dict[tuple[str, str], deque[Lot]] = defaultdict(deque)
        closed: Decimal | None = ZERO
        closed_refs: list[str] = []
        events = normalized["events"]

        for initial in normalized.get("initialLots", []):
            if initial["account"] not in normalized["accounts"]:
                issues.append(f"initial lot has unselected account {initial['account']}")
                continue
            if initial["account"] not in seeded_accounts:
                continue
            qty, unit_rub = dec(initial["quantity"]), dec(initial["unitRub"])
            if qty == 0 or unit_rub <= 0 or _dt(initial["acquired"]) > at_a:
                issues.append(f"invalid initial lot {initial['ref']['id']}")
                continue
            initial_key = (initial["account"], initial["uid"])
            _insert_lot(queues[initial_key], Lot(
                qty, unit_rub, initial.get("currency", ""), initial["acquired"],
                _initial_lot_refs(normalized, initial),
                None, initial["account"],
            ), issues, initial_key)

        transfer_groups: dict[str, list[dict]] = defaultdict(list)
        for event in events:
            if event["kind"] == "securityTransfer" and event.get("link"):
                transfer_groups[event["link"]].append(event)
        handled_transfers: set[str] = set()

        def move_pair(link: str, pair: list[dict]) -> None:
            if len(pair) != 2 or pair[0].get("uid") != pair[1].get("uid"):
                issues.append(f"invalid security transfer pair {link}")
                return
            outgoing = next((e for e in pair if dec(e.get("quantity", "0")) < 0), None)
            incoming = next((e for e in pair if dec(e.get("quantity", "0")) > 0), None)
            if outgoing is None or incoming is None:
                issues.append(f"invalid security transfer direction {link}")
                return
            amount = -dec(outgoing["quantity"])
            if amount != dec(incoming["quantity"]):
                issues.append(f"unbalanced security transfer quantity {link}")
                return
            source_key = (outgoing["account"], outgoing["uid"])
            target_key = (incoming["account"], incoming["uid"])
            remaining = amount
            moved: list[Lot] = []
            source = queues[source_key]
            while remaining > 0 and source:
                lot = source[0]
                if lot.quantity <= 0:
                    issues.append(f"cannot transfer short lot {link}")
                    return
                size = min(lot.quantity, remaining)
                moved.append(Lot(size, lot.unit_rub, lot.currency, lot.acquired,
                                 tuple(sorted(set(lot.refs + tuple(_refs(pair))))), lot.sequence, lot.origin_account))
                lot.quantity -= size
                remaining -= size
                if lot.quantity == 0:
                    source.popleft()
            if remaining != 0:
                issues.append(f"security transfer exceeds source position {link}")
                return
            destination = queues[target_key]
            if _dt(incoming["ref"]["effective"]) <= at_a and incoming["account"] in seeded_accounts:
                # The recipient's complete census already includes this transfer.
                return
            merged = list(destination) + moved
            for idx, lot in enumerate(merged):
                for other in merged[idx + 1:]:
                    if _dt(lot.acquired) == _dt(other.acquired):
                        known_order = (lot.origin_account == other.origin_account and lot.sequence is not None
                                       and other.sequence is not None and lot.sequence != other.sequence)
                        if not known_order:
                            issues.append(f"ambiguous FIFO acquisition order in transfer {link} for {target_key[0]} {target_key[1]}")
            merged.sort(key=lambda item: (
                _dt(item.acquired), item.sequence if item.sequence is not None else -1,
                item.origin_account, item.refs,
            ))
            destination.clear()
            destination.extend(merged)

        for event in events:
            effective = _dt(event["ref"]["effective"])
            if effective > at_b:
                continue
            kind = event["kind"]
            if kind == "securityTransfer":
                link = event.get("link", "")
                if effective <= at_a:
                    transfer_accounts = {row["account"] for row in transfer_groups.get(link, [])}
                    if transfer_accounts and transfer_accounts.issubset(seeded_accounts):
                        handled_transfers.add(link)
                        continue
                    transfer_pair = transfer_groups.get(link, [])
                    incoming = next((row for row in transfer_pair if dec(row.get("quantity", "0")) > 0), None)
                    outgoing = next((row for row in transfer_pair if dec(row.get("quantity", "0")) < 0), None)
                    if incoming and incoming["account"] in seeded_accounts and outgoing and outgoing["account"] not in seeded_accounts:
                        if link not in handled_transfers:
                            move_pair(link, transfer_pair)
                            handled_transfers.add(link)
                        continue
                    if transfer_accounts & seeded_accounts:
                        issues.append(f"opening lot census does not cover both accounts in pre-period transfer {link}")
                        handled_transfers.add(link)
                        continue
                if link not in handled_transfers:
                    move_pair(link, transfer_groups.get(link, []))
                    handled_transfers.add(link)
                continue
            if effective <= at_a and event["account"] in seeded_accounts:
                continue
            if kind != "fill":
                continue
            qty, price = dec(event["quantity"]), dec(event["price"])
            try:
                unit_rub = price * _rate(event["currency"], event["ref"]["effective"], table)
                if price <= 0:
                    unit_rub = None
            except MissingRate as exc:
                unit_rub = None
                issues.append(str(exc))
            remaining = qty
            queue = queues[(event["account"], event["uid"])]
            realized = ZERO
            realized_refs: list[str] = []
            while remaining != 0 and queue and (queue[0].quantity > 0) != (remaining > 0):
                lot = queue[0]
                size = min(abs(lot.quantity), abs(remaining))
                side = 1 if lot.quantity > 0 else -1
                realized_refs.extend(lot.refs)
                realized_refs.extend(_rate_refs(normalized, event["currency"], event["ref"]["effective"]))
                if unit_rub is None or lot.unit_rub is None:
                    closed = None
                elif closed is not None:
                    realized += size * side * (unit_rub - lot.unit_rub)
                lot.quantity -= size * side
                remaining += size * side
                if lot.quantity == 0:
                    queue.popleft()
            if remaining != 0:
                if remaining < 0 and event.get("shortConfirmed") is not True:
                    issues.append(f"unconfirmed short opening {event['ref']['id']}")
                _insert_lot(queue, Lot(remaining, unit_rub, event["currency"], event["ref"]["effective"],
                                       tuple(_refs([event]) + _rate_refs(normalized, event["currency"], event["ref"]["effective"])),
                                       int(event["sequence"]), event["account"]), issues,
                            (event["account"], event["uid"]))
            if effective > at_a:
                if closed is not None:
                    closed += realized
                if realized_refs:
                    closed_refs.extend(realized_refs)
                    closed_refs.extend(_refs([event]))

        start_positions = _position_map(normalized["a"])
        end_positions = _position_map(normalized["b"])
        ledger_start = {key: sum((lot.quantity for lot in lots), ZERO) for key, lots in queues.items()}
        # Reconstruct start quantities separately because queues above now hold end state.
        initial_by_key: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
        for initial in normalized.get("initialLots", []):
            if initial["account"] in seeded_accounts:
                initial_by_key[(initial["account"], initial["uid"])] += dec(initial["quantity"])
        # Cross-account security transfers before a also move quantities; full ledger is rebuilt below.
        start_ledger = defaultdict(lambda: ZERO, initial_by_key)
        for event in events:
            if _dt(event["ref"]["effective"]) > at_a:
                break
            if event["account"] in seeded_accounts:
                continue
            if event["kind"] == "fill":
                start_ledger[(event["account"], event["uid"])] += dec(event["quantity"])
            elif event["kind"] == "securityTransfer":
                start_ledger[(event["account"], event["uid"])] += dec(event.get("quantity", "0"))
        for key in set(start_positions) | set(start_ledger):
            if start_positions.get(key, ZERO) != start_ledger.get(key, ZERO):
                issues.append(f"opening position mismatch for {key[0]} {key[1]}")
        for key in set(end_positions) | set(ledger_start):
            if end_positions.get(key, ZERO) != ledger_start.get(key, ZERO):
                issues.append(f"ending position mismatch for {key[0]} {key[1]}")

        return {
            "closed": closed,
            "closedRefs": sorted(set(closed_refs)),
            "lots": {key: list(value) for key, value in queues.items()},
            "startPositions": start_positions,
            "endPositions": end_positions,
            "issues": sorted(set(issues)),
        }


def _metric(value: Decimal | None, formula: str, refs: list[str] | None = None, issues: list[str] | None = None) -> dict:
    return {"value": _s(value), "formula": formula, "refs": sorted(set(refs or [])), "issues": sorted(set(issues or []))}


def _ambiguous_version_report(normalized: dict, digest: str) -> dict:
    conflicts = normalized["versionConflicts"]
    refs = sorted({variant["reference"] for group in conflicts for variant in group["variants"]})
    report_issues = list(normalized["issues"])
    for group in conflicts:
        scope = "|".join(part for part in group["scope"] if part)
        variants = ", ".join(row["reference"] for row in group["variants"])
        causes = ", ".join(group["reasons"])
        report_issues.append(f"ambiguous {group['label']} fact {scope}: {causes}; variants: {variants}")
    formulas = {
        "closed": "FIFO realized quantity × signed price difference in RUB",
        "openStart": "signed boundary quantity × (boundary mark RUB − FIFO unit basis RUB)",
        "openEnd": "signed boundary quantity × (boundary mark RUB − FIFO unit basis RUB)",
        "dividends": "sum gross dividend postings converted at each effective-date rate",
        "coupons": "sum gross coupon postings converted at each effective-date rate",
        "fees": "negative of signed fee postings; linked refunds reduce fees",
        "taxes": "negative of actually withheld tax postings; linked refunds reduce taxes",
        "cashFx": "opening cash × rate change + signed cash flows × (end rate − event rate) + exchange legs valued in RUB at event rates",
        "navStart": "independent cash plus marked securities at boundary a in RUB",
        "navEnd": "independent cash plus marked securities at boundary b in RUB",
        "funding": "positive selected-account external funding in RUB",
        "withdrawals": "positive selected-account external withdrawals in RUB",
        "detail": "closed + openEnd − openStart + dividends + coupons − fees − taxes + cashFx",
        "control": "navEnd − navStart − funding + withdrawals",
        "delta": "detail − control; exact value must be zero",
        "bankNavStart": "broker-reported estimate at a",
        "bankNavEnd": "broker-reported estimate at b",
    }
    metrics = {name: {"value": None, "displayRub": None, "formula": formula,
                      "refs": refs, "issues": sorted(set(report_issues))}
               for name, formula in formulas.items()}
    return {
        "method": "fifo-rub-1", "snapshotHash": digest, "allTime": False,
        "totalRub": None, "metrics": metrics, "issues": sorted(set(report_issues)),
        "displayTotalRub": None, "displayAdjustmentRub": None,
        "holdings": [], "cashReconciliation": [], "versionConflicts": conflicts,
    }


def _evidence_refusal_report(normalized: dict, digest: str, reasons: list[str]) -> dict:
    refs = sorted({
        _ref_key(row["ref"], row.get("account"))
        for group in (normalized["events"], normalized["rates"], normalized["coverage"], normalized["initialLots"],
                      *(normalized[name][key] for name in ("a", "b") for key in ("cash", "positions", "marks", "bankNav")))
        for row in group if isinstance(row, dict) and isinstance(row.get("ref"), dict)
    })
    report_issues = sorted(set(normalized.get("issues", []) + reasons))
    metrics = {name: {"value": None, "displayRub": None, "formula": formula,
                      "refs": refs, "issues": report_issues}
               for name, formula in _formulas().items()}
    return {"method": "fifo-rub-1", "snapshotHash": digest, "allTime": False,
            "totalRub": None, "displayTotalRub": None, "displayAdjustmentRub": None,
            "metrics": metrics, "issues": report_issues, "holdings": [], "cashReconciliation": [],
            "versionConflicts": normalized.get("versionConflicts", [])}
def calculate(snapshot: dict) -> dict:
    """Calculate an exact, evidence-linked report from a normalized snapshot."""
    try:
        return _calculate(snapshot)
    except DecimalException as exc:
        try:
            normalized = normalize(snapshot)
        except DecimalException:
            normalized = snapshot
        digest = hashlib.sha256(canonical(normalized)).hexdigest()
        reason = f"precision failure: {type(exc).__name__} while calculating exact report"
        evidence_rows = []
        for group in ("events", "rates", "coverage", "initialLots"):
            rows = normalized.get(group, []) if isinstance(normalized, dict) else []
            if isinstance(rows, list):
                evidence_rows.extend(rows)
        for boundary_name in ("a", "b"):
            boundary = normalized.get(boundary_name, {}) if isinstance(normalized, dict) else {}
            if isinstance(boundary, dict):
                for group in ("cash", "positions", "marks", "bankNav"):
                    rows = boundary.get(group, [])
                    if isinstance(rows, list):
                        evidence_rows.extend(rows)
        refs = sorted({_ref_key(row["ref"], row.get("account")) for row in evidence_rows
                       if isinstance(row, dict) and isinstance(row.get("ref"), dict)})
        report_issues = sorted(set([reason] + normalized.get("issues", [])))
        formulas = _formulas()
        metrics = {name: {"value": None, "displayRub": None, "formula": formula,
                          "refs": refs, "issues": report_issues} for name, formula in formulas.items()}
        conflicts = normalized.get("versionConflicts", []) if isinstance(normalized, dict) else []
        return {"method": "fifo-rub-1", "snapshotHash": digest, "allTime": False,
                "totalRub": None, "displayTotalRub": None, "displayAdjustmentRub": None,
                "metrics": metrics, "issues": report_issues,
                "holdings": [], "cashReconciliation": [], "versionConflicts": conflicts}


def _formulas() -> dict[str, str]:
    return {
        "closed": "FIFO realized quantity × signed price difference in RUB",
        "openStart": "signed boundary quantity × (boundary mark RUB − FIFO unit basis RUB)",
        "openEnd": "signed boundary quantity × (boundary mark RUB − FIFO unit basis RUB)",
        "dividends": "sum gross dividend postings converted at each effective-date rate",
        "coupons": "sum gross coupon postings converted at each effective-date rate",
        "fees": "negative of signed fee postings; linked refunds reduce fees",
        "taxes": "negative of actually withheld tax postings; linked refunds reduce taxes",
        "cashFx": "cash-flow and exchange legs valued at effective-date rates",
        "navStart": "independent cash plus marked securities at boundary a in RUB",
        "navEnd": "independent cash plus marked securities at boundary b in RUB",
        "funding": "positive selected-account external funding in RUB",
        "withdrawals": "positive selected-account external withdrawals in RUB",
        "detail": "closed + openEnd − openStart + dividends + coupons − fees − taxes + cashFx",
        "control": "navEnd − navStart − funding + withdrawals",
        "delta": "detail − control; exact value must be zero",
        "bankNavStart": "broker-reported estimate at a",
        "bankNavEnd": "broker-reported estimate at b",
    }


def _calculate(snapshot: dict) -> dict:
    """Implementation; DecimalException is handled only by calculate()."""
    normalized = normalize(snapshot)
    digest = hashlib.sha256(canonical(normalized)).hexdigest()
    if normalized.get("versionConflicts"):
        return _ambiguous_version_report(normalized, digest)
    malformed_transfer_issues = [issue for issue in normalized["issues"]
                                 if issue.startswith("invalid securityTransfer proof shape")]
    acquisition_issues = [e["acquisitionIssue"] for e in normalized["events"] if e.get("acquisitionIssue")]
    refusal_issues = malformed_transfer_issues + acquisition_issues
    if refusal_issues:
        return _evidence_refusal_report(normalized, digest, refusal_issues)
    with localcontext() as ctx:
        ctx.prec = 160
        ctx.traps[Inexact] = True
        gate_issues = list(normalized["issues"])
        if not _boundary_evidence_valid(normalized["a"]):
            gate_issues.append("invalid evidence for boundary a")
        if not _boundary_evidence_valid(normalized["b"]):
            gate_issues.append("invalid evidence for boundary b")
        for account in normalized["accounts"]:
            opening_map, opening_issues = _opening_dates(normalized)
            gate_issues.extend(opening_issues)
            opened = opening_map.get(account)
            if opened is not None and _dt(normalized["a"]["at"]) < opened <= _dt(normalized["b"]["at"]):
                zero, zero_issues = _zero_before_opening(normalized, account, opened)
                if not zero:
                    gate_issues.extend(zero_issues)
            for stream in (*_REQUIRED_STREAMS, "initialLots"):
                _sources, source_issues = _coverage_sources(normalized, account, stream)
                gate_issues.extend(issue for issue in source_issues
                                   if issue.startswith("unbound ") or "facts lack matching coverage source" in issue)
        invalid_refunds, refund_problems = _refund_issues(normalized)
        gate_issues.extend(refund_problems)
        _seeded, inventory_complete, inventory_problems = _initial_lot_accounts(normalized)
        if not inventory_complete:
            gate_issues.extend(inventory_problems)
        if gate_issues:
            return _evidence_refusal_report(normalized, digest, gate_issues)
        report_issues = list(normalized["issues"])
        a_at, b_at = normalized["a"]["at"], normalized["b"]["at"]
        a_dt, b_dt = _dt(a_at), _dt(b_at)
        try:
            table = _rates(normalized)
        except ValueError as exc:
            table = {}
            report_issues.append(str(exc))

        period_events = [e for e in normalized["events"] if a_dt < _dt(e["ref"]["effective"]) <= b_dt]
        report_issues.extend(refund_problems)
        if _boundary_evidence_valid(normalized["a"]) and _boundary_evidence_valid(normalized["b"]):
            cash_reconciliation, cash_reconciliation_issues = _cash_reconciliation(normalized, period_events)
            report_issues.extend(cash_reconciliation_issues)
        else:
            cash_reconciliation = []
            report_issues.append("cash reconciliation unavailable because boundary evidence is invalid or future-dated")
        replay_result = replay(normalized)
        report_issues.extend(replay_result["issues"])
        report_issues.extend(inventory_problems)

        event_values: dict[str, Decimal | None] = {"dividends": ZERO, "coupons": ZERO, "fees": ZERO, "taxes": ZERO,
                                                   "funding": ZERO, "withdrawals": ZERO}
        event_refs: dict[str, list[str]] = defaultdict(list)
        for event in period_events:
            kind = event["kind"]
            if kind not in ("dividend", "coupon", "fee", "tax", "fund", "withdraw"):
                continue
            metric_name = {"dividend": "dividends", "coupon": "coupons", "fee": "fees",
                           "tax": "taxes", "fund": "funding", "withdraw": "withdrawals"}[kind]
            event_refs[metric_name].extend(_refs([event]))
            event_refs[metric_name].extend(_rate_refs(normalized, event["currency"], event["ref"]["effective"]))
            if kind in ("fee", "tax") and _event_fact_key(normalized, event) in invalid_refunds:
                event_values[metric_name] = None
                continue
            try:
                rub = dec(event["cash"]) * _rate(event["currency"], event["ref"]["effective"], table)
            except MissingRate as exc:
                event_values[metric_name] = None
                report_issues.append(str(exc))
                continue
            sign = -ONE if kind in ("fee", "tax", "withdraw") else ONE
            event_values[metric_name] = None if event_values[metric_name] is None else event_values[metric_name] + sign * rub

        def boundary_nav(boundary: dict) -> tuple[Decimal | None, list[str], list[str], dict[tuple[str, str], Decimal]]:
            total = ZERO
            refs: list[str] = []
            problems: list[str] = []
            cash_by_key = _cash_map(boundary)
            if not _boundary_evidence_valid(boundary):
                problems.append(f"invalid or future boundary evidence at {boundary['at']}")
                return None, [], problems, cash_by_key
            for row in boundary["cash"]:
                refs.extend(_refs([row]))
                refs.extend(_rate_refs(normalized, row["currency"], boundary["at"]))
                try:
                    total += dec(row["amount"]) * _rate(row["currency"], boundary["at"], table)
                except MissingRate as exc:
                    problems.append(str(exc))
            positions = _position_map(boundary)
            marks = _mark_map(boundary)
            for key, quantity in positions.items():
                if quantity == 0:
                    continue
                if key[1] not in marks:
                    refs.extend(_refs([r for r in boundary["positions"] if (r["account"], r["uid"]) == key]))
                    problems.append(f"missing mark for {key[1]} at {boundary['at']}")
                    continue
                price, currency, mark_rows = marks[key[1]]
                if price is None:
                    refs.extend(_refs([r for r in boundary["positions"] if (r["account"], r["uid"]) == key]))
                    refs.extend(_refs(mark_rows))
                    refs.extend(_rate_refs(normalized, currency, boundary["at"]))
                    problems.append(f"conflicting marks for uid {key[1]} at {boundary['at']}")
                    continue
                refs.extend(_refs([r for r in boundary["positions"] if (r["account"], r["uid"]) == key]))
                refs.extend(_refs(mark_rows))
                refs.extend(_rate_refs(normalized, currency, boundary["at"]))
                try:
                    total += quantity * price * _rate(currency, boundary["at"], table)
                except MissingRate as exc:
                    problems.append(str(exc))
            return (None if problems else total), sorted(set(refs)), problems, cash_by_key

        nav_a, nav_a_refs, nav_a_problems, cash_a = boundary_nav(normalized["a"])
        nav_b, nav_b_refs, nav_b_problems, _cash_b = boundary_nav(normalized["b"])
        report_issues.extend(nav_a_problems + nav_b_problems)

        def open_value(boundary: dict, lots_by_key: dict, label: str) -> tuple[Decimal | None, list[str], list[str]]:
            positions = _position_map(boundary)
            marks = _mark_map(boundary)
            total = ZERO
            refs: list[str] = []
            problems: list[str] = []
            keys = set(positions) | set(lots_by_key)
            for key in keys:
                quantity = positions.get(key, ZERO)
                lots = lots_by_key.get(key, [])
                ledger_qty = sum((lot.quantity for lot in lots), ZERO)
                if quantity != ledger_qty:
                    problems.append(f"{label} position differs from FIFO lots for {key[0]} {key[1]}")
                    continue
                if quantity == 0:
                    continue
                if key[1] not in marks:
                    problems.append(f"missing mark for {key[1]} at {boundary['at']}")
                    continue
                price, currency, mark_rows = marks[key[1]]
                refs.extend(_refs([r for r in boundary["positions"] if (r["account"], r["uid"]) == key]))
                refs.extend(_refs(mark_rows))
                refs.extend(ref for lot in lots for ref in lot.refs)
                if price is not None and price <= 0:
                    problems.append(f"unsupported non-positive share mark for {key[1]} at {boundary['at']}")
                    continue
                refs.extend(_rate_refs(normalized, currency, boundary["at"]))
                if any(lot.unit_rub is None for lot in lots):
                    problems.append(f"missing FIFO basis for {key[0]} {key[1]} at {boundary['at']}")
                    continue
                basis = sum((lot.quantity * lot.unit_rub for lot in lots), ZERO)
                if price is None:
                    problems.append(f"conflicting marks for uid {key[1]} at {boundary['at']}")
                    continue
                try:
                    market = quantity * price * _rate(currency, boundary["at"], table)
                    total += market - basis
                except MissingRate as exc:
                    problems.append(str(exc))
            return (None if problems else total), sorted(set(refs)), problems

        # Replay the same history again at boundary a to retain the exact opening lots.
        start_snapshot = deepcopy(normalized)
        start_snapshot["b"] = deepcopy(normalized["a"])
        start_snapshot["events"] = [e for e in normalized["events"] if _dt(e["ref"]["effective"]) <= a_dt]
        start_moscow = _moscow_date(a_at)
        start_snapshot["rates"] = [rate for rate in normalized["rates"] if rate["date"] <= start_moscow]
        start_lots = replay(start_snapshot)["lots"]
        end_lots = replay_result["lots"]
        open_a, open_a_refs, open_a_problems = open_value(normalized["a"], start_lots, "start")
        open_b, open_b_refs, open_b_problems = open_value(normalized["b"], end_lots, "end")
        report_issues.extend(open_a_problems + open_b_problems)

        cash_fx = ZERO
        cash_fx_refs: list[str] = []
        cash_fx_problems: list[str] = []
        currencies = {currency for _, currency in cash_a} | {e["currency"] for e in period_events}
        for currency in currencies:
            cash_fx_refs.extend(_refs([row for row in normalized["a"]["cash"] if row["currency"] == currency]))
            cash_fx_refs.extend(_refs([e for e in period_events if e["currency"] == currency and e["kind"] != "securityTransfer"]))
            cash_fx_refs.extend(_rate_refs(normalized, currency, a_at))
            cash_fx_refs.extend(_rate_refs(normalized, currency, b_at))
            for event in period_events:
                if event["currency"] == currency and event["kind"] != "securityTransfer":
                    cash_fx_refs.extend(_rate_refs(normalized, currency, event["ref"]["effective"]))
            try:
                rate_a = _rate(currency, a_at, table)
                rate_b = _rate(currency, b_at, table)
                opening = sum((amount for (account, cur), amount in cash_a.items() if cur == currency), ZERO)
                cash_fx += opening * (rate_b - rate_a)
                for event in period_events:
                    if event["currency"] == currency and event["kind"] != "securityTransfer":
                        cash_fx += dec(event["cash"]) * (rate_b - _rate(currency, event["ref"]["effective"], table))
            except MissingRate as exc:
                cash_fx_problems.append(str(exc))
        if cash_fx_problems:
            cash_fx_value: Decimal | None = None
            report_issues.extend(cash_fx_problems)
        else:
            cash_fx_value = cash_fx

        # An exchange uses real cash legs; record their official-RUB difference at trade time.
        fx_pairs: dict[str, list[dict]] = defaultdict(list)
        for event in period_events:
            if event["kind"] == "fx" and event.get("link"):
                fx_pairs[event["link"]].append(event)
        for link, pair in fx_pairs.items():
            if len(pair) != 2:
                cash_fx_value = None
                report_issues.append(f"cannot value incomplete FX pair {link}")
                continue
            try:
                exchange_rub = sum((dec(event["cash"]) * _rate(event["currency"], event["ref"]["effective"], table)
                                    for event in pair), ZERO)
                if cash_fx_value is not None:
                    cash_fx_value += exchange_rub
                for event in pair:
                    cash_fx_refs.extend(_refs([event]))
                    cash_fx_refs.extend(_rate_refs(normalized, event["currency"], event["ref"]["effective"]))
            except MissingRate as exc:
                cash_fx_value = None
                report_issues.append(str(exc))

        # Compare independently reported bank NAV values to reconstructed boundary NAV.
        bank_values: list[Decimal | None] = []
        bank_refs: list[list[str]] = []
        bank_problems: list[list[str]] = []
        for boundary, nav, label in ((normalized["a"], nav_a, "start"), (normalized["b"], nav_b, "end")):
            value = ZERO
            refs: list[str] = []
            problems: list[str] = []
            for row in boundary["bankNav"]:
                refs.extend(_refs([row]))
                refs.extend(_rate_refs(normalized, row["currency"], boundary["at"]))
                try:
                    value += dec(row["amount"]) * _rate(row["currency"], boundary["at"], table)
                except MissingRate as exc:
                    problems.append(str(exc))
            if boundary["bankNav"] and nav is not None and value != nav:
                problems.append(f"bank NAV differs from independently valued {label} boundary by {_s(value - nav)} RUB")
            bank_values.append(None if problems or not boundary["bankNav"] else value)
            bank_refs.append(refs)
            bank_problems.append(problems)
        report_issues.extend(problem for group in bank_problems for problem in group)

        coverage_period, coverage_problems = _coverage(normalized, a_at, b_at)
        report_issues.extend(coverage_problems)
        coverage_all, all_time_problems = _coverage(normalized, a_at, b_at, all_time=True)
        # The start boundary must coincide with the proved opening of every account for all-time.
        opening_map, opening_problems = _opening_dates(normalized)
        report_issues.extend(opening_problems)
        opening_dates = list(opening_map.values())
        opening_window_proven = len(opening_map) == len(normalized["accounts"])
        for account, opened in opening_map.items():
            if not a_dt <= opened <= b_dt:
                opening_window_proven = False
            if opened > a_dt:
                zero, _ = _zero_before_opening(normalized, account, opened)
                opening_window_proven = opening_window_proven and zero
            elif any(_dt(event["ref"]["effective"]) <= a_dt for event in normalized["events"]
                     if event["account"] == account):
                # The (a,b] convention would otherwise omit activity at the opening boundary.
                opening_window_proven = False
        all_time_proven = bool(coverage_all and opening_window_proven)
        if not all_time_proven:
            all_time_problems.append("selected period does not begin at a proven opening of every selected account")

        closed = replay_result["closed"] if inventory_complete else None
        if not inventory_complete:
            open_a = None
            open_b = None
        metric_values: dict[str, Decimal | None] = {
            "closed": closed,
            "openStart": open_a,
            "openEnd": open_b,
            "dividends": event_values["dividends"],
            "coupons": event_values["coupons"],
            "fees": event_values["fees"],
            "taxes": event_values["taxes"],
            "cashFx": cash_fx_value,
            "navStart": nav_a,
            "navEnd": nav_b,
            "funding": event_values["funding"],
            "withdrawals": event_values["withdrawals"],
        }
        needed = (metric_values["closed"], open_a, open_b, event_values["dividends"], event_values["coupons"],
                  event_values["fees"], event_values["taxes"], cash_fx_value)
        detail = None if any(value is None for value in needed) else (
            closed + open_b - open_a + event_values["dividends"] + event_values["coupons"]
            - event_values["fees"] - event_values["taxes"] + cash_fx_value
        )
        control = None if nav_a is None or nav_b is None or event_values["funding"] is None or event_values["withdrawals"] is None else (
            nav_b - nav_a - event_values["funding"] + event_values["withdrawals"]
        )
        delta = None if detail is None or control is None else detail - control
        if delta is not None and delta != 0:
            report_issues.append(f"independent reconciliation mismatch: detail-control={_s(delta)} RUB")
        if not coverage_period:
            report_issues.extend(coverage_problems)
        if normalized["issues"]:
            report_issues.extend(normalized["issues"])
        complete = (coverage_period and not normalized["issues"] and not replay_result["issues"]
                    and not report_issues and detail is not None and control is not None and delta == 0)
        all_time = bool(all_time_proven and complete)
        total = detail if complete else None

        formulas = {
            "closed": "FIFO realized quantity × signed price difference in RUB",
            "openStart": "signed boundary quantity × (boundary mark RUB − FIFO unit basis RUB)",
            "openEnd": "signed boundary quantity × (boundary mark RUB − FIFO unit basis RUB)",
            "dividends": "sum gross dividend postings converted at each effective-date rate",
            "coupons": "sum gross coupon postings converted at each effective-date rate",
            "fees": "negative of signed fee postings; linked refunds reduce fees",
            "taxes": "negative of actually withheld tax postings; linked refunds reduce taxes",
            "cashFx": "opening cash × rate change + signed cash flows × (end rate − event rate) + exchange legs valued in RUB at event rates",
            "navStart": "independent cash plus marked securities at boundary a in RUB",
            "navEnd": "independent cash plus marked securities at boundary b in RUB",
            "funding": "positive selected-account external funding in RUB",
            "withdrawals": "positive selected-account external withdrawals in RUB",
            "detail": "closed + openEnd − openStart + dividends + coupons − fees − taxes + cashFx",
            "control": "navEnd − navStart − funding + withdrawals",
            "delta": "detail − control; exact value must be zero",
        }
        metric_refs = {
            "closed": replay_result["closedRefs"], "openStart": open_a_refs, "openEnd": open_b_refs,
            "dividends": event_refs["dividends"], "coupons": event_refs["coupons"],
            "fees": event_refs["fees"], "taxes": event_refs["taxes"], "cashFx": cash_fx_refs,
            "navStart": nav_a_refs, "navEnd": nav_b_refs, "funding": event_refs["funding"],
            "withdrawals": event_refs["withdrawals"],
        }
        metrics = {name: _metric(value, formulas[name], metric_refs.get(name), report_issues)
                   for name, value in metric_values.items()}
        metrics["detail"] = _metric(detail, formulas["detail"], sum(metric_refs.values(), []), report_issues)
        metrics["control"] = _metric(control, formulas["control"], nav_a_refs + nav_b_refs + event_refs["funding"] + event_refs["withdrawals"], report_issues)
        metrics["delta"] = _metric(delta, formulas["delta"], sum(metric_refs.values(), []), report_issues)
        metrics["bankNavStart"] = _metric(bank_values[0], "broker-reported estimate at a", bank_refs[0], bank_problems[0])
        metrics["bankNavEnd"] = _metric(bank_values[1], "broker-reported estimate at b", bank_refs[1], bank_problems[1])
        metric_numeric = dict(metric_values, detail=detail, control=control, delta=delta,
                              bankNavStart=bank_values[0], bankNavEnd=bank_values[1])
        for name, metric in metrics.items():
            metric["displayRub"] = _display(metric_numeric[name])

        display_total = _display(total)
        display_adjustment = None
        if total is not None:
            display_parts = [closed, open_b, -open_a, event_values["dividends"], event_values["coupons"],
                             -event_values["fees"], -event_values["taxes"], cash_fx_value]
            display_adjustment = _display(
                Decimal(display_total) - sum((Decimal(_display(part)) for part in display_parts), ZERO)
            )

        holdings: list[dict] = []
        all_keys = set(replay_result["lots"]) | set(replay_result["endPositions"])
        end_marks = _mark_map(normalized["b"])
        for account, uid in sorted(all_keys):
            lots = replay_result["lots"].get((account, uid), [])
            quantity = replay_result["endPositions"].get((account, uid), ZERO)
            if quantity == 0:
                continue
            basis = None if any(lot.unit_rub is None for lot in lots) else sum((lot.quantity * lot.unit_rub for lot in lots), ZERO)
            market: Decimal | None = None
            open_profit: Decimal | None = None
            currency = ""
            holding_issues: list[str] = []
            if uid not in end_marks:
                holding_issues.append(f"missing mark for {uid} at b")
            else:
                price, currency, _ = end_marks[uid]
                if price is None or price <= 0:
                    holding_issues.append(f"conflicting marks for {uid} at b")
                    price = ZERO
                if holding_issues:
                    market = None
                else:
                    try:
                        market = quantity * price * _rate(currency, b_at, table)
                        open_profit = None if basis is None else market - basis
                    except MissingRate as exc:
                        holding_issues.append(str(exc))
            if basis is None:
                holding_issues.append(f"missing FIFO basis for {account} {uid}")
            basis_metric = _metric(basis, "signed open quantity × FIFO unit cost RUB", [ref for lot in lots for ref in lot.refs], holding_issues)
            market_refs = _refs([row for row in normalized["b"]["positions"] if row["account"] == account and row["uid"] == uid])
            market_refs.extend(_refs([row for row in normalized["b"]["marks"] if row["uid"] == uid]))
            market_metric = _metric(market, "signed open quantity × boundary mark RUB", market_refs, holding_issues)
            open_metric = _metric(open_profit, "marketRub − basisRub", basis_metric["refs"] + market_metric["refs"], holding_issues)
            holdings.append({"account": account, "uid": uid, "currency": currency, "quantity": _s(quantity),
                             "basisRub": basis_metric, "marketRub": market_metric, "openRub": open_metric})
        if not inventory_complete:
            holdings = []

        return {
            "method": "fifo-rub-1", "snapshotHash": digest, "allTime": all_time,
            "totalRub": _s(total), "metrics": metrics, "issues": sorted(set(report_issues)),
            "displayTotalRub": display_total, "displayAdjustmentRub": display_adjustment,
            "holdings": holdings, "cashReconciliation": cash_reconciliation,
        }


_REPORT_IO_LIMIT = 64 * 1024 * 1024


def _reject_json_number(_: str):
    raise ValueError("unsupported JSON number")


def _run_report(stdin, stdout, stderr, *, limit: int) -> int:
    """Run the private byte protocol, keeping failures fixed and input private."""
    try:
        chunks: list[bytes] = []
        size = 0
        while True:
            block = stdin.read(limit - size + 1)
            if not block:
                break
            size += len(block)
            if size > limit:
                stderr.write("investment report input too large\n")
                return 2
            chunks.append(block)

        snapshot = json.loads(
            b"".join(chunks).decode("utf-8"),
            parse_float=_reject_json_number,
            parse_constant=_reject_json_number,
        )
        output = canonical(calculate(snapshot))
        if len(output) > limit:
            stderr.write("investment report output too large\n")
            return 2
        stdout.write(output)
        return 0
    except Exception:
        stderr.write("investment report unavailable\n")
        return 2


def main() -> int:
    return _run_report(sys.stdin.buffer, sys.stdout.buffer, sys.stderr, limit=_REPORT_IO_LIMIT)


if __name__ == "__main__":
    raise SystemExit(main())
