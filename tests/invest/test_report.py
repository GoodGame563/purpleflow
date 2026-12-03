import itertools
import json
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path

from adapters.tinvest.accounting import calculate, replay
from adapters.tinvest.history import canonical, normalize


FIXTURES = Path(__file__).with_name("fixtures")
ROOT = FIXTURES.parents[2]


def load(name):
    return json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))


def add_lot_census(snapshot, account):
    at = snapshot["a"]["at"]
    snapshot["coverage"].append({
        "ref": {"id": f"lot-census-{account}", "source": "fixture", "effective": at,
                "received": at, "digest": "complete-census"},
        "account": account, "stream": "initialLots", "from": "2025-11-01T00:00:00Z",
        "to": at, "complete": True,
    })


def preopening_transfer_snapshot():
    snapshot = load("transfer")
    a, b = "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z"
    opened = {"acct-a":"2025-12-01T00:00:00Z", "acct-b":"2025-12-02T00:00:00Z"}
    ref = lambda ident, at: {"id":ident,"source":"fixture","effective":at,"received":at,"digest":ident}
    for name, at in (("a", a), ("b", b)):
        snapshot[name]["at"] = at
        for group in ("cash", "positions", "marks", "bankNav"):
            for row in snapshot[name][group]:
                row["ref"]["effective"] = at
                row["ref"]["received"] = at
    snapshot["a"]["cash"] = [
        {"ref":ref("a-rub",a),"account":"acct-a","currency":"RUB","amount":"0"},
        {"ref":ref("b-rub",a),"account":"acct-b","currency":"RUB","amount":"0"},
    ]
    snapshot["a"]["positions"] = [{"ref":ref("a-position",a),"account":"acct-b","uid":"X","quantity":"2"}]
    snapshot["a"]["marks"] = [{"ref":ref("a-mark",a),"uid":"X","currency":"RUB","price":"120"}]
    snapshot["a"]["bankNav"] = [
        {"ref":ref("a-nav",a),"account":"acct-a","currency":"RUB","amount":"0"},
        {"ref":ref("b-nav",a),"account":"acct-b","currency":"RUB","amount":"240"},
    ]
    snapshot["b"]["cash"] = [
        {"ref":ref("a-rub-end",b),"account":"acct-a","currency":"RUB","amount":"0"},
        {"ref":ref("b-rub-end",b),"account":"acct-b","currency":"RUB","amount":"0"},
    ]
    snapshot["b"]["positions"] = [{"ref":ref("b-position",b),"account":"acct-b","uid":"X","quantity":"2"}]
    snapshot["b"]["marks"] = [{"ref":ref("b-mark",b),"uid":"X","currency":"RUB","price":"130"}]
    snapshot["b"]["bankNav"] = [
        {"ref":ref("a-nav-end",b),"account":"acct-a","currency":"RUB","amount":"0"},
        {"ref":ref("b-nav-end",b),"account":"acct-b","currency":"RUB","amount":"260"},
    ]
    move = "2026-01-01T12:00:00Z"
    snapshot["events"] = [
        {"ref":ref("buy-old","2025-12-01T00:00:00Z"),"account":"acct-a","sequence":"1","currency":"RUB","kind":"fill","cash":"-200","uid":"X","quantity":"2","price":"100"},
        {"ref":ref("transfer-out",move),"account":"acct-a","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","uid":"X","quantity":"-2","link":"st-open"},
        {"ref":ref("transfer-in",move),"account":"acct-b","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","uid":"X","quantity":"2","link":"st-open"},
    ]
    snapshot["initialLots"] = [
        {"ref":ref("opening-lot",a),"account":"acct-b","uid":"X","quantity":"2","unitRub":"100",
         "acquired":"2025-12-01T00:00:00Z","acquiredRef":"buy-old","transferLink":"st-open","currency":"RUB"},
    ]
    snapshot["coverage"] = []
    for account, opened_at in opened.items():
        for stream in ("events", "cash", "positions", "marks", "balances"):
            coverage_ref = ref(f"{account}-{stream}", opened_at)
            coverage_ref["received"] = b
            snapshot["coverage"].append({"ref":coverage_ref,"account":account,"stream":stream,
                "from":opened_at,"to":b,"opened":opened_at,"complete":True})
    snapshot["coverage"].append({"ref":ref("acct-b-lots",a),"account":"acct-b","stream":"initialLots",
        "from":a,"to":a,"complete":True})
    return snapshot


class HandCheckedExamples(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.expected = load("expected")

    def test_invalid_fill_acquisition_fields_refuse_then_restore(self):
        invalids = {
            "uid": ["", None, 7],
            "quantity": ["0", "NaN", None, 2],
            "price": ["not-a-decimal", "Infinity", None, 100],
        }
        for field, values in invalids.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    snapshot = preopening_transfer_snapshot()
                    fill = snapshot["events"][0]
                    saved = fill[field]
                    fill[field] = value
                    report = calculate(snapshot)
                    self.assertIsNone(report["totalRub"])
                    self.assertIsNone(report["displayTotalRub"])
                    self.assertTrue(all(m["value"] is None and m["displayRub"] is None for m in report["metrics"].values()))
                    self.assertEqual(report["holdings"], [])
                    state = replay(snapshot)
                    self.assertIsNone(state["closed"])
                    self.assertEqual(state["lots"], {})
                    self.assertTrue(any(field in reason and "buy-old" in reason for reason in report["issues"]))
                    fill[field] = saved
                    restored = calculate(snapshot)
                    self.assertEqual(restored["totalRub"], "20")
                    self.assertEqual(restored["holdings"][0]["basisRub"]["value"], "200")

    def test_corrected_acquisition_fill_replaces_inactive_malformed_leaf(self):
        for field, malformed in (("quantity", "MISSING"), ("uid", "MISSING"),
                                 ("price", "MISSING"), ("price", "0")):
            snapshot = preopening_transfer_snapshot()
            for row in snapshot["coverage"]:
                if row["account"] == "acct-b" and row["stream"] != "initialLots":
                    row["opened"] = row["from"] = "2026-01-01T00:00:00Z"
            old = snapshot["events"][0]
            replacement = deepcopy(old)
            if malformed == "MISSING":
                old.pop(field)
            else:
                old[field] = malformed
            replacement["ref"]["digest"] = "fixed"
            replacement["supersedes"] = "buy-old"
            snapshot["events"].append(replacement)
            with self.subTest(field=field, malformed=malformed):
                normalized = normalize(snapshot)
                active = next(event for event in normalized["events"] if event["ref"]["id"] == "buy-old")
                self.assertEqual(active["ref"]["digest"], "fixed")
                self.assertEqual([event["ref"]["digest"] for event in active["_correctionProof"]], ["buy-old"])
                self.assertEqual(canonical(normalized), canonical(normalize(normalized)))
                report = calculate(snapshot)
                self.assertEqual(report["totalRub"], "20")
                self.assertEqual(report["holdings"][0]["basisRub"]["value"], "200")
                self.assertEqual([report["metrics"][key]["value"] for key in ("openStart", "openEnd")], ["40", "60"])
                self.assertEqual(canonical(calculate(normalized)), canonical(report))
                permuted = deepcopy(snapshot)
                permuted["events"] = list(reversed(permuted["events"])) + deepcopy(permuted["events"])
                self.assertEqual(canonical(normalize(permuted)), canonical(normalized))
                self.assertEqual(canonical(calculate(permuted)), canonical(report))

    def test_normalized_corrected_fill_recomputes_acquisition_diagnostics(self):
        for remove_issue in (False, True):
            snapshot = preopening_transfer_snapshot()
            snapshot["events"][0]["price"] = "0"
            stored = next(event for event in normalize(snapshot)["events"] if event["ref"]["id"] == "buy-old")
            leaf = deepcopy(stored)
            leaf["price"] = "100"
            leaf["cash"] = "-200"
            leaf["ref"].update(digest="fixed", supersedes="buy-old")
            if remove_issue:
                leaf.pop("acquisitionIssue", None)
            snapshot["events"].append(leaf)
            with self.subTest(remove_issue=remove_issue):
                report = calculate(snapshot)
                self.assertEqual(report["totalRub"], "20")
                self.assertEqual(report["holdings"][0]["basisRub"]["value"], "200")
                self.assertEqual([report["metrics"][key]["value"] for key in ("openStart", "openEnd")], ["40", "60"])
                self.assertFalse(any("non-positive ordinary share execution price" in issue for issue in report["issues"]))

    def test_overlapping_historical_event_proof_recomputes_diagnostics(self):
        for include_price_flag in (False, True):
            snapshot = preopening_transfer_snapshot()
            snapshot["events"][0]["price"] = "0"
            old = deepcopy(snapshot["events"][0])
            leaf = deepcopy(old)
            leaf["price"] = "100"
            leaf["cash"] = "-200"
            leaf["ref"].update(digest="fixed", supersedes="buy-old")
            snapshot["events"].append(leaf)
            selected = next(event for event in normalize(snapshot)["events"] if event["ref"]["id"] == "buy-old")
            stored_proof = deepcopy(selected["_correctionProof"][0])
            if not include_price_flag:
                stored_proof.pop("nonPositivePrice", None)
            selected["_correctionProof"] = [stored_proof]
            overlap = deepcopy(snapshot)
            overlap["events"] = [selected, old, *snapshot["events"][1:]]
            with self.subTest(include_price_flag=include_price_flag):
                normalized = normalize(overlap)
                report = calculate(overlap)
                self.assertNotIn("versionConflicts", normalized)
                active = next(event for event in normalized["events"] if event["ref"]["id"] == "buy-old")
                self.assertEqual(active["ref"]["digest"], "fixed")
                self.assertEqual(len(active["_correctionProof"]), 1)
                self.assertEqual(report["totalRub"], "20")
                conflict = deepcopy(overlap)
                duplicate = next(event for event in conflict["events"] if event["ref"]["id"] == "buy-old" and event["ref"]["digest"] == "buy-old")
                duplicate["cash"] = "-1"
                contradicted = calculate(conflict)
                self.assertIsNone(contradicted["totalRub"])
                self.assertIn("versionConflicts", contradicted)

    def test_three_revision_corrections_recompute_selected_fill_only(self):
        cli = [sys.executable, "-B", "-m", "adapters.tinvest.accounting"]
        for invalid_leaf, invalid_field, invalid_value in ((False, None, None), (True, "price", "0"),
                                                            (True, "price", "-1"), (True, "uid", "MISSING"),
                                                            (True, "quantity", "MISSING")):
            snapshot = preopening_transfer_snapshot()
            snapshot["events"][0]["price"] = "0"
            source = next(event for event in normalize(snapshot)["events"] if event["ref"]["id"] == "buy-old")
            middle = deepcopy(source)
            middle["price"] = "-1"
            middle["cash"] = "2"
            middle["ref"].update(digest="middle", supersedes="buy-old")
            leaf = deepcopy(middle)
            leaf["ref"].update(digest="leaf", supersedes="middle")
            if invalid_leaf:
                if invalid_value == "MISSING":
                    leaf.pop(invalid_field)
                    leaf["cash"] = "0"
                else:
                    leaf[invalid_field] = invalid_value
                    leaf["cash"] = "0" if invalid_value == "0" else "2"
            else:
                leaf["price"], leaf["cash"] = "100", "-200"
            snapshot["events"].extend((middle, leaf))
            with self.subTest(invalid_leaf=invalid_leaf, invalid_field=invalid_field, invalid_value=invalid_value):
                normalized = normalize(snapshot)
                self.assertEqual(canonical(normalized), canonical(normalize(normalized)))
                duplicated = deepcopy(snapshot)
                duplicated["events"] = list(reversed(duplicated["events"])) + deepcopy(duplicated["events"])
                self.assertEqual(canonical(normalize(duplicated)), canonical(normalized))
                report = calculate(snapshot)
                if invalid_leaf:
                    self.assertIsNone(report["totalRub"])
                    self.assertIsNone(report["displayTotalRub"])
                    self.assertIsNone(report["displayAdjustmentRub"])
                    self.assertFalse(report["allTime"])
                    self.assertEqual(report["holdings"], [])
                    self.assertEqual(report["cashReconciliation"], [])
                    self.assertTrue(all(row["value"] is None and row["displayRub"] is None for row in report["metrics"].values()))
                    self.assertIsNone(replay(snapshot)["closed"])
                    self.assertEqual(replay(snapshot)["lots"], {})
                    if invalid_field == "price":
                        self.assertTrue(any("non-positive ordinary share execution price" in x for x in report["issues"]))
                        self.assertTrue(any("invalid or missing price" in x for x in report["issues"]))
                    else:
                        self.assertTrue(any(f"invalid or missing {invalid_field}" in x for x in report["issues"]))
                else:
                    self.assertEqual(report["totalRub"], "20")
                    self.assertEqual(report["holdings"][0]["basisRub"]["value"], "200")
                    self.assertEqual([report["metrics"][key]["value"] for key in ("openStart", "openEnd")], ["40", "60"])
                    self.assertFalse(any("non-positive ordinary share execution price" in x for x in report["issues"]))
                self.assertEqual(canonical(calculate(normalized)), canonical(report))
                completed = subprocess.run(cli, input=canonical(snapshot), cwd=ROOT, capture_output=True)
                self.assertEqual(completed.returncode, 0, completed.stderr.decode())
                self.assertEqual(completed.stdout, canonical(report))

    def test_selected_fill_keeps_finite_nonpositive_price_detail_with_primary_error(self):
        absent = object()
        detail = "unsupported non-positive ordinary share execution price for buy-old"
        for field, bad in (("uid", absent), ("uid", " "), ("quantity", absent), ("quantity", "0")):
            for price, expect_detail in (("0", True), ("-0.01", True), ("100", False),
                                         ("NaN", False), ("Infinity", False), (absent, False), (-1, False)):
                with self.subTest(field=field, bad=bad, price=price):
                    snapshot = preopening_transfer_snapshot()
                    leaf = deepcopy(snapshot["events"][0])
                    leaf["ref"].update(digest="fixed", supersedes="buy-old")
                    for key, value in ((field, bad), ("price", price)):
                        if value is absent:
                            leaf.pop(key)
                        else:
                            leaf[key] = value
                    snapshot["events"].append(leaf)
                    normalized = normalize(snapshot)
                    report = calculate(snapshot)
                    self.assertIn(f"fill buy-old has invalid or missing {field}", report["issues"])
                    self.assertEqual(detail in report["issues"], expect_detail)
                    self.assertIsNone(report["totalRub"])
                    self.assertIsNone(report["displayTotalRub"])
                    self.assertIsNone(report["displayAdjustmentRub"])
                    self.assertFalse(report["allTime"])
                    self.assertEqual(report["holdings"], [])
                    self.assertEqual(report["cashReconciliation"], [])
                    self.assertTrue(all(m["value"] is None and m["displayRub"] is None for m in report["metrics"].values()))
                    self.assertIsNone(replay(snapshot)["closed"])
                    self.assertEqual(replay(snapshot)["lots"], {})
                    self.assertEqual(canonical(normalize(normalized)), canonical(normalized))
                    self.assertEqual(canonical(calculate(normalized)), canonical(report))
                    dup = deepcopy(snapshot)
                    dup["events"] = list(reversed(dup["events"])) + dup["events"]
                    self.assertEqual(canonical(normalize(dup)), canonical(normalized))
                    cli = subprocess.run([sys.executable, "-B", "-m", "adapters.tinvest.accounting"],
                                         input=canonical(snapshot), cwd=ROOT, capture_output=True)
                    self.assertEqual(cli.returncode, 0, cli.stderr)
                    self.assertEqual(cli.stdout, canonical(report))

    def test_selected_fill_proof_overlap_recomputes_compound_acquisition_issue(self):
        snapshot = preopening_transfer_snapshot()
        old = snapshot["events"][0]
        leaf = deepcopy(old)
        leaf["ref"].update(digest="fixed", supersedes="buy-old")
        old.pop("uid")
        old["price"] = "-0.01"
        snapshot["events"].append(leaf)
        normalized = normalize(snapshot)
        selected = next(event for event in normalized["events"] if event["ref"]["digest"] == "fixed")
        selected["_correctionProof"][0].pop("nonPositivePrice", None)
        snapshot["events"].append(selected)
        report = calculate(snapshot)
        self.assertFalse(report.get("versionConflicts"))
        self.assertEqual(report["issues"], [])
        self.assertEqual(report["totalRub"], "20")
        self.assertEqual(report["holdings"][0]["basisRub"]["value"], "200")

    def test_corrected_fill_keeps_unrelated_supplied_issue(self):
        snapshot = preopening_transfer_snapshot()
        snapshot["issues"] = ["caller supplied audit note"]
        snapshot["events"][0]["price"] = "0"
        old = next(event for event in normalize(snapshot)["events"] if event["ref"]["id"] == "buy-old")
        leaf = deepcopy(old)
        leaf["price"], leaf["cash"] = "100", "-200"
        leaf["ref"].update(digest="fixed", supersedes="buy-old")
        snapshot["events"].append(leaf)
        report = calculate(snapshot)
        self.assertIsNone(report["totalRub"])
        self.assertIn("caller supplied audit note", report["issues"])
        self.assertFalse(any("non-positive ordinary share execution price" in x for x in report["issues"]))

    def test_all_i4_metrics_boundary_money_and_remaining_lots(self):
        metric_names = (
            "closed", "openStart", "openEnd", "dividends", "coupons", "fees", "taxes",
            "cashFx", "navStart", "navEnd", "funding", "withdrawals", "detail", "control",
            "delta", "bankNavStart", "bankNavEnd",
        )
        for name in ("partial", "window", "fx", "transfer", "short", "correction", "gap"):
            with self.subTest(fixture=name):
                snapshot, expected = load(name), self.expected[name]
                result = calculate(snapshot)
                self.assertEqual(result["totalRub"], expected["totalRub"])
                self.assertEqual(result["allTime"], expected["allTime"])
                for metric in metric_names:
                    self.assertEqual(result["metrics"][metric]["value"], expected["metrics"][metric], metric)
                for boundary_name in ("a", "b"):
                    by_currency = {}
                    for row in snapshot[boundary_name]["cash"]:
                        by_currency[row["currency"]] = str(int(by_currency.get(row["currency"], "0")) + int(row["amount"]))
                    self.assertEqual(by_currency, expected["boundaryCash"][boundary_name])
                replayed = replay(snapshot)
                lots = []
                for (account, uid), queue in replayed["lots"].items():
                    for lot in queue:
                        lots.append({"account": account, "uid": uid, "quantity": str(lot.quantity), "unitRub": str(lot.unit_rub)})
                lots.sort(key=lambda row: (row["account"], row["uid"], row["quantity"], row["unitRub"]))
                self.assertEqual(lots, expected["lots"])
                holdings = [
                    {"account": h["account"], "uid": h["uid"], "currency": h["currency"], "quantity": h["quantity"],
                     "basisRub": h["basisRub"]["value"], "marketRub": h["marketRub"]["value"], "openRub": h["openRub"]["value"]}
                    for h in result["holdings"]
                ]
                self.assertEqual(holdings, expected["holdings"])

    def test_fx_method_and_reconciliation_failure_keep_known_values(self):
        self.assertEqual(calculate(load("fx"))["metrics"]["cashFx"]["value"], "90")
        self.assertEqual(calculate(load("window"))["metrics"]["openStart"]["value"], "10")
        gap = calculate(load("gap"))
        self.assertIsNone(gap["totalRub"])
        self.assertEqual(gap["metrics"]["control"]["value"], "157")
        self.assertEqual(gap["metrics"]["delta"]["value"], "1")
        self.assertTrue(any("reconciliation mismatch" in issue for issue in gap["issues"]))
        self.assertFalse(gap["allTime"])

    def test_account_currency_cash_reconciliation_catches_offsetting_differences(self):
        snapshot = load("transfer")
        snapshot["b"]["cash"][0]["amount"] = "299"
        snapshot["b"]["cash"][1]["amount"] = "101"
        snapshot["b"]["bankNav"][0]["amount"] = "299"
        snapshot["b"]["bankNav"][1]["amount"] = "101"
        result = calculate(snapshot)
        self.assertEqual(result["metrics"]["delta"]["value"], "0")
        self.assertIsNone(result["totalRub"])
        self.assertFalse(result["allTime"])
        rows = {(row["account"], row["currency"]): row for row in result["cashReconciliation"]}
        self.assertEqual(rows[("acct-a", "RUB")]["delta"], "1")
        self.assertEqual(rows[("acct-b", "RUB")]["delta"], "-1")

    def test_cash_fx_includes_ruble_value_of_actual_exchange_legs(self):
        snapshot = load("fx")
        account = snapshot["accounts"][0]
        start, end, trade = snapshot["a"]["at"], snapshot["b"]["at"], "2026-01-03T00:00:00Z"
        ref = lambda ident, at: {"id":ident,"source":"fixture","effective":at,"received":at,"digest":"1"}
        snapshot["a"]["cash"] = [{"ref":ref("rub-a",start),"account":account,"currency":"RUB","amount":"1000"}]
        snapshot["a"]["positions"] = []
        snapshot["a"]["marks"] = []
        snapshot["a"]["bankNav"] = [{"ref":ref("nav-a",start),"account":account,"currency":"RUB","amount":"1000"}]
        snapshot["b"]["cash"] = [{"ref":ref("usd-b",end),"account":account,"currency":"USD","amount":"10"}]
        snapshot["b"]["positions"] = []
        snapshot["b"]["marks"] = []
        snapshot["b"]["bankNav"] = [{"ref":ref("nav-b",end),"account":account,"currency":"RUB","amount":"1000"}]
        snapshot["events"] = [
            {"ref":ref("fx-rub",trade),"account":account,"sequence":"1","currency":"RUB","kind":"fx","cash":"-1000","link":"exchange-1"},
            {"ref":ref("fx-usd",trade),"account":account,"sequence":"2","currency":"USD","kind":"fx","cash":"10","link":"exchange-1"},
        ]
        result = calculate(snapshot)
        self.assertEqual(result["metrics"]["cashFx"]["value"], "0")
        self.assertEqual(result["metrics"]["detail"]["value"], "0")
        self.assertEqual(result["metrics"]["control"]["value"], "0")
        self.assertEqual(result["totalRub"], "0")

    def test_half_even_display_discloses_rounded_parts_adjustment(self):
        snapshot = load("partial")
        next(e for e in snapshot["events"] if e["kind"] == "dividend")["cash"] = "20.005"
        next(e for e in snapshot["events"] if e["kind"] == "coupon")["cash"] = "5.005"
        snapshot["b"]["cash"][0]["amount"] = "708.01"
        snapshot["b"]["bankNav"][0]["amount"] = "958.01"
        result = calculate(snapshot)
        self.assertEqual(result["totalRub"], "158.01")
        self.assertEqual(result["displayTotalRub"], "158.01")
        self.assertEqual(result["displayAdjustmentRub"], "0.01")


class IncompleteAndExactnessTests(unittest.TestCase):
    def test_missing_event_rate_propagates_unknown_cost_and_total(self):
        snapshot = load("fx")
        snapshot["rates"] = [rate for rate in snapshot["rates"] if rate["date"] != "2026-01-02"]
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertIsNone(result["metrics"]["cashFx"]["value"])
        self.assertIsNone(result["metrics"]["openEnd"]["value"])
        self.assertTrue(any("missing official rate USD" in issue for issue in result["issues"]))

    def test_large_exact_outputs_are_formatted_without_input_dec_limits(self):
        snapshot = load("partial")
        snapshot["b"]["marks"][0]["price"] = "90000000000000000000000000000000000000"
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertEqual(result["metrics"]["navEnd"]["value"], "180000000000000000000000000000000000708")
        snapshot = load("fx")
        snapshot["b"]["marks"][0]["price"] = "7.000000000000000001"
        next(rate for rate in snapshot["rates"] if rate["date"] == "2026-01-04")["value"] = "100.000000000000000001"
        result = calculate(snapshot)
        self.assertEqual(result["holdings"][0]["marketRub"]["value"], "700.000000000000000107000000000000000001")
        self.assertEqual(result["metrics"]["navEnd"]["value"], "900.000000000000000109000000000000000001")
        self.assertIsNone(result["totalRub"])

    def test_non_terminating_fx_ratio_is_refused_without_losing_report(self):
        snapshot = load("fx")
        next(rate for rate in snapshot["rates"] if rate["date"] == "2026-01-02")["nominal"] = "3"
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertTrue(any("precision failure" in issue for issue in result["issues"]))

    def test_unconfirmed_short_and_incomplete_coverage_do_not_publish_total(self):
        snapshot = load("short")
        next(e for e in snapshot["events"] if e["kind"] == "fill")["shortConfirmed"] = False
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertTrue(any("unconfirmed short" in issue for issue in result["issues"]))
        snapshot = load("partial")
        snapshot["coverage"] = [row for row in snapshot["coverage"] if row["stream"] != "events"]
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertTrue(any("events coverage" in issue for issue in result["issues"]))
        self.assertFalse(result["allTime"])

    def test_explicit_unsupported_event_blocks_total_with_reason(self):
        snapshot = load("partial")
        event = dict(snapshot["events"][0])
        event["ref"] = dict(event["ref"], id="unsupported-1", digest="unsupported")
        event["sequence"] = "10"
        event["kind"] = "unsupported"
        event["cash"] = "0"
        snapshot["events"].append(event)
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertFalse(result["allTime"])
        self.assertTrue(any("unsupported event unsupported-1" in issue for issue in result["issues"]))

    def test_conflicting_duplicate_versions_fail_closed_and_preserve_every_variant(self):
        snapshot = load("partial")
        original = snapshot["events"][6]
        alternate = dict(original, cash="-6")
        variants = [original, alternate, dict(original)]
        reports = []
        for order in itertools.permutations(variants):
            candidate = dict(snapshot, events=[*snapshot["events"][:6], *order, *snapshot["events"][7:]])
            normalized = normalize(candidate)
            self.assertEqual(canonical(normalized), canonical(normalize(normalized)))
            reports.append(calculate(candidate))
        first = reports[0]
        self.assertTrue(all(canonical(report) == canonical(first) for report in reports))
        self.assertEqual(len(first["versionConflicts"][0]["variants"]), 2)
        self.assertEqual(first["metrics"]["fees"]["value"], None)
        self.assertEqual(first["metrics"]["detail"]["value"], None)
        self.assertEqual(first["metrics"]["control"]["value"], None)
        self.assertEqual(first["metrics"]["delta"]["value"], None)
        self.assertTrue(all(metric["value"] is None for metric in first["metrics"].values()))
        self.assertIsNone(first["totalRub"])
        self.assertIsNone(first["displayTotalRub"])
        self.assertIsNone(first["displayAdjustmentRub"])
        self.assertFalse(first["allTime"])
        self.assertEqual(first["holdings"], [])
        self.assertEqual(first["cashReconciliation"], [])
        self.assertEqual(set(first["metrics"]["fees"]["refs"]), {row["reference"] for row in first["versionConflicts"][0]["variants"]})
        self.assertTrue(any("conflicting duplicate event" in issue for issue in first["issues"]))

    def test_branch_orphan_and_cycle_versions_fail_closed(self):
        snapshot = load("partial")
        original = snapshot["events"][6]
        first = dict(original, ref=dict(original["ref"], digest="f2a", supersedes="f2"), cash="-5")
        second = dict(original, ref=dict(original["ref"], digest="f2b", supersedes="f2"), cash="-6")
        branch_reports = []
        for order in itertools.permutations([original, first, second]):
            candidate = dict(snapshot, events=[*snapshot["events"][:6], *order, *snapshot["events"][7:]])
            branch_reports.append(calculate(candidate))
        self.assertTrue(all(canonical(row) == canonical(branch_reports[0]) for row in branch_reports))
        branch_snapshot = dict(snapshot, events=[*snapshot["events"][:6], original, first, second, *snapshot["events"][7:]])
        branch_normalized = normalize(branch_snapshot)
        self.assertEqual(canonical(branch_normalized), canonical(normalize(branch_normalized)))
        self.assertEqual(len(branch_reports[0]["versionConflicts"][0]["variants"]), 3)
        self.assertIsNone(branch_reports[0]["metrics"]["fees"]["value"])
        self.assertEqual(len(branch_reports[0]["metrics"]["fees"]["refs"]), 3)

        orphan = load("partial")
        orphan["events"][6]["supersedes"] = "missing-digest"
        orphan_report = calculate(orphan)
        self.assertIsNone(orphan_report["metrics"]["fees"]["value"])
        self.assertTrue(any("missing correction predecessor" in issue for issue in orphan_report["issues"]))

        cycle = load("partial")
        root = dict(cycle["events"][6], ref=dict(cycle["events"][6]["ref"], digest="cycle-a", supersedes="cycle-b"))
        leaf = dict(cycle["events"][6], ref=dict(cycle["events"][6]["ref"], digest="cycle-b", supersedes="cycle-a"), cash="-6")
        cycle["events"][6] = root
        cycle["events"].append(leaf)
        cycle_report = calculate(cycle)
        self.assertIsNone(cycle_report["metrics"]["fees"]["value"])
        self.assertTrue(any("cyclic" in reason for reason in cycle_report["versionConflicts"][0]["reasons"]))
        cycle_normalized = normalize(cycle)
        self.assertEqual(canonical(cycle_normalized), canonical(normalize(cycle_normalized)))

    def test_valid_single_correction_chain_selects_revised_fee(self):
        snapshot = load("partial")
        original = snapshot["events"][6]
        revised = dict(original, ref=dict(original["ref"], digest="f2-corrected", supersedes="f2"), cash="-6")
        snapshot["events"].append(revised)
        snapshot["b"]["cash"][0]["amount"] = "706"
        snapshot["b"]["bankNav"][0]["amount"] = "956"
        report = calculate(snapshot)
        self.assertNotIn("versionConflicts", normalize(snapshot))
        self.assertEqual(report["metrics"]["fees"]["value"], "6")
        self.assertEqual(report["totalRub"], "156")

    def test_conflicting_fee_and_fill_fail_without_fifo_numbers(self):
        snapshot = load("partial")
        fee = dict(snapshot["events"][6], cash="-6")
        fill = dict(snapshot["events"][3], cash="520", quantity="-4")
        snapshot["events"].extend([fee, fill])
        report = calculate(snapshot)
        self.assertEqual({row["label"] for row in report["versionConflicts"]}, {"event"})
        self.assertEqual(len(report["versionConflicts"]), 2)
        self.assertTrue(all(len(group["variants"]) == 2 for group in report["versionConflicts"]))
        self.assertTrue(any("fee-1" in issue for issue in report["issues"]))
        self.assertTrue(any("sell-1" in issue for issue in report["issues"]))
        self.assertTrue(all(metric["value"] is None for metric in report["metrics"].values()))
        self.assertEqual(report["holdings"], [])
        self.assertEqual(report["cashReconciliation"], [])
        self.assertIsNone(report["totalRub"])

    def test_orphaned_correction_blocks_report_total(self):
        snapshot = load("partial")
        snapshot["events"][6]["supersedes"] = "missing-digest"
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertTrue(any("unresolved correction predecessor" in issue for issue in result["issues"]))

    def test_correct_fractional_quantities_and_fifo_partial_sales(self):
        snapshot = load("partial")
        snapshot["events"][1]["quantity"] = "4.5"
        snapshot["events"][1]["cash"] = "-450"
        snapshot["events"][2]["quantity"] = "2.5"
        snapshot["events"][2]["cash"] = "-300"
        snapshot["events"][3]["quantity"] = "-5.5"
        snapshot["events"][3]["cash"] = "715"
        snapshot["b"]["positions"][0]["quantity"] = "1.5"
        snapshot["b"]["cash"][0]["amount"] = "783"
        snapshot["b"]["bankNav"][0]["amount"] = "970.5"
        result = calculate(snapshot)
        self.assertEqual(result["metrics"]["closed"]["value"], "145")
        self.assertEqual(result["holdings"][0]["quantity"], "1.5")
        self.assertEqual(result["holdings"][0]["basisRub"]["value"], "180")
        self.assertEqual(result["metrics"]["delta"]["value"], "0")
        self.assertEqual(result["totalRub"], "170.5")

    def test_initial_lots_preserve_proven_basis(self):
        snapshot = load("partial")
        snapshot["a"]["positions"] = [{"ref":{"id":"open-pos","source":"fixture","effective":"2026-01-01T00:00:00Z","received":"2026-01-01T00:00:00Z","digest":"1"},"account":"acct-a","uid":"share-1","quantity":"2"}]
        snapshot["a"]["cash"][0]["amount"] = "0"
        snapshot["a"]["bankNav"][0]["amount"] = "200"
        snapshot["initialLots"] = [{"ref":{"id":"opening-lot","source":"fixture","effective":"2026-01-01T00:00:00Z","received":"2026-01-01T00:00:00Z","digest":"1"},"account":"acct-a","uid":"share-1","quantity":"2","unitRub":"100","acquired":"2025-12-01T00:00:00Z","currency":"RUB"}]
        for row in snapshot["coverage"]:
            row["opened"] = "2025-12-01T00:00:00Z"
        add_lot_census(snapshot, "acct-a")
        snapshot["b"]["positions"][0]["quantity"] = "4"
        snapshot["b"]["bankNav"][0]["amount"] = "1208"
        # Two prior units at RUB 100 plus current buys, then sale of five leaves four.
        snapshot["events"][3]["quantity"] = "-5"
        snapshot["events"][3]["cash"] = "650"
        result = calculate(snapshot)
        self.assertEqual(result["totalRub"], "208")
        self.assertEqual(result["metrics"]["closed"]["value"], "150")
        self.assertEqual(result["holdings"][0]["basisRub"]["value"], "460")

    def test_internal_security_transfer_preserves_fifo_lot_basis(self):
        snapshot = load("transfer")
        t0, tm, t1 = "2026-01-01T00:00:00Z", "2026-01-01T12:00:00Z", "2026-01-02T00:00:00Z"
        ref = lambda ident, at: {"id":ident,"source":"fixture","effective":at,"received":at,"digest":"1"}
        old='2025-12-30T12:00:00Z'
        snapshot["a"]["positions"] = [{"ref":ref("a-pos",t0),"account":"acct-a","uid":"share-x","quantity":"2"}]
        snapshot["a"]["marks"] = [{"ref":ref("a-mark",t0),"uid":"share-x","currency":"RUB","price":"100"}]
        snapshot["a"]["cash"][0]["amount"] = "200"
        snapshot["a"]["cash"][1]["amount"] = "0"
        snapshot["a"]["bankNav"][0]["amount"] = "400"
        snapshot["a"]["bankNav"][1]["amount"] = "0"
        snapshot["b"]["positions"] = [{"ref":ref("b-pos",t1),"account":"acct-b","uid":"share-x","quantity":"2"}]
        snapshot["b"]["marks"] = [{"ref":ref("b-mark",t1),"uid":"share-x","currency":"RUB","price":"120"}]
        snapshot["b"]["cash"][0]["amount"] = "200"
        snapshot["b"]["cash"][1]["amount"] = "0"
        snapshot["b"]["bankNav"][0]["amount"] = "200"
        snapshot["b"]["bankNav"][1]["amount"] = "240"
        snapshot["events"] = [
            {"ref":ref("buy-x", old),"account":"acct-a","sequence":"1","currency":"RUB","kind":"fill","cash":"-200","uid":"share-x","quantity":"2","price":"100"},
            {"ref":ref("sec-out",tm),"account":"acct-a","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","uid":"share-x","quantity":"-2","link":"st-1"},
            {"ref":ref("sec-in",tm),"account":"acct-b","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","uid":"share-x","quantity":"2","link":"st-1"},
        ]
        snapshot["coverage"] = [dict(row, **{"from":"2025-12-30T00:00:00Z", "opened":"2025-12-30T00:00:00Z"}) for row in snapshot["coverage"]]
        result = calculate(snapshot)
        self.assertEqual(result["totalRub"], "40")
        self.assertEqual(result["holdings"][0]["account"], "acct-b")
        self.assertEqual(result["holdings"][0]["basisRub"]["value"], "200")
        self.assertEqual(result["holdings"][0]["openRub"]["value"], "40")

    def test_transferred_older_lot_keeps_fifo_priority_over_recipient_inventory(self):
        snapshot = load("transfer")
        a, b = snapshot["a"]["at"], snapshot["b"]["at"]
        ref = lambda ident, at: {"id":ident,"source":"fixture","effective":at,"received":at,"digest":"1"}
        snapshot["a"]["cash"] = [
            {"ref":ref("a-rub",a),"account":"acct-a","currency":"RUB","amount":"0"},
            {"ref":ref("b-rub",a),"account":"acct-b","currency":"RUB","amount":"0"},
        ]
        snapshot["a"]["positions"] = [
            {"ref":ref("a-pos",a),"account":"acct-a","uid":"X","quantity":"2"},
            {"ref":ref("b-pos",a),"account":"acct-b","uid":"X","quantity":"2"},
        ]
        snapshot["a"]["marks"] = [{"ref":ref("a-mark",a),"uid":"X","currency":"RUB","price":"200"}]
        snapshot["a"]["bankNav"] = [
            {"ref":ref("a-nav",a),"account":"acct-a","currency":"RUB","amount":"400"},
            {"ref":ref("b-nav",a),"account":"acct-b","currency":"RUB","amount":"400"},
        ]
        snapshot["b"]["cash"] = [{"ref":ref("b-cash",b),"account":"acct-b","currency":"RUB","amount":"300"}]
        snapshot["b"]["positions"] = [{"ref":ref("b-pos-end",b),"account":"acct-b","uid":"X","quantity":"3"}]
        snapshot["b"]["marks"] = [{"ref":ref("b-mark",b),"uid":"X","currency":"RUB","price":"300"}]
        snapshot["b"]["bankNav"] = [{"ref":ref("b-nav-end",b),"account":"acct-b","currency":"RUB","amount":"1200"}]
        t1, t2 = "2025-12-01T00:00:00Z", "2025-12-02T00:00:00Z"
        move, sale = "2026-01-01T12:00:00Z", "2026-01-01T18:00:00Z"
        snapshot["events"] = [
            {"ref":ref("buy-a",t1),"account":"acct-a","sequence":"1","currency":"RUB","kind":"fill","cash":"-200","quantity":"2","price":"100","uid":"X"},
            {"ref":ref("buy-b",t2),"account":"acct-b","sequence":"1","currency":"RUB","kind":"fill","cash":"-400","quantity":"2","price":"200","uid":"X"},
            {"ref":ref("out",move),"account":"acct-a","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","quantity":"-2","uid":"X","link":"st-priority"},
            {"ref":ref("in",move),"account":"acct-b","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","quantity":"2","uid":"X","link":"st-priority"},
            {"ref":ref("sale",sale),"account":"acct-b","sequence":"3","currency":"RUB","kind":"fill","cash":"300","quantity":"-1","price":"300","uid":"X"},
        ]
        for row in snapshot["coverage"]:
            row["from"] = "2025-11-30T00:00:00Z"
            row["opened"] = row["from"]
        result = calculate(snapshot)
        self.assertEqual(result["metrics"]["closed"]["value"], "200")
        self.assertEqual(result["metrics"]["openStart"]["value"], "200")
        self.assertEqual(result["metrics"]["openEnd"]["value"], "400")
        self.assertEqual(result["holdings"][0]["basisRub"]["value"], "500")
        self.assertEqual(result["totalRub"], "400")

    def test_initial_lot_transfer_preserves_fifo_and_refs(self):
        snapshot = load("transfer")
        a, b = snapshot["a"]["at"], snapshot["b"]["at"]
        ref = lambda ident, at: {"id":ident,"source":"fixture","effective":at,"received":at,"digest":"1"}
        snapshot["a"]["cash"] = [
            {"ref":ref("a-rub",a),"account":"acct-a","currency":"RUB","amount":"0"},
            {"ref":ref("b-rub",a),"account":"acct-b","currency":"RUB","amount":"0"},
        ]
        snapshot["a"]["positions"] = [
            {"ref":ref("a-pos",a),"account":"acct-a","uid":"X","quantity":"2"},
            {"ref":ref("b-pos",a),"account":"acct-b","uid":"X","quantity":"2"},
        ]
        snapshot["a"]["marks"] = [{"ref":ref("a-mark",a),"uid":"X","currency":"RUB","price":"200"}]
        snapshot["a"]["bankNav"] = [
            {"ref":ref("a-nav",a),"account":"acct-a","currency":"RUB","amount":"400"},
            {"ref":ref("b-nav",a),"account":"acct-b","currency":"RUB","amount":"400"},
        ]
        snapshot["b"]["cash"] = [{"ref":ref("b-cash",b),"account":"acct-b","currency":"RUB","amount":"300"}]
        snapshot["b"]["positions"] = [{"ref":ref("b-pos-end",b),"account":"acct-b","uid":"X","quantity":"3"}]
        snapshot["b"]["marks"] = [{"ref":ref("b-mark",b),"uid":"X","currency":"RUB","price":"300"}]
        snapshot["b"]["bankNav"] = [{"ref":ref("b-nav-end",b),"account":"acct-b","currency":"RUB","amount":"1200"}]
        snapshot["events"] = [
            {"ref":ref("out","2026-01-01T12:00:00Z"),"account":"acct-a","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","quantity":"-2","uid":"X","link":"st-initial"},
            {"ref":ref("in","2026-01-01T12:00:00Z"),"account":"acct-b","sequence":"2","currency":"RUB","kind":"securityTransfer","cash":"0","quantity":"2","uid":"X","link":"st-initial"},
            {"ref":ref("sale","2026-01-01T18:00:00Z"),"account":"acct-b","sequence":"3","currency":"RUB","kind":"fill","cash":"300","quantity":"-1","price":"300","uid":"X"},
        ]
        snapshot["initialLots"] = [
            {"ref":ref("old-a","2025-12-01T00:00:00Z"),"account":"acct-a","uid":"X","quantity":"2","unitRub":"100","acquired":"2025-12-01T00:00:00Z","currency":"RUB"},
            {"ref":ref("new-b","2025-12-02T00:00:00Z"),"account":"acct-b","uid":"X","quantity":"2","unitRub":"200","acquired":"2025-12-02T00:00:00Z","currency":"RUB"},
        ]
        add_lot_census(snapshot, "acct-a")
        add_lot_census(snapshot, "acct-b")
        for row in snapshot["coverage"]:
            row["from"] = "2025-11-30T00:00:00Z"
            row["opened"] = row["from"]
        result = calculate(snapshot)
        self.assertEqual(result["metrics"]["closed"]["value"], "200")
        self.assertEqual(result["holdings"][0]["basisRub"]["value"], "500")
        self.assertEqual(result["totalRub"], "400")

    def test_rate_sources_are_in_metric_evidence(self):
        result = calculate(load("fx"))
        self.assertTrue(any("rate-2026-01-04" in ref for ref in result["metrics"]["openEnd"]["refs"]))

    def test_missing_pre_a_coverage_makes_opening_inventory_unknown(self):
        snapshot = load("window")
        a = snapshot["a"]["at"]
        for row in snapshot["coverage"]:
            if row["stream"] == "events":
                row["from"] = a
        report = calculate(snapshot)
        self.assertIsNone(report["totalRub"])
        self.assertIsNone(report["metrics"]["closed"]["value"])
        self.assertIsNone(report["metrics"]["openStart"]["value"])
        self.assertFalse(report["allTime"])
        self.assertTrue(any("events coverage for opening inventory" in issue for issue in report["issues"]))

    def test_complete_initial_lot_census_proves_window_opening_without_double_replay(self):
        snapshot = load("window")
        a = snapshot["a"]["at"]
        snapshot["initialLots"] = [
            {"ref":{"id":"lot-4","source":"fixture","effective":"2026-01-01T02:00:00Z","received":a,"digest":"1"},
             "account":"acct-a","uid":"share-1","quantity":"4","unitRub":"100","acquired":"2026-01-01T02:00:00Z","currency":"RUB"},
            {"ref":{"id":"lot-3","source":"fixture","effective":"2026-01-01T03:00:00Z","received":a,"digest":"1"},
             "account":"acct-a","uid":"share-1","quantity":"3","unitRub":"120","acquired":"2026-01-01T03:00:00Z","currency":"RUB"},
        ]
        add_lot_census(snapshot, "acct-a")
        for row in snapshot["coverage"]:
            if row["stream"] == "events":
                row["from"] = a
        report = calculate(snapshot)
        self.assertEqual(report["totalRub"], "148")
        self.assertEqual(report["metrics"]["openStart"]["value"], "10")
        self.assertEqual(report["metrics"]["closed"]["value"], "130")

    def test_initial_lot_source_currency_and_old_acquisition_need_provenance(self):
        def census_snapshot():
            snapshot = load("window")
            a = snapshot["a"]["at"]
            snapshot["initialLots"] = [
                {"ref":{"id":"lot-4","source":"fixture","effective":"2026-01-01T02:00:00Z","received":a,"digest":"1"},
                 "account":"acct-a","uid":"share-1","quantity":"4","unitRub":"100","acquired":"2026-01-01T02:00:00Z","currency":"RUB"},
                {"ref":{"id":"lot-3","source":"fixture","effective":"2026-01-01T03:00:00Z","received":a,"digest":"1"},
                 "account":"acct-a","uid":"share-1","quantity":"3","unitRub":"120","acquired":"2026-01-01T03:00:00Z","currency":"RUB"},
            ]
            add_lot_census(snapshot, "acct-a")
            for row in snapshot["coverage"]:
                if row["stream"] == "events":
                    row["from"] = a
            return snapshot

        missing_currency = census_snapshot()
        for lot in missing_currency["initialLots"]:
            lot.pop("currency")
        report = calculate(missing_currency)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("currency is missing" in issue for issue in report["issues"]))

        unbound = census_snapshot()
        next(row for row in unbound["coverage"] if row["stream"] == "initialLots")["ref"]["source"] = "other-source"
        report = calculate(unbound)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("coverage source" in issue for issue in report["issues"]))

        old_acquisition = census_snapshot()
        for lot in old_acquisition["initialLots"]:
            lot["acquired"] = "2025-12-01T00:00:00Z"
            lot["ref"]["effective"] = lot["acquired"]
            lot["ref"]["received"] = old_acquisition["a"]["at"]
        report = calculate(old_acquisition)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("initial lot evidence is invalid" in issue for issue in report["issues"]))

    def test_preopening_lot_transfer_preserves_acquisition_and_basis(self):
        snapshot = preopening_transfer_snapshot()
        report = calculate(snapshot)
        self.assertEqual(report["totalRub"], "20")
        self.assertEqual(report["metrics"]["openStart"]["value"], "40")
        self.assertEqual(report["metrics"]["openEnd"]["value"], "60")
        evidence = " ".join(report["metrics"]["openStart"]["refs"])
        for ref_id in ("opening-lot", "buy-old", "transfer-out", "transfer-in"):
            self.assertIn(ref_id, evidence)

    def test_preopening_foreign_lot_carries_its_acquisition_rate_reference(self):
        snapshot = preopening_transfer_snapshot()
        snapshot["initialLots"][0].update(currency="USD", unitRub="9000")
        for event in snapshot["events"]:
            event["currency"] = "USD"
        for name, price, nav in (("a", "120", "24000"), ("b", "130", "33800")):
            snapshot[name]["marks"][0].update(currency="USD", price=price)
            snapshot[name]["bankNav"][1]["amount"] = nav
        def rate(date, value):
            at = f"{date}T00:00:00Z"
            return {"ref":{"id":f"usd-{date}","source":"fixture","effective":at,
                            "received":at,"digest":date},"currency":"USD","date":date,
                    "nominal":"1","value":value}
        snapshot["rates"] = [rate("2025-12-01", "90"), rate("2026-01-02", "100"), rate("2026-01-03", "130")]
        report = calculate(snapshot)
        self.assertEqual(report["totalRub"], "9800")
        evidence = " ".join(report["metrics"]["openStart"]["refs"])
        for ref_id in ("buy-old", "transfer-out", "transfer-in", "opening-lot", "usd-2025-12-01"):
            self.assertIn(ref_id, evidence)

    def test_preopening_transfer_lot_rejects_unproven_fifo_links(self):
        mutations = {
            "one omitted pair member": lambda s: s["initialLots"][0].pop("acquiredRef"),
            "other omitted pair member": lambda s: s["initialLots"][0].pop("transferLink"),
            "wrong-source transfer leg": lambda s: s["events"][2]["ref"].update(source="other"),
            "wrong account acquisition id": lambda s: s["events"][0].update(account="acct-b"),
            "nonzero transfer cash": lambda s: s["events"][1].update(cash="1"),
            "currency mismatch": lambda s: s["events"][2].update(currency="USD"),
            "lot currency mismatch": lambda s: s["initialLots"][0].update(currency="USD"),
            "inventory predates transfer": lambda s: s["initialLots"][0]["ref"].update(effective="2025-12-31T00:00:00Z"),
            "competing older FIFO lot": lambda s: s["events"].insert(0, {
                "ref":{"id":"older-buy","source":"fixture","effective":"2025-12-01T06:00:00Z",
                       "received":"2025-12-01T06:00:00Z","digest":"older"},
                "account":"acct-a","sequence":"2","currency":"RUB","kind":"fill","cash":"-200",
                "uid":"X","quantity":"2","price":"100"}),
            "sender sells acquired lot": lambda s: s["events"].insert(1, {
                "ref":{"id":"sender-sale","source":"fixture","effective":"2025-12-20T00:00:00Z",
                       "received":"2025-12-20T00:00:00Z","digest":"sale"},
                "account":"acct-a","sequence":"2","currency":"RUB","kind":"fill","cash":"100",
                "uid":"X","quantity":"-1","price":"100"}),
            "sender coverage gap": lambda s: next(row for row in s["coverage"]
                if row["account"] == "acct-a" and row["stream"] == "events").__setitem__("from", "2025-12-10T00:00:00Z"),
            "reused transfer pair": lambda s: s["initialLots"].append({
                **s["initialLots"][0], "ref":{**s["initialLots"][0]["ref"], "id":"second-lot", "digest":"second"}}),
            "recipient trade before census": lambda s: s["events"].append({
                "ref":{"id":"recipient-sale","source":"fixture","effective":"2026-01-01T18:00:00Z",
                       "received":"2026-01-01T18:00:00Z","digest":"sale"},
                "account":"acct-b","sequence":"3","currency":"RUB","kind":"fill","cash":"130",
                "uid":"X","quantity":"-1","price":"130"}),
            "recipient trade later sequence at transfer instant": lambda s: s["events"].append({
                "ref":{"id":"same-time-sale","source":"fixture","effective":"2026-01-01T12:00:00Z",
                       "received":"2026-01-01T12:00:00Z","digest":"same-time"},
                "account":"acct-b","sequence":"3","currency":"RUB","kind":"fill","cash":"130",
                "uid":"X","quantity":"-1","price":"130"}),
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                snapshot = preopening_transfer_snapshot()
                mutate(snapshot)
                if label == "competing older FIFO lot":
                    snapshot["events"][1]["ref"]["effective"] = "2025-12-01T12:00:00Z"
                    snapshot["events"][1]["ref"]["received"] = "2025-12-01T12:00:00Z"
                    snapshot["initialLots"][0]["acquired"] = "2025-12-01T12:00:00Z"
                report = calculate(snapshot)
                self.assertIsNone(report["totalRub"])
                self.assertFalse(report["allTime"])
                self.assertTrue(any("initial lot" in issue or "security transfer" in issue or "securityTransfer" in issue
                                    for issue in report["issues"]))

    def test_transferred_lot_proof_shape_errors_are_structured_and_cli_safe(self):
        cases = {}
        wrong_kind = preopening_transfer_snapshot()
        wrong_kind["events"][0].update(kind="fund", cash="200")
        for field in ("quantity", "price", "uid"):
            wrong_kind["events"][0].pop(field)
        cases["acquired reference names a fund"] = wrong_kind
        for field in ("uid", "quantity"):
            both_legs = preopening_transfer_snapshot()
            for event in both_legs["events"][1:]:
                event.pop(field)
            cases[f"both transfer legs omit {field}"] = both_legs
            for index in (1, 2):
                one_leg = preopening_transfer_snapshot()
                one_leg["events"][index].pop(field)
                cases[f"transfer leg {index} omits {field}"] = one_leg
        for field in ("cash", "account", "ref", "link", "currency"):
            missing = preopening_transfer_snapshot()
            missing["events"][1].pop(field)
            cases[f"transfer leg omits {field}"] = missing
        empty_reference = preopening_transfer_snapshot()
        empty_reference["initialLots"][0]["acquiredRef"] = ""
        cases["empty acquiredRef"] = empty_reference
        invalid_link = preopening_transfer_snapshot()
        invalid_link["initialLots"][0]["transferLink"] = []
        cases["non-string transferLink"] = invalid_link
        repeated_invalid = preopening_transfer_snapshot()
        repeated_invalid["events"][1].pop("uid")
        repeated_invalid["events"].append(deepcopy(repeated_invalid["events"][1]))
        cases["repeated malformed leg"] = repeated_invalid
        for label, snapshot in cases.items():
            with self.subTest(case=label):
                report = calculate(snapshot)
                normalized = normalize(snapshot)
                self.assertEqual(canonical(normalized), canonical(normalize(normalized)))
                self.assertIsNone(report["totalRub"])
                self.assertFalse(report["allTime"])
                self.assertEqual(report["holdings"], [])
                self.assertTrue(all(metric["value"] is None for metric in report["metrics"].values()))
                self.assertTrue(report["issues"])
                replayed = replay(snapshot)
                self.assertIsNone(replayed["closed"])
                self.assertEqual(replayed["lots"], {})
                if label == "acquired reference names a fund":
                    self.assertTrue(any("expected fill" in issue for issue in report["issues"]))
                elif "omit" in label:
                    field = label.rsplit(" ", 1)[-1]
                    self.assertTrue(any(f"requires {field}" in issue or f"invalid or missing {field}" in issue
                                        for issue in report["issues"]))
                cli = subprocess.run([sys.executable, "-B", "-m", "adapters.tinvest.accounting"],
                                     input=canonical(snapshot), capture_output=True, cwd=ROOT, check=False)
                self.assertEqual(cli.returncode, 0)
                self.assertEqual(cli.stdout, canonical(report))

    def test_fifo_transfer_tag_includes_source_and_rejects_competing_purchase(self):
        snapshot = preopening_transfer_snapshot()
        competing = deepcopy(snapshot["events"][0])
        competing["ref"].update(source="other", digest="other-buy")
        competing.update(sequence="0", price="50", cash="-100")
        snapshot["events"].insert(0, competing)
        for name, nav in (("a", "240"), ("b", "260")):
            position = deepcopy(snapshot[name]["positions"][0])
            position["account"] = "acct-a"
            position["ref"].update(id=f"sender-{name}", digest=f"sender-{name}")
            snapshot[name]["positions"].append(position)
            snapshot[name]["bankNav"][0]["amount"] = nav
        for stream in ("events", "positions"):
            coverage = deepcopy(next(row for row in snapshot["coverage"]
                                     if row["account"] == "acct-a" and row["stream"] == stream))
            coverage["ref"].update(id=f"other-{stream}", source="other", digest=f"other-{stream}")
            snapshot["coverage"].append(coverage)
        report = calculate(snapshot)
        self.assertIsNone(report["totalRub"])
        self.assertFalse(report["allTime"])
        self.assertTrue(any("initial lot evidence is invalid" in issue for issue in report["issues"]))

    def test_transferred_lot_requires_receiver_history_through_boundary_a(self):
        gap = preopening_transfer_snapshot()
        a, b = gap["a"]["at"], gap["b"]["at"]
        effective = "2026-01-01T13:00:00Z"
        gap["initialLots"][0]["ref"].update(effective=effective, received=a)
        row = next(row for row in gap["coverage"] if row["account"] == "acct-b" and row["stream"] == "events")
        row["to"] = effective
        after = deepcopy(row)
        after.update(**{"from":a, "to":b})
        after["ref"].update(id="after-a", digest="after-a")
        gap["coverage"].append(after)
        report = calculate(gap)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("acct-b source fixture" in issue and "events coverage" in issue for issue in report["issues"]))

        sold = preopening_transfer_snapshot()
        sold["initialLots"][0]["ref"].update(effective=effective, received=sold["a"]["at"])
        sale_time, rebuy_time = "2026-01-01T14:00:00Z", "2026-01-01T15:00:00Z"
        sold["events"].extend([
            {"ref":{"id":"fund-after-record","source":"fixture","effective":"2026-01-01T13:30:00Z",
                    "received":"2026-01-01T13:30:00Z","digest":"fund"},
             "account":"acct-b","sequence":"3","currency":"RUB","kind":"fund","cash":"100"},
            {"ref":{"id":"sale-old","source":"fixture","effective":sale_time,"received":sale_time,"digest":"sale"},
             "account":"acct-b","sequence":"4","currency":"RUB","kind":"fill","cash":"300","uid":"X","quantity":"-2","price":"150"},
            {"ref":{"id":"rebuy-new","source":"fixture","effective":rebuy_time,"received":rebuy_time,"digest":"rebuy"},
             "account":"acct-b","sequence":"5","currency":"RUB","kind":"fill","cash":"-400","uid":"X","quantity":"2","price":"200"},
        ])
        report = calculate(sold)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("initial lot evidence is invalid" in issue for issue in report["issues"]))

    def test_opening_inventory_coverage_cannot_bridge_sources(self):
        snapshot = load("window")
        a, b = snapshot["a"]["at"], snapshot["b"]["at"]
        original = next(row for row in snapshot["coverage"] if row["stream"] == "events")
        original["to"] = "2026-01-01T02:30:00Z"
        tail = deepcopy(original)
        tail.update(**{"from":a, "to":b})
        tail["ref"].update(id="events-after-a", digest="events-after-a")
        snapshot["coverage"].append(tail)
        other = deepcopy(tail)
        other.update(**{"from":"2026-01-01T02:30:00Z"})
        other["ref"].update(id="other-events", source="other", digest="other-events")
        snapshot["coverage"].append(other)
        snapshot["events"].append({
            "ref":{"id":"other-fee","source":"other","effective":"2026-01-01T05:30:00Z",
                   "received":"2026-01-01T05:30:00Z","digest":"other-fee"},
            "account":"acct-a","sequence":"10","currency":"RUB","kind":"fee","cash":"0"})
        report = calculate(snapshot)
        self.assertIsNone(report["totalRub"])
        self.assertFalse(report["allTime"])
        self.assertTrue(any("source fixture" in issue and "events coverage" in issue for issue in report["issues"]))

    def test_refund_pairs_are_independent_across_sources_with_same_link(self):
        snapshot = load("partial")
        snapshot["events"][7]["link"] = "tax-charge"
        def tax_event(ident, source, at, amount, sequence):
            return {"ref":{"id":ident,"source":source,"effective":at,"received":at,"digest":ident},
                    "account":"acct-a","sequence":sequence,"currency":"RUB","kind":"tax",
                    "cash":amount,"link":"tax-charge"}
        snapshot["events"].extend([
            tax_event("refund-fixture", "fixture", "2026-01-01T10:00:00Z", "1", "10"),
            tax_event("charge-other", "other", "2026-01-01T08:30:00Z", "-3", "11"),
            tax_event("refund-other", "other", "2026-01-01T11:00:00Z", "1", "12"),
        ])
        coverage = deepcopy(next(row for row in snapshot["coverage"] if row["stream"] == "events"))
        coverage["ref"].update(id="other-events", source="other", digest="other-events")
        snapshot["coverage"].append(coverage)
        snapshot["b"]["cash"][0]["amount"] = "707"
        snapshot["b"]["bankNav"][0]["amount"] = "957"
        valid = calculate(snapshot)
        self.assertEqual(valid["metrics"]["taxes"]["value"], "4")
        self.assertEqual(valid["cashReconciliation"][0]["observedEnding"], "707")
        self.assertEqual(valid["totalRub"], "157")
        self.assertEqual(valid["metrics"]["control"]["value"], "157")

        missing_charge = deepcopy(snapshot)
        missing_charge["events"] = [event for event in missing_charge["events"] if event["ref"]["id"] != "charge-other"]
        invalid = calculate(missing_charge)
        self.assertIsNone(invalid["metrics"]["taxes"]["value"])
        self.assertIsNone(invalid["totalRub"])

    def test_future_and_conflicting_open_dates_are_not_all_time(self):
        for change in ("future", "conflict"):
            with self.subTest(change=change):
                snapshot = load("partial")
                event_rows = [row for row in snapshot["coverage"] if row["stream"] == "events"]
                if change == "future":
                    for row in snapshot["coverage"]:
                        row["opened"] = "2099-01-01T00:00:00Z"
                else:
                    event_rows[0]["opened"] = "2025-12-31T00:00:00Z"
                report = calculate(snapshot)
                self.assertIsNone(report["totalRub"])
                self.assertFalse(report["allTime"])
                self.assertTrue(any("opening" in issue or "precedes" in issue for issue in report["issues"]))

    def test_multiple_account_openings_need_independent_zero_state(self):
        snapshot = load("transfer")
        a = snapshot["a"]["at"]
        opens = {"acct-a": a, "acct-b": "2026-01-01T12:00:00Z"}
        for row in snapshot["coverage"]:
            row["opened"] = opens[row["account"]]
        for row in snapshot["a"]["cash"] + snapshot["a"]["bankNav"]:
            row["amount"] = "0"
        for row in snapshot["b"]["cash"] + snapshot["b"]["bankNav"]:
            row["amount"] = "100" if row["account"] == "acct-a" else "200"
        snapshot["events"] = [
            {"ref":{"id":f"fund-{account}","source":"fixture","effective":at,"received":at,"digest":account},
             "account":account,"currency":"RUB","sequence":"1","kind":"fund","cash":amount}
            for account, amount, at in (("acct-a", "100", "2026-01-01T06:00:00Z"),
                                         ("acct-b", "200", "2026-01-01T18:00:00Z"))
        ]
        report = calculate(snapshot)
        self.assertEqual(report["totalRub"], "0")
        self.assertTrue(report["allTime"])
        self.assertEqual(report["metrics"]["funding"]["value"], "300")

        on_boundary = load("transfer")
        for row in on_boundary["coverage"]:
            row["opened"] = opens[row["account"]]
        on_boundary["a"]["cash"] = [dict(row, amount="100" if row["account"] == "acct-a" else "0")
                                     for row in on_boundary["a"]["cash"]]
        on_boundary["a"]["bankNav"] = [dict(row, amount="100" if row["account"] == "acct-a" else "0")
                                        for row in on_boundary["a"]["bankNav"]]
        on_boundary["b"]["cash"] = [dict(row, amount="100" if row["account"] == "acct-a" else "200")
                                     for row in on_boundary["b"]["cash"]]
        on_boundary["b"]["bankNav"] = [dict(row, amount="100" if row["account"] == "acct-a" else "200")
                                        for row in on_boundary["b"]["bankNav"]]
        on_boundary["events"] = [
            {"ref":{"id":"fund-at-a","source":"fixture","effective":a,"received":a,"digest":"1"},
             "account":"acct-a","currency":"RUB","sequence":"1","kind":"fund","cash":"100"},
            {"ref":{"id":"fund-after-a","source":"fixture","effective":"2026-01-01T18:00:00Z",
                "received":"2026-01-01T18:00:00Z","digest":"2"},"account":"acct-b","currency":"RUB",
             "sequence":"1","kind":"fund","cash":"200"},
        ]
        report = calculate(on_boundary)
        self.assertEqual(report["totalRub"], "0")
        self.assertFalse(report["allTime"])

        nonzero = load("transfer")
        for row in nonzero["coverage"]:
            row["opened"] = opens[row["account"]]
        nonzero["a"]["cash"] = [dict(row, amount="0" if row["account"] == "acct-a" else "-100")
                                   for row in nonzero["a"]["cash"]]
        nonzero["a"]["bankNav"] = [dict(row, amount="0") for row in nonzero["a"]["bankNav"]]
        nonzero["a"]["positions"] = [{"ref":{"id":"preopen-position","source":"fixture","effective":a,
            "received":a,"digest":"1"},"account":"acct-b","uid":"share-x","quantity":"1"}]
        nonzero["a"]["marks"] = [{"ref":{"id":"preopen-mark","source":"fixture","effective":a,
            "received":a,"digest":"1"},"uid":"share-x","currency":"RUB","price":"100"}]
        nonzero["events"] = []
        report = calculate(nonzero)
        self.assertIsNone(report["totalRub"])
        self.assertFalse(report["allTime"])
        self.assertTrue(any("nonzero" in issue or "does not prove a zero state" in issue for issue in report["issues"]))

    def test_coverage_is_source_qualified_and_requires_continuity_for_empty_streams(self):
        unrelated = load("window")
        for row in unrelated["coverage"]:
            row["ref"]["source"] = "different-unbound-source"
        report = calculate(unrelated)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("coverage source" in issue for issue in report["issues"]))
        self.assertTrue(all(metric["value"] is None for metric in report["metrics"].values()))

        gap = load("window")
        a, b = gap["a"]["at"], gap["b"]["at"]
        rows = [row for row in gap["coverage"] if row["stream"] == "events"]
        base = rows.pop()
        first = dict(base, to="2026-01-01T03:40:00Z", ref=dict(base["ref"], id="event-window-1"))
        second = dict(base, **{"from":"2026-01-01T03:50:00Z", "to":b}, ref=dict(base["ref"], id="event-window-2"))
        gap["coverage"] = [row for row in gap["coverage"] if row["stream"] != "events"] + [first, second]
        report = calculate(gap)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("incomplete events coverage" in issue for issue in report["issues"]))

        empty_gap = load("transfer")
        empty_gap["coverage"] = [row for row in empty_gap["coverage"]
                                 if not (row["account"] == "acct-b" and row["stream"] == "positions")]
        report = calculate(empty_gap)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("positions coverage" in issue for issue in report["issues"]))

    def test_refund_requires_unique_prior_charge_and_cumulative_limit(self):
        orphan = load("partial")
        tax = orphan["events"][7]
        tax["cash"], tax["link"] = "3", "missing-tax-charge"
        orphan["b"]["cash"][0]["amount"] = "714"
        orphan["b"]["bankNav"][0]["amount"] = "964"
        report = calculate(orphan)
        self.assertIsNone(report["metrics"]["taxes"]["value"])
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("unique preceding charge" in issue for issue in report["issues"]))

        valid = load("partial")
        charge = valid["events"][7]
        charge["link"] = "tax-charge"
        for n, amount, at in ((10, "1", "2026-01-01T09:30:00Z"), (11, "2", "2026-01-01T09:45:00Z")):
            valid["events"].append({"ref":{"id":f"refund-{n}","source":"fixture","effective":at,
                "received":at,"digest":str(n)},"account":"acct-a","sequence":str(n),
                "currency":"RUB","kind":"tax","cash":amount,"link":"tax-charge"})
        valid["b"]["cash"][0]["amount"] = "711"
        valid["b"]["bankNav"][0]["amount"] = "961"
        report = calculate(valid)
        self.assertEqual(report["metrics"]["taxes"]["value"], "0")
        self.assertFalse(any("refund" in issue for issue in report["issues"]))

        for seq, allowed in (("9", True), ("10", True), ("8", False), ("7", False)):
            same_time = load("partial")
            charge = same_time["events"][7]
            charge["link"] = "tax-charge"
            refund = {"ref":{"id":"same-time-refund","source":"fixture","effective":charge["ref"]["effective"],
                "received":charge["ref"]["effective"],"digest":seq},"account":"acct-a","sequence":seq,
                "currency":"RUB","kind":"tax","cash":"3","link":"tax-charge"}
            same_time["events"].append(refund)
            same_time["b"]["cash"][0]["amount"] = "711"
            same_time["b"]["bankNav"][0]["amount"] = "961"
            report = calculate(same_time)
            with self.subTest(sequence=seq):
                self.assertEqual(report["metrics"]["taxes"]["value"], "0" if allowed else None)
                self.assertEqual(report["totalRub"], "161" if allowed else None)
        repeated_sequence = load("partial")
        charge = repeated_sequence["events"][7]
        charge["link"] = "tax-charge"
        repeated_sequence["events"].append({"ref":{"id":"later-refund","source":"fixture","effective":"2026-01-01T09:30:00Z",
            "received":"2026-01-01T09:30:00Z","digest":"same-sequence"},"account":"acct-a","sequence":"8",
            "currency":"RUB","kind":"tax","cash":"3","link":"tax-charge"})
        repeated_sequence["b"]["cash"][0]["amount"] = "711"
        repeated_sequence["b"]["bankNav"][0]["amount"] = "961"
        report = calculate(repeated_sequence)
        self.assertEqual(report["metrics"]["taxes"]["value"], "0")
        self.assertEqual(report["totalRub"], "161")

        over = load("partial")
        charge = over["events"][7]
        charge["link"] = "tax-charge"
        over["events"].extend([
            {"ref":{"id":f"refund-{n}","source":"fixture","effective":f"2026-01-01T09:{n}0:00Z","received":f"2026-01-01T09:{n}0:00Z","digest":str(n)},
             "account":"acct-a","sequence":str(n),"currency":"RUB","kind":"tax","cash":"2","link":"tax-charge"}
            for n in (1, 2)
        ])
        report = calculate(over)
        self.assertIsNone(report["metrics"]["taxes"]["value"])
        self.assertIsNone(report["totalRub"])
        prior_charge = {"ref":{"id":"prior-tax-charge","source":"fixture","effective":"2025-12-30T00:00:00Z",
            "received":"2025-12-30T00:00:00Z","digest":"old"},"account":"acct-a","sequence":"20",
            "currency":"RUB","kind":"tax","cash":"-3","link":"old-tax-charge"}
        prior_refund = {"ref":{"id":"prior-tax-refund","source":"fixture","effective":"2025-12-31T00:00:00Z",
            "received":"2025-12-31T00:00:00Z","digest":"old-refund"},"account":"acct-a","sequence":"21",
            "currency":"RUB","kind":"tax","cash":"2","link":"old-tax-charge"}
        current_refund = {"ref":{"id":"current-tax-refund","source":"fixture","effective":"2026-01-01T09:30:00Z",
            "received":"2026-01-01T09:30:00Z","digest":"current-refund"},"account":"acct-a","sequence":"22",
            "currency":"RUB","kind":"tax","cash":"2","link":"old-tax-charge"}
        prior = load("partial")
        prior["events"].extend((prior_charge, prior_refund, current_refund))
        for row in prior["coverage"]:
            row["from"] = "2025-12-29T00:00:00Z"
            row["opened"] = "2025-12-29T00:00:00Z"
        report = calculate(prior)
        self.assertIsNone(report["metrics"]["taxes"]["value"])
        self.assertTrue(any("continuous history" in issue for issue in report["issues"]))

        covered = load("partial")
        covered["events"] = [event for event in covered["events"] if event["kind"] != "tax"]
        covered["events"].extend([
            {"ref":{"id":"covered-tax-charge","source":"fixture","effective":"2025-12-30T00:00:00Z","received":"2025-12-30T00:00:00Z","digest":"1"},
             "account":"acct-a","sequence":"8","currency":"RUB","kind":"tax","cash":"-3","link":"covered-charge"},
            {"ref":{"id":"covered-prior-refund","source":"fixture","effective":"2025-12-31T00:00:00Z","received":"2025-12-31T00:00:00Z","digest":"2"},
             "account":"acct-a","sequence":"9","currency":"RUB","kind":"tax","cash":"1","link":"covered-charge"},
            {"ref":{"id":"covered-period-refund","source":"fixture","effective":"2026-01-01T09:30:00Z","received":"2026-01-01T09:30:00Z","digest":"3"},
             "account":"acct-a","sequence":"10","currency":"RUB","kind":"tax","cash":"2","link":"covered-charge"},
        ])
        for row in covered["coverage"]:
            row["from"] = "2025-12-29T00:00:00Z"
            row["opened"] = "2025-12-29T00:00:00Z"
        covered["a"]["cash"][0]["amount"] = "-2"
        covered["a"]["bankNav"][0]["amount"] = "-2"
        covered["b"]["cash"][0]["amount"] = "711"
        covered["b"]["bankNav"][0]["amount"] = "961"
        report = calculate(covered)
        self.assertEqual(report["metrics"]["taxes"]["value"], "-2")
        self.assertEqual(report["totalRub"], "163")

    def test_future_boundary_evidence_and_nonpositive_share_prices_are_unknown(self):
        for boundary_name, group in (("a", "cash"), ("a", "positions"), ("a", "marks"), ("a", "bankNav"),
                                     ("b", "cash"), ("b", "positions"), ("b", "marks"), ("b", "bankNav")):
            with self.subTest(boundary=boundary_name, group=group):
                future = load("window")
                row = future[boundary_name][group][0]
                row["ref"]["effective"] = "2099-01-01T00:00:00Z"
                row["ref"]["received"] = "2099-01-01T00:00:00Z"
                report = calculate(future)
                self.assertIsNone(report["totalRub"])
                if boundary_name == "a":
                    self.assertIsNone(report["metrics"]["navStart"]["value"])
                else:
                    self.assertIsNone(report["metrics"]["navEnd"]["value"])
                self.assertEqual(report["cashReconciliation"], [])
                self.assertTrue(any("invalid evidence for boundary" in issue for issue in report["issues"]))
                self.assertEqual(report["holdings"], [])
                self.assertTrue(all(metric["value"] is None and metric["displayRub"] is None
                                    for metric in report["metrics"].values()))

        for price in ("0", "-125"):
            with self.subTest(price=price):
                snapshot = load("partial")
                snapshot["b"]["marks"][0]["price"] = price
                report = calculate(snapshot)
                self.assertIsNone(report["totalRub"])
                self.assertIsNone(report["metrics"]["navEnd"]["value"])
                self.assertIsNone(report["metrics"]["openEnd"]["value"])
                self.assertTrue(any("non-positive share mark" in issue for issue in report["issues"]))

        negative_fill = load("partial")
        negative_fill["events"][1]["price"] = "-100"
        negative_fill["events"][1]["cash"] = "400"
        negative_fill["b"]["cash"][0]["amount"] = "1508"
        negative_fill["b"]["bankNav"][0]["amount"] = "1758"
        report = calculate(negative_fill)
        self.assertIsNone(report["totalRub"])
        self.assertTrue(any("non-positive ordinary share execution price" in issue for issue in report["issues"]))

        invalid_basis = load("window")
        invalid_basis["initialLots"] = [{"ref":{"id":"bad-basis","source":"fixture","effective":"2026-01-01T02:00:00Z",
            "received":invalid_basis["a"]["at"],"digest":"1"},"account":"acct-a","uid":"share-1","quantity":"7",
            "unitRub":"0","acquired":"2026-01-01T02:00:00Z","currency":"RUB"}]
        add_lot_census(invalid_basis, "acct-a")
        report = calculate(invalid_basis)
        self.assertIsNone(report["totalRub"])
        self.assertIsNone(report["metrics"]["openStart"]["value"])
        self.assertTrue(any("non-positive initial share basis" in issue for issue in report["issues"]))

        late_received = load("partial")
        late_received["b"]["marks"][0]["ref"]["received"] = "2099-01-01T00:00:00Z"
        report = calculate(late_received)
        self.assertEqual(report["totalRub"], "158")

    def test_timestamp_and_impossible_fx_dates_are_rejected(self):
        for value in ("2026-01-02T23:00:00Z", "2026-02-30"):
            with self.subTest(value=value):
                snapshot = load("fx")
                next(row for row in snapshot["rates"] if row["date"] == "2026-01-03")["date"] = value
                report = calculate(snapshot)
                self.assertIsNone(report["totalRub"])
                self.assertTrue(any("invalid FX calendar date" in issue for issue in report["issues"]))

        moscow = load("fx")
        purchase = next(row for row in moscow["events"] if row["ref"]["id"] == "fx-buy")
        purchase["ref"]["effective"] = "2026-01-02T23:00:00Z"
        purchase["ref"]["received"] = "2026-01-02T23:00:00Z"
        report = calculate(moscow)
        self.assertEqual(report["holdings"][0]["basisRub"]["value"], "540")

    def test_precision_failures_are_structured_and_cli_is_byte_stable(self):
        snapshot = load("fx")
        snapshot["rates"][0]["nominal"] = "42535295865117307932921825928971026432"
        snapshot["rates"][0]["value"] = "1"
        snapshot["rates"][-1]["value"] = "99999999999999999999999999999999999999"
        snapshot["b"]["bankNav"] = []
        report = calculate(snapshot)
        self.assertIsNone(report["totalRub"])
        self.assertFalse(report["allTime"])
        self.assertTrue(any("precision failure" in issue for issue in report["issues"]))
        self.assertEqual(report["holdings"], [])
        self.assertEqual(report["cashReconciliation"], [])

        payload = canonical(snapshot)
        command = [sys.executable, "-B", "-m", "adapters.tinvest.accounting"]
        first = subprocess.run(command, input=payload, cwd=ROOT, capture_output=True, check=True)
        second = subprocess.run(command, input=payload, cwd=ROOT, capture_output=True, check=True)
        self.assertEqual(first.stdout, second.stdout)
        self.assertEqual(first.stdout, canonical(calculate(snapshot)))
        self.assertTrue(any("precision failure" in issue for issue in json.loads(first.stdout)["issues"]))


class DeterministicCliTests(unittest.TestCase):
    def test_cli_replays_same_stdin_bytes_without_network(self):
        payload = (FIXTURES / "partial.json").read_bytes()
        command = [sys.executable, "-B", "-m", "adapters.tinvest.accounting"]
        first = subprocess.run(command, input=payload, cwd=ROOT, capture_output=True, check=True)
        second = subprocess.run(command, input=payload, cwd=ROOT, capture_output=True, check=True)
        self.assertEqual(first.stdout, second.stdout)
        report = json.loads(first.stdout)
        self.assertEqual(report["totalRub"], "158")

    def test_conflict_cli_is_canonical_and_order_independent(self):
        snapshot = load("partial")
        original = snapshot["events"][6]
        alternate = dict(original, cash="-6")
        one = dict(snapshot, events=[*snapshot["events"], alternate])
        two = dict(snapshot, events=[*snapshot["events"], alternate, dict(original)])
        first = subprocess.run([sys.executable, "-B", "-m", "adapters.tinvest.accounting"],
                               input=json.dumps(one).encode(), cwd=ROOT, capture_output=True, check=True)
        second = subprocess.run([sys.executable, "-B", "-m", "adapters.tinvest.accounting"],
                                input=json.dumps(two).encode(), cwd=ROOT, capture_output=True, check=True)
        self.assertEqual(first.stdout, second.stdout)
        self.assertEqual(first.stdout, canonical(calculate(one)))
        self.assertEqual(normalize(one)["events"], normalize(two)["events"])


if __name__ == "__main__":
    unittest.main()
