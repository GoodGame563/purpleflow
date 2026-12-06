# ACCEPT-09 readonly job receipt integration seam

This bounded change extends the existing SitePageWriter/pages path for historical verification. It is not the first-publication authorization hook, a new page journal, or product/GUI acceptance.

`readJobPageReceipt` verifies the exact claim/snapshot, execution, pass, page, previous cursor and normalized batch digest against paired job and graph receipts. It reuses existing job replay validation and the generic graph/lower receipt checks. A missing or conflicting receipt cannot fall through to a new page write. The existing current-claim check remains required for first commit. A separate readonly `readReceiptClaim` capability can validate a coherent finished claim without adopting it, issuing it or depending on today's active run or stream head.

The focused historical fixture checks a partial page before and after termination, a newer pass/cursor, host restart, forged coordinates/generation, changed coverage, conflicting graph digest and a deliberately missing paired job receipt. SQL total_changes and current_imports remain unchanged around every readonly success/failure. An archived claim still cannot issue or publish another page. The corruption fixture disables foreign keys only for its deliberate external-damage injection; production enforcement is unchanged.

Checks: 23/23 PASS with the existing source collector suite in `D:/CodexTemp/accept09-readonly-job-receipt-final.log`, SHA-256 `8FCE0FEABA06D3E72540EAC31A2FD7D96FA63A80FF208EA9E388209667416BB6`. After expanding the negative controls, the historical fixture plus existing background page/binding suites pass 26/26 in `D:/CodexTemp/accept09-readonly-job-receipt-regression.log`, SHA-256 `2375DB51197A86E0F9A202BF05220530AD63A08CE4BC1FAF1468AD934D23E6AC`. Core test types, scoped lint/format and diff checks pass. Earlier development probes exposed an active-claim-only verifier and a foreign-key-protected corruption injection; those failed logs remain in `accept09-readonly-job-receipt*` rather than being relabeled.

No SQL schema, cursor identity or process owner was added. No provider, send, model, full product build or GUI action was run. Native completed-page wiring, exact saved source response recovery, GUI route and independent review remain required.

## Independent source R1 corrections

Review of `8bb1c32` found two P2 issues: terminal claim fields could disagree with the schedule's active run, and JavaScript callers could supply an undeclared internal boolean to the generic receipt method. The report remains `D:/codex-evidence/accept09-receipts-source-8bb1c32/source-review.md`, SHA-256 `D8C91407B49745021294BF5350CFEE60AC999FFA22CA122788AAA96AB21B1584`.

Terminal history now requires a matching passed/paused state and outcome and cannot still be its own schedule's active run. A terminal-looking state with null outcome is rejected. A valid older terminal claim remains readable when a newer run is active. Generic receipt and commit methods now have fixed public wrappers; internal job-verified/replay modes exist only in private closures, so additional JavaScript arguments cannot change their contracts. Existing validation bodies were moved rather than duplicated.

Expanded targeted negatives plus existing background page/binding suites pass 26/26 in `D:/CodexTemp/accept09-readonly-job-receipt-source-r1.log`, SHA-256 `AE6B493F9626858EF14E3FFE98154A5E8D4E293BC8CF8F70925839C3BB58EA2F`. The actual corrupted terminal states both reject without SQL writes. Extra JavaScript booleans cannot bypass paired job checks or turn the public commit method into an archived replay endpoint. Newer-head/restart controls remain passing. This bounded correction awaits independent R2; it does not qualify first job-page production wiring.
