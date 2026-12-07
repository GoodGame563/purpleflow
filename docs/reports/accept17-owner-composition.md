# Site owner composition candidate

**Current review:** the initial `6771fcf` received REQUEST_CHANGES (one P1 and three P2). [The separate R2 candidate](accept17-owner-composition-r2.md) records the fixes and current checks. The original implementation and evidence below remain historical, not a SOURCE PASS claim.

The owner can save a site brief, explicitly prepare its one retained coding task, refresh checked code and open that exact task. This candidate connects the existing engine to the existing owner form; it grants no site operation rights. Combined SOURCE is pending for product `9823531c647359abca692939c0f8985f2874454f` on `codex/accept17-owner-composition`.

## Implementation

Core exposes the existing list/Save methods and two owner-only methods, `prepareSiteAutomation(projectId,id,revision)` and `lookupSiteAutomationTask(projectId,ref)`. It creates the existing brief database before the claim owner, closes both after request drain and rejects new actions during shutdown. Every owner action captures current project membership/access and Git association; Save also receives the private synchronous lease inside its existing SQLite transaction. The renderer never supplies that callback, assigned run ID, authority hash, execution root or test command. Strict assigned identity v1 continues through the job guard; v2 site uses `SiteAutomationTasks.assertCurrent` and the same engine.

Production Save enables the passed same-handle assignment hold. The claim schema and retained terminal payload are checked using their existing validators before an edit. Missing or malformed history refuses the edit. The latest brief list projects exact-revision retained references and cheap profile status. Only explicit selected-task lookup performs the full check/Git inspection. A checked candidate contains only `gitSha`, `evidenceHash`, `directory` and `bundleHash`; `bundleHash` is a code bundle hash, not an installed runtime digest. `SiteBrief.package` stays null until a separate 05 import.

The owner destination selects a registered project explicitly. Opened project forms stay mounted to preserve drafts. Each explicit task Open, Back/reopen and project reactivation mounts a fresh read-only resolver: owner lookup, exact profile v2 site identity, then a second current lookup. Late replies cannot mount another selected task. The form keeps editable input separate from task/candidate status, retains lost replies and requires an explicit owner choice after uncertain new-brief creation.

## Qualified dependencies

- Shared assignment/capture: `a3850c2988b2565b7e7b95633d41af3941c7073b`, SOURCE report `D:/codex-evidence/accept17-shared-review-a3850c2/source-review.md`, SHA256 `16EA8FFB3AEBD6180F584097D5CA8A0874D71F7101986538C10367706028EA5C`.
- Actual create-only host: `d405b78295316e9533eae69763dcfe8c013ced47`, report `D:/codex-evidence/accept17-host-review-d405b78/source-review.md`, SHA256 `CAECCED581CF863210591C2DD4DC3E08DFD2B564FD4FA19A873AE56058F6B2D3`.
- Store hold R2: `26904ba091c7ee3290b4b8581faeaeec195fcf46`, report `D:/codex-evidence/accept17-wizard-review-26904ba/source-review.md`, SHA256 `A337F6B5C762EFE73116D7916DE429E12E0B086AAC0EECF7320F06FA39218BCB`. All four private product/test files match that freeze exactly.
- Form R2: `43b74cadbc481e1c8e790344ce906064c926ceb7`, report `D:/codex-evidence/accept17-form-review-43b74ca/source-review.md`, SHA256 `45333B23ECF1E98E4D730ECC6F3C83F556821133D139A937C4CFD03AE83B865A`. Both renderer files match that freeze exactly.

The separate SOURCE-passed common09 endpoint `70971b5ed46372949e31f3092e93b443e0c06bc7` is preserved, including turn R2 `083ab11321f5c0d444f542f18eaac758cf0eb966`. Root canonical and the immutable H11 build at `0acf0fc` were not changed.

## Actual composition controls

Evidence directory: `D:/codex-evidence/accept09-common-a41-36-author/`.

- `site-owner-integration-checked.tap`: **3/3** actual Core controls. One assigned engine/profile ID survives reopen/missing profile; metadata-only finish cannot become ready. A project change during delayed Save refuses the real SQLite commit. A local package runs through real `runChecks`, the existing archived-path finish replay, Git commit and public owner lookup, returning only the closed checked candidate. The same active claim still blocks editing. SHA256 `5D6467A93E1A152978E01F5FBDF36F01A62EFDED6833870AED49FE346CE8BA20`.
- `site-owner-renderer-final.tap`: **18/18** controls: the actual form VM/SQLite suite, reference resolver and actual ReactDOM workspace lifecycle. Covers lost new-create ACK, current installed metadata replacement/removal, dirty drafts, Back/reopen, retained-link removal/restoration, missing profile, project A→B→A and late prior success after a new denial. SHA256 `9F16C05F3770FBB43BDF843E8922CF4CE9040348B42661D38207F491CF6A138D`.
- All five integrated type projects passed: Core production/test and app main/web/test. Scoped ESLint, Prettier and `git diff --check` passed. No shim exports were used.

The Core positive is an injected local package/stage replay, not an LLM coding completion: the occupied-run fixture keeps the real engine queued, the test creates its own worktree/files, runs actual checks and replays the already-archived finish branch. The adapter child only processes local fixture input. There were zero model calls, Native owner calls, live accounts, browser sessions or remote network calls. No installation or full build was run.

## Remaining boundaries

Production terminal inspection/release is not connected. Even checked ready code retains its assignment hold until the separate current RunFile/driver/test/commit terminal verifier is implemented; metadata status alone never releases it. Adapter import/registration, routine collection, manual session bridge, drift/repair activation, real coding completion, Windows GUI and live hh.ru remain separate work. The private incident-v3 slice is not included in this create/v2 candidate. No ACCEPT row or whole-stage readiness changes here; registry remains 67/180 and 5/19.
