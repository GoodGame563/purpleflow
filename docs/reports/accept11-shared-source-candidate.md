# ACCEPT-11 shared SOURCE candidate

07.12.2026. Product revision **`acf3e1475e129f81540ccb38e44dd21900e955d2`**, branch `codex/accept06-11-delivery-broker`, worktree `D:/CodexWorktrees/accept04-gui-fix-luna`. This supersedes the incomplete composition checkpoint. It is ready for independent SOURCE, not stage acceptance. No full build or GUI audit has run; registry counts are unchanged. Stage 06 has its own separate final delivery candidate. Stage 15 remains deferred, and the unfinished stage-09 branch `38fb579` is separate.

The base preserves canonical Root `046caf6`. Included SOURCE-qualified leaves are stage 11 `0761a9c`, main owner helper `743dcb4`, and coordinator `bbe03fb` (local cherry-picks `90a87b5`/`89114dd` and `abdb1e5`/`589aa1d`). Their independent reports remain at `D:/codex-evidence/accept11-source-astra-0761a9c`, `accept11-owner-ui-astra-743dcb4`, and `accept11-coordinator-astra-bbe03fb`. The shared composition itself still needs its own review.

## Resulting behavior

1. Actual Harness row creation supplies the queue-time witness. Saves persist the reviewed observation projection and trusted Codex lifecycle events, with process gaps and unavailable measurements remaining explicit. Public renderer exports use the actual modules, without a type shim.
2. The existing background SQLite journal migrates schema 7 to 8, preserves prior data and guards, and recovers interrupted notification delivery as unknown without replay. The new addressed reads reuse that same owner, generation, expiry and DTO; they cannot reserve a decision or create a delivery.
3. Successful Harness saves and startup recovery project exact stage waits into ParticipationStore. Projection failure does not erase the authoritative run/question. It blocks that project's external notification dispatch, is visible in its center, and can be retried by the existing internal tick.
4. The reviewed coordinator is wired to the existing timer, synchronous registered-project/membership/access authority and addressed request/delivery reads. Every owner retry checks its own lease. Known project denial does not hide other projects; infrastructure errors remain observable. Background due-read faults use the existing report callback instead of escaping from a wake and replacing an ordinary Core API result; startup does not overwrite that fault with a false healthy status.
5. Windows notification delivery uses only a private current main/utility connection, a fixed body and opaque request ID/version. Clicks resolve the current retained reference in Core. Center navigation binds the exact persisted run/cycle/execution/attempt; historical navigation does not revive or answer the request. GUI navigation rejects stale async results and retains the current workflow draft unless the owner explicitly agrees to replace it.
6. Telegram uses the existing 05 protected connection, operation `notify`/`generic.notify`, exact fixed input, automatic policy, execute-only `botToken` and `chatId` references and the existing journal/transport. The final spawn admission rechecks current request/config/rights after secret resolution. Positive acknowledgement is required for delivered; ambiguous results stay unknown, and generic owner retry cannot replay an internal notification row. Metadata readiness never resolves secrets or contacts Telegram. The separately authored example package is not part of this candidate and no connected/live Telegram account is claimed.
7. Notifications/settings/history filters are mounted in the real Harness screen. Failed current revalidation hides stale request data while preserving dirty settings, and an older failed read cannot clear a newer snapshot. Artifact navigation accepts only run/cycle/execution/index. Core checks registered project and exact snapshot roots; private main rechecks file identity before `showItemInFolder`, without launching the file or exposing a path-returning renderer endpoint.

## Verification and retained traces

Immutable copied logs and SHA-256 index: `D:/codex-evidence/accept11-shared-composition-acf3e14/log-index.json`. New fixtures, logs and outputs are on D:; no dependency installation was performed.

| Scope | Result |
| --- | --- |
| Actual Core production/test TypeScript and app main/test/renderer TypeScript | PASS, no shim/build |
| Existing Harness and instruction controls | 56/56 PASS (`accept11-shared-harness-scope.log`) |
| Real Core host controls: recovery, exact/current and historical navigation, restart, artifact scope, projection recovery, shutdown drain | Four confirmed controls: first log has 3 PASS and one test-expectation failure; corrected first control passed separately |
| Background timer and actual utility-host factory | 10/10 PASS |
| Protected notification bridge with injected transport | 2/2 PASS; separate negative acknowledgement control 1/1 PASS |
| Addressed SQLite reads | 1/1 PASS, including foreign/stale scope, expiry and no full-request scan/decision/reservation |
| Main helper, navigation and renderer controls | 12/12 PASS; later extended real-form revalidation control 1/1 PASS |
| Exact Git snapshot artifact roots | 1/1 PASS, including wrong run, unchanged lease bytes and ACL revocation |
| Earlier migration/timing checks | 7/7 PASS; affected journal log retains 91 existing passes plus integration traces, with the corrected four integration controls PASS in a separate log |
| Scoped ESLint, Prettier and diff checks | PASS |

The first Core host trace intentionally remains unchanged: its last assertion incremented an old reference from version 1 to 2 after history projection had already produced version 2, so the assertion incorrectly expected rejection of the current reference. The corrected test rejects the old reference and a genuinely future version; no production relaxation was made. Earlier unresolved-module setup failures and the missing external-profile fixture trace also remain preserved, rather than relabelled as successful runs.

The new Core controls use real Git, registration, persistence and restart with an injected Windows channel; the 05 bridge controls use an injected transport. These prove composition and fencing, not Windows shell/notification or Native channel execution. They perform no real model delegation, external HTTP request, message delivery or credential lookup. Actual Windows notification/reveal, GUI Terra, live Telegram qualification and a separate fresh final audit remain subsequent checks on a reviewed build. No new ACCEPT-11 row is marked accepted here.
