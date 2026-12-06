# Native WRITE ref and control association R2

This narrow delta addresses the two P2 findings in `D:/codex-evidence/accept09-native-ref-control-association-source-61b6dee/source-review.md` (SHA256 `CEF85C891FAEC463023388225562EA25FAF2B6FC78A8081CDF7D19F466D6CD32`). It changes neither the frozen host package `5218600` nor GUI/navigation, and does not qualify the pinned control recipient.

Journal write paths now reject nativeWriteRef both on create and on any newly appended attempt, including an already issued/completed snapshot. A writer must first persist the active unissued reservation, then attach the observed ref through the existing checked transition. Startup parsing still accepts correctly attached history; the regression test completes that sequence and reopens it successfully.

The synchronous job entry check still refuses every result other than undefined. An accidentally async callback's rejected Promise is safely consumed without awaiting it; the caller immediately receives the same normalized unavailable error. Tests cover refusal before journal creation and before Ask consent/native issue, with zero effects and no unhandled rejection.

Six focused controls passed, including the two new negative/positive controls and four unchanged association/WRITE service/ledger scenarios. Core test TypeScript, scoped ESLint, Prettier and diff checks passed. Evidence: `D:/CodexTemp/accept09-native-association-r2.log`. No Native operation, external provider, model or pinned recipient write was performed for this delta; the earlier Native arithmetic/read evidence remains scoped to its original revision.
