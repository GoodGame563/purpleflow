# ACCEPT-06 private recovery R2

Base: `01feceeb6be432dcb6404ab719e370313f2497d7`. This delta addresses private findings 1, 2, 3, 5 and 6 from the independent ba43 review. The separate renderer guidance fix belongs to the ACCEPT-06 author (`86451f9`). This report does not claim GUI acceptance or a final audit.

- Exhausted status recovery checks current connection/status metadata without resolving secrets, reserving another retry or calling the adapter. Healthy pending operations remain pending. Revoked or unsupported unresolved writes become unknown. Ordinary queued retries retain their existing reserve-before-resolve order.
- A later transport failure preserves a historical unverified local stop. A validated unknown status replaces an obsolete access diagnostic with `OUTCOME_UNKNOWN`.
- Stored event and public identity scalar types are validated before projection; malformed external IDs quarantine the journal instead of crossing the public DTO boundary.
- Owner Stop checks the displayed sequence both in the facade and at the service mutation. Trusted internal stop-by-key remains available. Concurrent Stop requests cannot cancel twice under the same displayed sequence.

Validation: 54/54 scoped controls passed, including the six unchanged original reviewer controls, the frozen six recovery controls, service/ledger/crash regressions, and three added persistent regression tests. Original scripts in `D:/codex-evidence/accept06-combined-source-ba43c6d` were copied with import paths changed only; the renderer control targets the separate author's `86451f9` implementation. Evidence: `D:/codex-evidence/accept06-broker-r2/green.log`. Core test TypeScript, scoped ESLint, Prettier and diff checks passed.

The first broader run is retained as `regressions.log`: one new test initially used the fixture's old verified executor instead of its pending executor, and an unconditional metadata resolve changed an existing ordinary retry test. The final implementation narrows that metadata check to exhausted recovery; the existing retry assertions remain unchanged.

No live providers, accounts, model calls, control recipient writes, new journal or runtime were used. The Native WRITE-ref freeze at the base is a separate pending review boundary.
