# ACCEPT-11 shared SOURCE R3

07.12.2026. Product **`b97f3d47af0cefec6863415a7a19a8b5608231d6`**, branch `codex/accept06-11-delivery-broker`, worktree `D:/CodexWorktrees/accept04-gui-fix-luna`. Separate fixes over preserved R2 freeze `620ad3d9a4fc90bab0f8c3cdcaae27f4dec4b826`; no stage acceptance or full build. The separate 09 branch is unchanged.

SOURCE R2 report: `D:/codex-evidence/accept11-shared-astra-620ad3d/source-review.md`, SHA `21220907FFFB5EC5B9CAACE877E2ADF3E9E067541A84E41B8D6284E6D04AA0AC`. Its cross-project timer failure was reproduced with actual Git/Core/SQLite/outer timer. The cancelled-navigation finding was reproduced in a VM invoking the real handlers in start/cancel order; live Electron event order was not measured, and this report does not imply it was.

## Narrow changes

- **P1, commit `4565f7b`:** current physical member checks distinguish a known missing, inaccessible or replaced member directory from registry/storage failure. Automatic notification enumeration skips only that typed local-project denial. Explicit selection still returns fixed `NOTIFICATION_PROJECT_UNAVAILABLE`, with no filesystem path. Registered spelling normalization does not authorize an alias: the same current directory identity and final Git checks still gate data/effects. Physical checks precede any retained projection-fault classification, so an offline project with its own saved wait cannot disable another project's timer. Unknown registry, SQLite and generation errors remain failures.
- **P2, commit `b97f3d4`:** the main epoch advances on `did-navigate`, which concerns a committed main-document navigation, and requests re-advertisement then. A cancelled `will-navigate` attempt does not retire the live renderer. New-window epochs, actual reload boundaries, captured Core identity, exact subscription/ACK and private sender/mainFrame checks remain in place.

## Scoped evidence

`D:/codex-evidence/accept11-shared-r3-author/freeze-index.json` indexes retained logs and probe provenance.

- `host-coordinator-member.tap`: **36/36 PASS**. Includes all seven actual Core host cases, 23 reviewed coordinator controls and six project-member controls. The new outer-timer case has A's real scheduled program, B's own persisted owner wait, B unavailable and restored, exact explicit-denial checks, and an injected actual notification-store settings read failure that remains observable. The future synthetic program and all models stay unexecuted.
- `offline-retarget.tap`: original independent R2 probe with imports only retargeted, **1/1 PASS**, `scheduleStillDue:true`, `armedTimers:1`, `reports:[]`.
- `committed-navigation.tap`: **5/5 PASS**, evaluating actual main/preload handlers, including cancelled navigation and the committed-document/new-subscription boundary. `cancelled-navigation-retarget.tap`: original VM control with source imports retargeted and its removed start listener represented by an unhandled-event no-op, **1/1 PASS**, navigation count **1 → 2**. The assertions were retained and the original source is unchanged.
- Core production/test TypeScript and app main TypeScript, scoped lint/format and diff: **PASS**. Renderer behavior and the remaining R2 evidence were unchanged and reused.

The first added outer-timer test asserted a future delay before settling A's already queued center delivery; it correctly observed immediate notification work. Its setup now processes that existing delivery before checking the schedule. The failed trace is retained as `outer-timer.tap`, corrected trace as `outer-timer-corrected.tap`. An initial formatting invocation used the app cwd with a root-relative formatter path and failed before formatting; the corrected root invocation passed. Neither setup correction changed production assertions or authority behavior.

No full build, model, external HTTP, real Windows notification/reveal or credential lookup was performed. Root's newer Telegram/17/documentation history remains outside this branch until its normal reviewed merge; counts remain 67/180 and 5/19.
