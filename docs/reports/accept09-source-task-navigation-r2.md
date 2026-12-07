# Task navigation R2

This narrow delta closes the lifecycle P2 from the independent `0fd48c1` review (`D:/codex-evidence/accept09-task-navigation-source-0fd48c1/source-review.md`, SHA256 `7D30B44E2C65AE2BD8D94D2A5B1F804D5F80471D36F0A5572467749D4C82D3FA`). It changes only the common workspace component. Host/Native/adapter code is unchanged.

JobSearchScreen remains mounted so unsaved source/profile drafts survive. A task view is mounted only for the current opening in the active project, with a fresh UI opening key. Back or project deactivation unmounts the task view and cancels publication of its late asynchronous result. Reopening the same reference or reactivating its project starts a new resolution cycle; cached ready/unavailable results are not reused as current evidence.

Both original real React/React DOM probes pass with their assertions unchanged and only the source entry path retargeted. A removed retained link now produces workspace reads 2 → 3 without another getRun or a visible stale RunScreen. Recovery from a temporary missing RunFile produces getRun 1 → 2 and opens the restored task. A separate project A → B → A probe confirms fresh lookup and refusal after link removal. All retain the unsaved editor draft. Evidence: `D:/codex-evidence/accept09-task-navigation-r2/{wiring,recovery,project-reactivation}.log`.

App web TypeScript, scoped ESLint, Prettier and diff checks passed. These controls use actual React in memory with injected read ports and leaf component stubs. They are source/lifecycle evidence, not GUI visual acceptance or real engine coding completion. No task, model, Native operation or provider request was launched.
