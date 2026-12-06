# ACCEPT-04 diagnostic assertion compatibility

06.12.2026. Test-only follow-up on `bd3a9ceb729bd30b46e230c3ec9f3424f2c4b68a`.

The fullstock run reported a failure in `core/src/background-abandon.test.ts` at the wrong-pass assertion. Source review confirms this is diagnostic wording/order only: `pages.ts` now rejects a mismatched stream head first with `Abandoned pass changed or a newer pass owns the stream`; a wrong execution with the correct head proceeds to the exact claim/unfinished-pass binding rejection `Abandonment does not match current claim and unfinished pass`. No action or stored state changed in the failing assertion path.

The two assertions now expect those exact respective categories. They still require the rejection, and the same test retains cursor/record/byte-state comparisons plus stale claim, stale pass, and newer-pass negative assertions. No product code changed.

A repository-wide source search found no production consumer branching on either abandonment error string or on the old generic `does not match` text; these errors are not used as a machine contract elsewhere.

Focused verification: `node --test src/background-abandon.test.ts` via the repository's Node 22 and tsx passed 4/4 tests; scoped ESLint, Prettier, and `git diff --check` passed. No full suite, build, install, GUI, native helper, or model was run. Original failing run: `D:/codex-evidence/accept04-final-bd3a9ce/stock.stdout`, around line 966 of the captured output.
