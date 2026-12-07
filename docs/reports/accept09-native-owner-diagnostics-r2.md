# Native diagnostic SOURCE R2

07.12.2026. Product `dc34ede9f217b3ff89a99cc3e4e423bedb8cdf85`, separate branch `codex/accept09-native-owner-diagnostics`. Narrow correction over preserved freeze `4d91fc30097c4453b9e356e3c34003b0980bd0c8`; only journal mutation guards and two test files changed. No owner/process/transport/runtime behavior changed in R2.

R1 SOURCE: `D:/codex-evidence/accept09-native-diag-astra-4d91fc3/source-review.md`, SHA `341F1E0670C859948BCC9D070FEB7100EEA7C351C5C2D739E71D428136A51A56`.

Diagnostic attachment is rejected during journal create and newly appended attempts. A first attachment is allowed only when the previous durable attempt is still the exact active attempt, with identical ID/method/start time, no prior ending/code/result, and the next record clears active state and records an ending/error code without a result. Already persisted metadata, attempt identity and failure boundary cannot be edited or removed. Parsing valid historical metadata still works; absence on legacy history is preserved.

The transport unit fixture now uses `os.tmpdir()` and checks that resolved parent before recursive cleanup. Its runtime honors the test runner's temporary directory.

Evidence at `D:/codex-evidence/accept09-native-owner-diagnostics-r2-author`:

- `ledger.tap`: **10/10 PASS**, including the new mutation matrix and historical reopen.
- `final-settlement.tap`: **2/2 PASS** on final code, covering the full create/append/backfill/mutated-ID/method/time/result matrix and actual service failure settlement/private projection.
- `portable-vm.tap`: **8/8 PASS** with `TEMP`/`TMP` set to `D:/CodexTemp/native-diagnostic-portable-test`; fixture cleanup left that parent empty.
- Original `journal-controls.mjs`, imports only retargeted: retroactive, creation and append return `JOURNAL_CORRUPT`, retained metadata remains absent on that original legacy row. Its later rename branch consequently does not run; the new positive-settlement matrix separately rejects rename and all other bound-field mutations. Original SOURCE callback/echo positives are unchanged and reused.
- Core production/test typing through test configuration, scoped lint/format and diff checks passed. Initial mutation RED was the expected missing create rejection; assertions were preserved.

No ProcessOwner, real adapter/recipient, status/reconcile/execute, model, HTTP, credential lookup or full build was run. Original unknown key/hold and receiver are unchanged. Metadata remains an observation rather than proof of send, absence or Stop. The prior candidate and traces are preserved; independent R2 SOURCE is required before any approved diagnostic operator.
