import json
import subprocess
import sys
import unittest
from pathlib import Path

from adapters.tinvest.accounting import calculate, replay


FIXTURES = Path(__file__).with_name("fixtures")
ROOT = FIXTURES.parents[2]


def load(name):
    return json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))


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

    def test_non_terminating_fx_ratio_is_refused_without_losing_report(self):
        snapshot = load("fx")
        next(rate for rate in snapshot["rates"] if rate["date"] == "2026-01-02")["nominal"] = "3"
        result = calculate(snapshot)
        self.assertIsNone(result["totalRub"])
        self.assertTrue(any("FX table unavailable" in issue for issue in result["issues"]))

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
        self.assertTrue(any("unsupported event unsupported-1" in issue for issue in result["issues"]))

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
        snapshot["coverage"] = [dict(row, **{"from":"2025-12-30T00:00:00Z"}) for row in snapshot["coverage"]]
        result = calculate(snapshot)
        self.assertEqual(result["totalRub"], "40")
        self.assertEqual(result["holdings"][0]["account"], "acct-b")
        self.assertEqual(result["holdings"][0]["basisRub"]["value"], "200")
        self.assertEqual(result["holdings"][0]["openRub"]["value"], "40")


class DeterministicCliTests(unittest.TestCase):
    def test_cli_replays_same_stdin_bytes_without_network(self):
        payload = (FIXTURES / "partial.json").read_bytes()
        command = [sys.executable, "-B", "-m", "adapters.tinvest.accounting"]
        first = subprocess.run(command, input=payload, cwd=ROOT, capture_output=True, check=True)
        second = subprocess.run(command, input=payload, cwd=ROOT, capture_output=True, check=True)
        self.assertEqual(first.stdout, second.stdout)
        report = json.loads(first.stdout)
        self.assertEqual(report["totalRub"], "158")


if __name__ == "__main__":
    unittest.main()
