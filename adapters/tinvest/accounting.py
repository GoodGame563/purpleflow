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
            rows = [r for r in snapshot["coverage"] if r["account"] == account and r["stream"] == stream]
            if not rows:
                reasons.append(f"missing {stream} coverage for {account}")
                continue
            intervals = sorted(((_dt(r["from"]), _dt(r["to"]), r) for r in rows), key=lambda x: (x[0], x[1], x[2]["ref"]["id"]))
            cursor = _dt(a)
            if all_time:
                opened = [r.get("opened") for _, _, r in intervals if r.get("opened")]
                if not opened:
                    reasons.append(f"unknown opening date for {account} {stream}")
                    continue
                cursor = min(_dt(v) for v in opened)
            for start, end, row in intervals:
                if not row["complete"] or _dt(row["ref"]["received"]) < end or end < start:
                    continue
                if end < cursor:
                    continue
                if start > cursor:
                    break
                cursor = max(cursor, end)
                if cursor >= _dt(b):
                    break
            if cursor < _dt(b):
                reasons.append(f"incomplete {stream} coverage for {account}")
            if all_time:
                starts = [(_dt(r["from"]), r.get("opened")) for _, _, r in intervals if r["complete"]]
                if not starts or min(x[0] for x in starts) > cursor:
                    reasons.append(f"incomplete all-time {stream} coverage for {account}")
    return not reasons, reasons


def _interval_covered(rows: list[dict], start: datetime, end: datetime) -> bool:
    cursor = start
    for row in sorted(rows, key=lambda item: (_dt(item["from"]), _dt(item["to"]), item["ref"]["id"])):
        left, right = _dt(row["from"]), _dt(row["to"])
        if not row["complete"] or right < left or _dt(row["ref"]["received"]) < right or right < cursor:
            continue
        if left > cursor:
            return False
        cursor = max(cursor, right)
        if cursor >= end:
            return True
    return cursor >= end


def _boundary_evidence_valid(boundary: dict) -> bool:
    at = _dt(boundary["at"])
    return (all(_dt(row["ref"]["effective"]) == at and _dt(row["ref"]["received"]) >= at
                for name in ("cash", "positions", "marks", "bankNav") for row in boundary[name])
            and all(dec(row["price"]) > 0 for row in boundary["marks"]))


def _refund_issues(events: list[dict]) -> tuple[set[str], list[str]]:
    """Return invalid refund IDs; refunds must be cumulative, linked, and provenance-backed."""
    invalid: set[str] = set()
    issues: list[str] = []
    for kind in ("fee", "tax"):
        rows = [event for event in events if event["kind"] == kind]
        refunds: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
        for event in rows:
            if dec(event["cash"]) > 0:
                refunds[(event["account"], event["currency"], event.get("link", ""))].append(event)
        for (account, currency, link), group in refunds.items():
            charges = [event for event in rows if event["account"] == account and event["currency"] == currency
                       and event.get("link") == link and dec(event["cash"]) < 0]
            if not link or len(charges) != 1:
                invalid.update(event["ref"]["id"] for event in group)
                issues.append(f"{kind} refund {link or '<unlinked>'} lacks a unique preceding charge on {account} {currency}")
                continue
            charge = charges[0]
            charge_at = _dt(charge["ref"]["effective"])
            total = ZERO
            for refund in sorted(group, key=lambda event: (_dt(event["ref"]["effective"]), event["sequence"], event["ref"]["id"])):
                total += dec(refund["cash"])
                if _dt(refund["ref"]["effective"]) <= charge_at or total > -dec(charge["cash"]):
                    invalid.add(refund["ref"]["id"])
                    issues.append(f"{kind} refunds exceed or precede the linked charge {link}")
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


def _initial_lot_accounts(snapshot: dict) -> tuple[set[str], bool, list[str]]:
    """Find accounts whose full inventory at a has an independent complete lot census."""
    at_a = _dt(snapshot["a"]["at"])
    positions = _position_map(snapshot["a"])
    lots = snapshot.get("initialLots", [])
    lot_totals: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
    invalid_lot_accounts: set[str] = set()
    for lot in lots:
        lot_totals[(lot["account"], lot["uid"])] += dec(lot["quantity"])
        effective = _dt(lot["ref"]["effective"])
        if (dec(lot["unitRub"]) <= 0 or _dt(lot["acquired"]) > effective or effective > at_a
                or _dt(lot["ref"]["received"]) < effective):
            invalid_lot_accounts.add(lot["account"])
    census_accounts = {
        row["account"] for row in snapshot["coverage"]
        if row["stream"] == "initialLots" and row["complete"]
        and _dt(row["from"]) <= at_a == _dt(row["to"])
        and _dt(row["ref"]["effective"]) == at_a
        and _dt(row["ref"]["received"]) >= at_a
    }
    seeded: set[str] = set()
    issues: list[str] = []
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
        openings, _ = _opening_dates(snapshot)
        opened = openings.get(account)
        event_rows = [row for row in snapshot["coverage"] if row["account"] == account and row["stream"] == "events"]
        if opened is None or opened > at_a or not _interval_covered(event_rows, opened, at_a):
            complete = False
            issues.append(f"missing continuous event history or initial lot census for opening inventory of {account}")
    return seeded, complete, issues


def replay(snapshot: dict) -> dict:
    """Replay lots account by account, retaining source refs and realized FIFO."""
    normalized = normalize(snapshot)
    with localcontext() as ctx:
        ctx.prec = 160
        ctx.traps[Inexact] = True
        issues = list(normalized["issues"])
        try:
            table = _rates(normalized)
        except ValueError as exc:
            table = {}
            issues.append(f"FX table unavailable: {exc}")
        a_at, b_at = normalized["a"]["at"], normalized["b"]["at"]
        at_a, at_b = _dt(a_at), _dt(b_at)
        seeded_accounts, _inventory_complete, inventory_issues = _initial_lot_accounts(normalized)
        issues.extend(inventory_issues)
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
                qty, unit_rub, initial.get("currency", "RUB"), initial["acquired"],
                (_ref_key(initial["ref"], initial["account"]),),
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
    with localcontext() as ctx:
        ctx.prec = 160
        ctx.traps[Inexact] = True
        report_issues = list(normalized["issues"])
        a_at, b_at = normalized["a"]["at"], normalized["b"]["at"]
        a_dt, b_dt = _dt(a_at), _dt(b_at)
        try:
            table = _rates(normalized)
        except ValueError as exc:
            table = {}
            report_issues.append(str(exc))

        period_events = [e for e in normalized["events"] if a_dt < _dt(e["ref"]["effective"]) <= b_dt]
        invalid_refunds, refund_problems = _refund_issues(normalized["events"])
        report_issues.extend(refund_problems)
        if _boundary_evidence_valid(normalized["a"]) and _boundary_evidence_valid(normalized["b"]):
            cash_reconciliation, cash_reconciliation_issues = _cash_reconciliation(normalized, period_events)
            report_issues.extend(cash_reconciliation_issues)
        else:
            cash_reconciliation = []
            report_issues.append("cash reconciliation unavailable because boundary evidence is invalid or future-dated")
        replay_result = replay(normalized)
        report_issues.extend(replay_result["issues"])
        _seeded, inventory_complete, inventory_problems = _initial_lot_accounts(normalized)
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
            if kind in ("fee", "tax") and event["ref"]["id"] in invalid_refunds:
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
        all_time_proven = bool(coverage_all and len(opening_dates) == len(normalized["accounts"])
                               and all(value == a_dt for value in opening_dates))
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


def main() -> int:
    try:
        snapshot = json.loads(sys.stdin.buffer.read().decode("utf-8"), parse_float=lambda _: (_ for _ in ()).throw(ValueError("binary JSON numbers are not allowed")))
        sys.stdout.buffer.write(canonical(calculate(snapshot)))
        return 0
    except Exception as exc:  # CLI returns a stable, private-safe error with non-zero status.
        sys.stderr.write(f"investment report unavailable: {type(exc).__name__}: {exc}\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
