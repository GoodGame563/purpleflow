import json
import unittest
from copy import deepcopy
from decimal import Decimal
from pathlib import Path

from adapters.tinvest.history import canonical, dec, normalize


FIXTURES = Path(__file__).with_name("fixtures")


def load_partial():
    return json.loads((FIXTURES / "partial.json").read_text(encoding="utf-8"))


class DecimalTests(unittest.TestCase):
    def test_exact_decimal_strings_only(self):
        self.assertEqual(dec("0.000000001"), Decimal("1E-9"))
        for wrong in [1.1, "NaN", "Infinity", "1e3", "12,34", "01", "-0", ".1", "1.", "1.0000000000000000001", "9" * 39]:
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                dec(wrong)

    def test_canonical_rejects_binary_float(self):
        with self.assertRaises(ValueError):
            canonical({"amount": 0.1})
        self.assertEqual(canonical({"b": 2, "a": "x"}), b'{"a":"x","b":2}')


class NormalizeTests(unittest.TestCase):
    def test_page_order_and_repeated_page_are_idempotent(self):
        source = load_partial()
        normalized = normalize(source)
        replayed = dict(source, events=list(reversed(source["events"])) + source["events"])
        self.assertEqual(canonical(normalized), canonical(normalize(replayed)))
        self.assertEqual(len(normalize(replayed)["events"]), len(source["events"]))
        duplicated_boundary = deepcopy(source)
        duplicated_boundary["a"]["cash"].append(deepcopy(duplicated_boundary["a"]["cash"][0]))
        self.assertEqual(len(normalize(duplicated_boundary)["a"]["cash"]), 1)

    def test_correction_chain_selects_only_proven_leaf(self):
        source = load_partial()
        original = deepcopy(source["events"][6])
        revised = deepcopy(original)
        revised["ref"] = dict(revised["ref"], digest="f2-corrected", supersedes="f2")
        revised["cash"] = "-6"
        source["events"][6] = revised
        normalized = normalize(source)
        fees = [e for e in normalized["events"] if e["kind"] == "fee"]
        self.assertEqual(len(fees), 1)
        self.assertEqual(fees[0]["cash"], "-6")
        self.assertFalse(any("correction" in issue for issue in normalized["issues"]))

    def test_conflicting_correction_branches_are_retained_as_issue(self):
        source = load_partial()
        original = deepcopy(source["events"][6])
        first = deepcopy(original)
        first["ref"] = dict(first["ref"], digest="f2a", supersedes="f2")
        first["cash"] = "-5"
        second = deepcopy(original)
        second["ref"] = dict(second["ref"], digest="f2b", supersedes="f2")
        second["cash"] = "-6"
        source["events"].extend([first, second])
        normalized = normalize(source)
        self.assertTrue(any("unresolved correction chain" in issue for issue in normalized["issues"]))
        self.assertEqual(sum(event["kind"] == "fee" for event in normalized["events"]), 3)

    def test_invalid_fill_cash_and_unselected_account_are_rejected(self):
        source = load_partial()
        source["events"][1]["cash"] = "-399"
        with self.assertRaisesRegex(ValueError, "fill cash"):
            normalize(source)
        source = load_partial()
        source["events"][0]["account"] = "other"
        with self.assertRaisesRegex(ValueError, "unselected account"):
            normalize(source)

    def test_external_cash_flow_signs_are_validated(self):
        source = load_partial()
        source["events"][0]["cash"] = "-1000"
        with self.assertRaisesRegex(ValueError, "fund cash"):
            normalize(source)
        source = load_partial()
        source["events"][-1]["cash"] = "201"
        with self.assertRaisesRegex(ValueError, "withdraw cash"):
            normalize(source)

    def test_unmatched_transfers_and_ambiguous_orders_are_issues(self):
        source = load_partial()
        event = deepcopy(source["events"][0])
        event["ref"] = dict(event["ref"], id="one-sided", digest="transfer")
        event["kind"] = "transfer"
        event["link"] = "one-sided"
        source["events"].append(event)
        normalized = normalize(source)
        self.assertTrue(any("unmatched transfer pair" in issue for issue in normalized["issues"]))
        source = load_partial()
        source["events"][1]["sequence"] = source["events"][0]["sequence"]
        source["events"][1]["ref"]["effective"] = source["events"][0]["ref"]["effective"]
        normalized = normalize(source)
        self.assertTrue(any("ambiguous event ordering" in issue for issue in normalized["issues"]))

    def test_non_monotonic_boundaries_are_rejected(self):
        source = load_partial()
        source["a"]["at"], source["b"]["at"] = source["b"]["at"], source["a"]["at"]
        with self.assertRaisesRegex(ValueError, "must not follow"):
            normalize(source)

    def test_boundary_rows_require_their_valuation_fields(self):
        source = load_partial()
        del source["b"]["marks"][0]["currency"]
        with self.assertRaisesRegex(ValueError, "missing required fields"):
            normalize(source)

    def test_unknown_event_category_is_never_silently_discarded(self):
        source = load_partial()
        source["events"].append({**source["events"][0], "ref": {**source["events"][0]["ref"], "id":"unknown", "digest":"u"}, "sequence":"10", "kind":"mystery"})
        with self.assertRaisesRegex(ValueError, "unknown event kind"):
            normalize(source)


if __name__ == "__main__":
    unittest.main()
