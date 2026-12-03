import io
from contextlib import nullcontext
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from adapters.tinvest import accounting
from adapters.tinvest.history import canonical

FIXTURES = Path(__file__).with_name("fixtures")


class ReportBoundaryTests(unittest.TestCase):
    def run_worker(self, payload, limit=128, fake_report=None):
        stdin, stdout, stderr = io.BytesIO(payload), io.BytesIO(), io.StringIO()
        with patch.object(accounting, "calculate", return_value=fake_report) if fake_report is not None else nullcontext():
            code = accounting._run_report(stdin, stdout, stderr, limit=limit)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_inclusive_input_limit_and_short_reads(self):
        payload = b'{"ok":true}'
        limit = len(payload)

        class ShortReader(io.BytesIO):
            def read(self, n=-1):
                return super().read(min(n, 2))

        stdout, stderr = io.BytesIO(), io.StringIO()
        with patch.object(accounting, "calculate", return_value={"ok": True}) as calc:
            code = accounting._run_report(ShortReader(payload), stdout, stderr, limit=limit)
            self.assertEqual((code, stdout.getvalue(), stderr.getvalue()), (0, b'{"ok":true}', ""))
            calc.assert_called_once()
            calc.reset_mock()
            code, out, err = self.run_worker(payload + b" ", limit, {"ok": True})
        self.assertEqual((code, out), (2, b""))
        self.assertEqual(err, "investment report input too large\n")
        calc.assert_not_called()

    def test_output_limit_is_preflighted_in_utf8_bytes(self):
        report = {"x": "é"}
        encoded = canonical(report)
        self.assertEqual(len(encoded), len(canonical(report)))
        self.assertEqual(self.run_worker(b"{}", len(encoded), report), (0, encoded, ""))
        code, out, err = self.run_worker(b"{}", len(encoded)-1, report)
        self.assertEqual((code, out, err), (2, b"", "investment report output too large\n"))

    def test_bad_inputs_are_private_and_return_empty_stdout(self):
        for payload in (b"\xff", b'{"bad":"CANARY"}', b'{"n":0.5}', b'[]'):
            with self.subTest(payload=payload):
                code, out, err = self.run_worker(payload)
                self.assertEqual(code, 2)
                self.assertEqual(out, b"")
                self.assertEqual(err, "investment report unavailable\n")
                self.assertNotIn("CANARY", err)

    def test_actual_cli_overflow_and_private_diagnostic(self):
        command = [sys.executable, "-B", "-m", "adapters.tinvest.accounting"]
        result = subprocess.run(command, input=b"{}" + b" " * (accounting._REPORT_IO_LIMIT - 1) + b"x",
                                cwd=FIXTURES.parents[2], capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr.replace(b"\r\n", b"\n"), b"investment report input too large\n")
        result = subprocess.run(command, input=b'{"secret":"CANARY"}', cwd=FIXTURES.parents[2], capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr.replace(b"\r\n", b"\n"), b"investment report unavailable\n")

    def test_real_partial_and_gap_cli_reports_are_canonical(self):
        for fixture in ("partial", "gap"):
            snapshot = json.loads((FIXTURES / f"{fixture}.json").read_text(encoding="utf-8"))
            payload = canonical(snapshot)
            stdin, stdout, stderr = io.BytesIO(payload), io.BytesIO(), io.StringIO()
            self.assertEqual(accounting._run_report(stdin, stdout, stderr, limit=1024*1024), 0)
            self.assertEqual(stdout.getvalue(), canonical(accounting.calculate(snapshot)))
            self.assertEqual(stderr.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
