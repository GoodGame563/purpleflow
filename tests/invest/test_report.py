import itertools
import json
import subprocess
import sys
import unittest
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


class HandCheckedExamples(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.expected = load("expected")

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
        self.assertTrue(any("continuous event history or initial lot census" in issue for issue in report["issues"]))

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
        self.assertTrue(any("refunds exceed" in issue for issue in report["issues"]))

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
                self.assertTrue(any("invalid or future boundary evidence" in issue for issue in report["issues"]))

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
