# Site owner composition R2

**Independent R2 SOURCE PASS** for freeze `9287210f334fbac677632a37f9785fdbee7673a0`, product `128f7ec423c539efaac40076e071d8187bb0c81e`, on `codex/accept17-owner-composition-r2`. All four initial findings are closed. Report `D:/codex-evidence/accept17-owner-review-9287210/source-review.md`, SHA256 `4009417E261EC2EEA0E6933BDA6B67C3FE27FF7807374E41AFF3C31E4E19705C`. The reviewer reused five byte-identical original probe files (six assertions) and nine scoped controls. The initial rejected freeze `6771fcf33d53d63bccdb855d7564db7054a987b5` is preserved on `codex/accept17-owner-composition`.

R1 report: `D:/codex-evidence/accept17-owner-review-6771fcf/source-review.md`, SHA256 `DC07EBF11E58D876E0D1A5F54B4FFA2EC03A925FC9EB132079601107AA326F0E`.

## Four fixes

1. **Captured preparation authority.** Core passes the original owner lease as a private callback to `SiteAutomationTasks.prepare`, which passes it into `SiteTaskClaims.reserve`. Strict synchronous undefined/throw checks run before preparation, before SQLite admission, before INSERT/COMMIT and publication, and before start/final response. A rejected asynchronous guard is consumed and refuses admission. A changed generation before reserve creates no claim or profile; a loss after COMMIT retains the same claim without a new dispatch. The public owner API still has three JSON arguments. Commit `2b1a0a56`.
2. **Exact IPC refusal codes.** The form recognizes only bare INVALID/CONFLICT, their existing fixed code property and the two exact known Electron `core:call` error envelopes. Near matches, suffixes, other channels and unknown postcommit failures retain uncertain handling. Author commit `fc67d4f3`, integrated as `61b31b75`.
3. **Project activation fence.** The parent passes its actual active state into the retained wizard. The form changes its read/selection generation during render on both activation transitions. Awaited replies and retained action closures must still match that generation. Dirty input, retained refs and uncertain new-create holds survive; explicit list Refresh can recover the committed state. Hidden/reactivated forms cannot publish an older candidate or start from an old closure. The old action releases its own busy lock on settlement. Author commits `6cf05755`/`bb865454`, integrated as `9d29347f`/`aa52ba3d`, parent wiring `128f7ec4`.
4. **Unknown profile navigation.** After a final linked/unknown result, Open requires another positive profile read matching the exact site identity/ref. An existing run with unknown outcome remains openable. A missing profile cannot use its older cached read to mount RunScreen. Commit `64d7b0a7`.

The two form files match author freeze `bb865454fc57c71f16f2cb6bfaae8e18b9a229a1` exactly. Its author report is `D:/codex-evidence/accept17-owner-form-source3/response.md`, SHA256 `6DDD7E8098282C836B24FC73C6C3903D563ED7EED3C3CD42F3F8A997FCB3AF63`. They were reviewed together with the actual parent in this combined R2 PASS.

## Validation

- **26/26 Core/host/claim controls**, including the real Core positive check→Git candidate path, current Save guard, lost assignment/profile recovery and both transactional/postcommit reservation cases. Log `D:/codex-evidence/accept09-common-a41-36-author/site-prepare-composition-r2.tap`, SHA256 `177D5EBD590F9FD6642716D42FCF1C9658F3786D86DFAE4848FC1D36134CA317`.
- **25/25 renderer controls**, including current form, retained navigation and actual ReactDOM workspace lifecycle. Log `D:/codex-evidence/accept17-owner-author-r2/renderer-r2.tap`, SHA256 `8446256E42B3AAC41A8715EDBF1BE1E621655AED9FFAAF707ADDD7E1D920228E`.
- The three original Core controls pass, including the actual second-process ACL update and missing-profile navigation. Only source/loader addresses were retargeted; assertions and bodies are unchanged. Log `D:/codex-evidence/accept17-owner-author-r2/original-core-controls.tap`, SHA256 `32903DD1E495CB10D0B7D39B84B8BABCF3FC69D523DFD4C7A42FD8F5DC84877B`; equality proof in `retarget-provenance.json` beside it.
- The original IPC controls and actual Workspace+Wizard A→B→A control pass **3/3**. The workspace probe itself is byte identical; the IPC probe changes only its two source addresses. Log `D:/codex-evidence/accept17-owner-author-r2/original-form-controls.tap`, SHA256 `1707CC79FB22D1C2508AE9D1731905F254CA25E330AA0B6E14C5F33AFC1B6E0E`; details in `form-provenance.json` beside it.
- All five integrated type projects passed: Core production/test and app main/web/test. Scoped lint, formatting and diff checks passed. No shim exports, installation or full build.

The original regressions were observed RED before their fixes. Logs `site-prepare-authority-r2-red.tap` and `site-open-unknown-r2-red.tap` remain in the common author evidence directory; form author evidence retains the original IPC and paired real-workspace RED controls.

## Scope held

These are local Git/SQLite, fixture child-process and React controls with zero model calls, Native owner calls, live accounts, browser sessions or remote network. They establish the composed create/v2 behavior, not autonomous coding or installed site execution. Checked code still does not release an assignment: production terminal completion/drain verification is a separate upcoming seam. Routine collection, manual sessions, repair activation, 05 import, real coding/GUI and live hh.ru remain separate. The private incident-v3 slice is not included.

SOURCE-passed common09 endpoint `70971b5ed46372949e31f3092e93b443e0c06bc7`, Root canonical and H11 `0acf0fc` are unchanged. Registry stays 67/180 and 5/19; no new ACCEPT status is asserted.
