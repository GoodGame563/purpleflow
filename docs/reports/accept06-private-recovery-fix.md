# ACCEPT-06: private recovery and public event projection

This broker delta is limited to journal projection and status recovery. The independent 06 author owns the additive public event DTO, history UI and frozen controls (`0724a13`); those files are not changed here. The following control-apply WRITE proof is separate work.

- `projectRow` exposes only event id, the allowlisted sent/accepted/started kind, original timestamp and optional external ID. Canonical event payloads, URLs, input/config and attempt authority remain private. Unknown legacy kinds are not projected.
- A possibly issued write in pending/unknown becomes unknown when its saved status is unsupported, the current status is unsupported, or current connection/status access fails. Both explicit reconcile and restart recovery use the same rule. Known terminal outcomes and an existing absent state are preserved; an unverified local stop retains its stronger diagnostic.
- A newly validated pending or rejected response clears stale failure codes. Existing generation, sequence, unverified-stop and success-finalization guards are unchanged.
- One existing assertion now expects `LOCAL_STOP_UNVERIFIED` to survive an unavailable status, preserving the original unknown-stop evidence rather than overwriting it.

Checks: six frozen 06 recovery tests were copied to `D:/codex-evidence/accept06-broker-private/adapter-recovery.mts` with imports pointing at this checkout. Together with service, ledger and real child-process crash controls, 43/43 passed from the required `core` working directory. Log: `D:/codex-evidence/accept06-broker-private/green.log`. The initial combined run from repository root failed three child-worker setup paths and the old weaker diagnostic assertion; it remains in `initial-suite-failures.log`. It was not reported as passing. Core test TypeScript, selected lint, formatting and diff checks passed. No model or live provider was used.

The 06 combined candidate still requires its own independent SOURCE, GUI and final audit. Public events are observations, not delivery ACK or authorization.
