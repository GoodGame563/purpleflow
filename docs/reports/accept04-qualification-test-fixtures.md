# ACCEPT-04 isolated qualification fixture corrections

The exact-bd3 stock check remains FAIL: `D:/codex-evidence/accept04-final-bd3a9ce/stock-receipt.json` and `stock.stdout` record 1023 tests, 840 pass, 7 fail, 176 skip. Types/lint/format passed there. No historical receipt is relabelled. The independently reviewed diagnostic-only correction 596df2 was cherry-picked as c55799a.

## Agent instruction cases

The three named tests (five node:test results including subcases) were reproduced with CWD `core` and the unmodified synthetic environment loaded directly from `stock-start.json.env`. The runner reads that object without printing environment values: `D:/CodexTemp/accept04-isolated-scoped.mjs`.

`D:/CodexTemp/accept04-isolated-diagnose.log` establishes the actual pre-check failure: assignment's real Git worktree add returned `fatal: '$GIT_DIR' too big`. The qualification TEMP directory plus the verbose fixture prefix and the production three-UUID lease path exceeded Windows Git's path limit. Neither provider CLI/config nor CWD-relative prompts caused these failures; no checker or executor callback had started.

The fixture now uses the short `hig-` prefix under the same supplied TEMP. No environment override, product worktree layout, admission rule, snapshot or ACL changed. Assertions now include the affected row's message for useful future diagnostics. This is a fixture path correction, not new product long-path support.

Exact isolated environment/CWD rerun: 5/5 PASS, `D:/CodexTemp/accept04-isolated-agent-r1.log`. Disclosure-before-checker, scoped owner input, unrelated-document and revoked-grant semantics retain their original assertions; all agent callbacks remain synthetic. Core test TypeScript and scoped ESLint/Prettier/diff-check PASS. Native/other passing Core cases, GUI, real Codex, builds and fullstock were not rerun.

## Cross-process CLI receipt case

`D:/CodexTemp/accept04-isolated-cli-diagnose.log` reproduces the remaining failure in the exact isolated environment/CWD. Its join row says `instruction-preflight-failed: Registered project is missing or ambiguous`. The fixture had created the run through a bare HarnessService without the production project/instruction port, then submitted evidence through the CLI's Orchestrator. That mismatched admission path also had no frozen instruction snapshot.

This test now saves and starts both graphs through the production JSON CLI before submitting the existing concurrent receipts. It explicitly requires the captured attempt instructionSnapshot. Stale execution rejection, two independent receipts, duplicate rejection and exactly one marker for each graph retain their assertions. The production instruction gate, project lookup, snapshot requirements and ACL are unchanged.

Exact isolated environment/CWD rerun: 1/1 PASS, `D:/CodexTemp/accept04-isolated-cli-r1.log`. Core test TypeScript and scoped ESLint/Prettier/diff-check PASS. TypeScript's assert narrowing made a defensive branch after assert.equal(ok,true) unreachable; that redundant branch was removed, without changing test behavior. Product files and generated artifacts were not edited. These targeted results do not replace Root's final fullstock receipt.
