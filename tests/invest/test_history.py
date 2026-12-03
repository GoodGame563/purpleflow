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

    def test_exact_fill_product_uses_context160_and_normalization_trims_zeros(self):
        source = load_partial()
        source["events"][1].update(quantity="1", price="12345678901234567890123456789",
                                   cash="-12345678901234567890123456789")
        source["events"][0]["cash"] = "1000.00"
        normalized = normalize(source)
        self.assertEqual(normalized["events"][1]["cash"], "-12345678901234567890123456789")
        self.assertEqual(normalized["events"][0]["cash"], "1000")
        source["events"][1]["cash"] = "-12345678901234567890123456790"
        with self.assertRaisesRegex(ValueError, "fill cash"):
            normalize(source)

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
        revised["ref"] = dict(revised["ref"], digest="f2-corrected")
        revised["supersedes"] = "f2"
        revised["cash"] = "-6"
        source["events"].append(revised)
        normalized = normalize(source)
        fees = [e for e in normalized["events"] if e["kind"] == "fee"]
        self.assertEqual(len(fees), 1)
        self.assertEqual(fees[0]["cash"], "-6")
        self.assertFalse(any("correction" in issue for issue in normalized["issues"]))
        self.assertEqual(canonical(normalized), canonical(normalize(normalized)))

    def test_orphaned_supersedes_does_not_publish_as_original(self):
        source = load_partial()
        source["events"][6]["supersedes"] = "missing-digest"
        normalized = normalize(source)
        self.assertTrue(any("unresolved correction predecessor" in issue for issue in normalized["issues"]))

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

    def test_conflicting_same_digest_pages_are_stable_across_order(self):
        source = load_partial()
        other = deepcopy(source["events"][6])
        other["cash"] = "-6"
        source["events"].append(other)
        first = normalize(source)
        source["events"].reverse()
        second = normalize(source)
        self.assertEqual(canonical(first), canonical(second))
        self.assertEqual(len([e for e in first["events"] if e["kind"] == "fee"]), 2)
        self.assertTrue(any("conflicting duplicate event" in issue for issue in first["issues"]))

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
        self.assertTrue(any("funding must be strictly positive" in issue for issue in normalize(source)["issues"]))
        source = load_partial()
        source["events"][-1]["cash"] = "201"
        self.assertTrue(any("withdrawal must be strictly negative" in issue for issue in normalize(source)["issues"]))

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
