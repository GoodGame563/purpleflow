# One selected MCP read turn — QA implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Root has explicitly assigned this preparation inline; execution remains blocked until its separate reviewed GO.

**Goal:** Observe one ordinary `gpt-6.1-sol` low-effort Codex answer using the owner's selected job sources through the actual app MCP/main/private IPC/Core/registered read stack.

**Architecture:** Reuse the immutable hidden Electron build and stock renderer bridge. Prepare fresh qualified synthetic data through public owner APIs, then pass the exact catalog pins to one `sendChat`. Observe actual main HTTP completions, CLI-derived tool parts and usage, and the same profile's agent journal; never infer tool usage from model prose.

**Tech Stack:** Existing Electron 44.5.1, Playwright ElectronDriver, Node 22.23.5, Codex CLI 45e / 0.173 alpha, F9 protocol-1 read fixture. No new runtime or dependency.

**Spec:** `docs/specs/job-search-workspace.md`, `docs/specs/job-search-v1-crosswalk.md`, D-24, Root's bounded one-turn QA instruction; existing contracts `D:/codex-evidence/accept09-agent-read-contract.md` (SHA256 `4281D1404F93E44A95608A345D7884B7EDF8C55CF48DA93EB16C602A69C39962`) and SOURCE `083ab113`.

## Global constraints

- Only 09/06/11/17; 15 remains deferred. This is turn-read QA, not source coding, full ACCEPT-09 or live HH/mail acceptance.
- Preparation only now: no Electron, Core, Native helper, adapter process, model, receiver or external network invocation. No product Core/App changes without a finding.
- Use `D:/CodexAcceptance/h06-api-hidden-build-220ad98/product`, source `220ad98a2572d930902a478d1299c98727f7db1f`, sealed handoff SHA256 `A947B45574082FB522A1DF619A5FEAD4813605CB50709CFF20EE7357EA4EBE22`. Core tree `00ff008d565fafe284d3efd3ce9952ab89ec811d`; private IPC/09 stack unchanged. Do not rebuild or touch H6/H11 profiles.
- New reserved root `D:/CodexAcceptance/accept09-selected-mcp-220ad98-qa1`: separate `profile`, `project`, `temp`, `evidence`. Refuse if it exists; never overwrite, copy another profile, migrate original setup1, or automatically choose a new root after a failed execution.
- F9 `D:/CodexAcceptance/f9-writer-aligned-20b715-r2/package`, v1.0.3, digest `531b8d0f7ab4eb0648f5032f308d29b6bc17f0012b3110adfede926e22a0adec`. Reuse package bytes and previous SOURCE facts only. Fresh context must earn its own import receipts and qualification; old receipts do not grant rights here.
- CLI `C:/Users/radio/AppData/Local/OpenAI/Codex/bin/45e749ac65b97f3a/codex.exe`, SHA256 `6c6b97a54db72d435dad217f7a428add2b40318f4cb077409ad1945bd7923541`. Hash-check only in preparation, no CLI launch. No wrapper or injected runner.

## Task 1: Freeze the bounded prototype and check pins

**Files:** Create `scripts/qa/accept09-selected-turn.mjs`, its scoped `accept09-selected-turn.test.mjs` and this plan. No production files.

**Interfaces:** Prototype exports `checkOnly`, `launchHidden(profile)`, `publicCalls(page,record)`, `prepareOwnerScope(call,project,record)`, `observeMcp(app,enabled)`, `awaitSelectedAnswer` and `selectedTurn(app,call,project,scope,record)`. The last returns `{state,chatId,answerId,stopIssued,result}`, distinguishing completed, failed, stopped and pre-launch refusal. The CLI accepts only default/`--check`; every other option fails before launch. Exported effectful functions are prototypes for a later explicitly approved harness, not a current execution entry point.

- [x] Read exact public APIs and existing launcher. `globalThis.purpleflow.core[method](...args)` invokes the normal preload `core:call`; no owner method becomes an agent right. Use actual main `startDesignMcp` route `/mcp/jobs`, existing utility host `job-agent-read`, `JobAgentTurns` and current adapter authorization.
- [x] Pin build seal, all 1313 artifact hashes, Node/Electron/helper, CLI and four F9 files. `--check` must leave the proposed QA root absent and report Electron/Core/Native/model counts zero.
- [x] Syntax, scoped ESLint, Prettier and diff checks. Unit controls use fake public ports/window handles and an in-process Node Inspector only; no model-dependent test is needed for this preparation. Commit the plan/prototype.

Run only:

```powershell
& C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe --check scripts/qa/accept09-selected-turn.mjs
& C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe scripts/qa/accept09-selected-turn.mjs --check
& C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe --unhandled-rejections=strict --test scripts/qa/accept09-selected-turn.test.mjs
```

## Task 2: Reviewed setup-only phase — zero model calls

**Files:** Only the new QA root after independent operator review and Root's exact setup GO. No dependency on unfinished ACCEPT-06 actor results.

**Interfaces:** Real hidden Electron instance and renderer page from `launchHidden`; exact public APIs are implemented in `prepareOwnerScope`. Return `{projectId,connectionId,source,selected:[{operation,optionId}]}`. Persist public results/IDs as evidence, never feed private journal rows back as authority.

- [ ] After GO, create the reserved root exclusively, a minimal Git repository with one local commit and a clean own Git config. Do not copy repository instructions, MCP configuration, profiles or credentials. Create `temp` before launch. Preseed only non-secret app settings:

```js
{ onboarded:true, authPrompted:true, enabledAgents:['codex'],
  toolPaths:{codex:CLI,git:'C:/Program Files/Git/bin/git.exe'},
  userConfig:false, notify:false, sound:false, maxParallel:1,
  agentTimeoutMin:2, testTimeoutMin:1,
  proxy:{enabled:false,baseUrl:'',codexBaseUrl:'',apiKeyEnc:''} }
```

- [ ] Launch only the sealed Electron executable with `PURPLEFLOW_HIDDEN=1`, `PURPLEFLOW_E2E_NATIVE_BACKGROUND=1`, fresh `PURPLEFLOW_USER_DATA`, mute and chat-browser off. Await `firstWindow` and the stock preload bridge before checking unpackaged, exact userData and every window invisible/unfocused. Close a launched app exactly once on preparation failure before rethrowing. Never show, focus or bring to front. No picker substitution is needed: use `attachProject(project)`.
- [ ] Call public `attachProject`, current `getProjectAccess`, then `saveProjectAccess` granting only checks/read to that exact member. Register only F9 via `registerProgramAdapter` with account `control-public`, empty config, trusted digest and automatic modes for its three read operations. Do not register any writer or secret.
- [ ] Use current workspace CAS with `applyJobSearchCommand`: one source desires search/recruiter/mail, then select each actual available option of the newly registered connection. For each, `prepareSourceRead` gives the real one-stage program draft; `saveHarnessWorkflow`, `previewBackgroundSchedule`, `saveBackgroundSchedule(...,'allowExact')` grant the exact snapshot with firstDue seven days away; dispatch exactly once via `runBackgroundSchedule` and observe `getHarnessRun` until passed. The stock host has already recovered at startup; do not call private `recoverBackground` through IPC.
- [ ] Revoke each schedule after its observed run, and explicitly `qualifySource` that read operation from its actual receipt. No model stage, fake collector, raw SQL insertion, copied qualification, guessed operationRef or second schedule dispatch. Existing draft supplies its own queue/rule normalization version and rules.
- [ ] Verify stage page receipts, exact keys/native refs and stops in this own profile after orderly close if needed; retain any unknown/hold on failure. Expected import is two pages per operation: 3 vacancies, 1 recruiter message and 1 mail in total; empty terminal pages are real protocol pages. Record queue/rules honestly from their projection, with no fabricated full-sync claim. Expected setup executes six pages, zero model calls; actual extra/failed calls are reported, not relabeled.
- [ ] Freeze the setup checkpoint and review it before model GO. If setup is unavailable, unknown or incomplete, stop there. This is not permission to repair/retry a Native failure or start another profile.

## Task 3: One reviewed model turn and evidence

**Interfaces:** `createChat`, `updateChat`, `getChatJobReadCatalog`, exactly one `sendChat`, `getChat` and deadline-only `stopChat`. A completed answer is not proof by itself; correlate it with passive main HTTP and agent journal evidence.

- [ ] Under a distinct exact Root model GO, create a Codex chat on the same registered project with `{model:'gpt-6.1-sol',effort:'low',edits:false}`. Immediately set a fixed title through `updateChat`; this disables the real `nameChat` background model request. No resume, design file, attachments, additional directories, grantChatFullAccess or allowChatMcp follow-up.
- [ ] Read the actual ready catalog twice (cold/hot, both timed), require identical results. Require exactly three choices matching the setup source, connection-derived option/receipt pins, public fixture address and `control-public`. Capture owner selection for this answer only: all three choices, input `{filters:{query:'synthetic control'}}`, collections vacancy/recruiter-message/mail/queue/rules, includeText true. No default selection is persisted.
- [ ] Subscribe passively to main's `http.server.response.finish` diagnostics channel for `/mcp/jobs`, obtaining the module through `process.getBuiltinModule` inside Inspector, not dynamic import. Record UTC/time, method and HTTP status only. Do not read Authorization, request/response body, grant token, environment or raw argv; do not replace HTTP/Core/private IPC handlers. This same Node event shape and actual callback were checked with local Node22 Inspector; actual Electron emission is measured only at GO.
- [ ] Confirm the fresh chat is idle with no messages, then make exactly one `sendChat(chatId,prompt,undefined,selection)`. Its public ACK can return after 50 ms; it is not completion. Track the one new answerId through `getChat` until that exact answer has pending=false and the chat has busy=false; reject replacement/extra turns. Keep HTTP observation active throughout. The frozen prompt requests five lists, one get of the returned vacancy ref, one direct search adapter-read with `qa-search-once`, then adapter-result for the same intent. These are expected calls, not imposed runtime limits. Extra calls or omitted calls fail the observation; a prose claim cannot fill the gap. One absolute monotonic five-minute deadline covers ACK and observation, including stalled RPC. Only its expiry issues one `stopChat`; then observe the same answer for at most 60 seconds. Refusal/read failure does not trigger Stop. Unconfirmed settlement stays unknown; no second send/approval/retry/resume. A result with stopIssued=true is not a successful budget-compliant QA turn. Do not claim OS descendant termination from stop or app close.
- [ ] Preserve the actual public answer, pending/error/stopped state, tool IDs/status/detail/output, model/effort and `usage`. Tool output is capped at 2000 characters by the existing projection; unavailable/truncated details remain unverified instead of guessed. The usage is the stock runner's projection of CLI `turn.completed.usage` (`agents/codex.ts`), not an estimate; record input/output/cacheRead/cacheWrite and cost only if supplied, otherwise cost unknown. Do not read unrelated CLI session files or capture auth material.
- [ ] After app/worker exit, read only the new profile's `adapters/operations/*.json` for evidence. Select `row.context.source==='agent'` and exact `principalId === 'jobs:'+chatId+':'+answerId`; require the selected connection and read search operation, same direct key as the tool result, one execute and no write operation. Preserve receipt/stop uncertainty honestly. Retained list/get must not add imports/cursors/queue events; the direct read is one first page, may be truncated and never grants full coverage.
- [ ] Compare the actual HTTP post/status observations, CLI-generated jobs_read tool parts (parsed arguments/results), direct journal key/scope and CLI-derived usage. Save `selection.json`, `calls.jsonl`, `mcp-http.json`, `answer.json`, closed agent-journal projection and summary. `getJobSearchWorkspace`/catalog/public-call cold/hot durations are already timed by `publicCalls`; use those actual values, no extra benchmark or second model turn.
- [ ] Reuse existing SOURCE controls for empty selection, expired/revoked/closed grants, distinct/same-intent handling and old ordinary/design compatibility. Do not rerun paid negative turns. Report this one actual turn separately from those synthetic SOURCE results and from complete ACCEPT-09.

## Auth and sandbox boundary

Root explicitly approved the R2 environment whitelist. Preserve only Windows SystemRoot/WINDIR/ComSpec/SystemDrive/PATHEXT/USERPROFILE/APPDATA/LOCALAPPDATA/HOMEDRIVE/HOMEPATH, set HOME to the ordinary USERPROFILE for default CLI subscription auth, and construct PATH from pinned Node, Git and system32. TEMP/TMP/Git config/compile cache are owned by the new D root. Do not inherit CODEX_HOME, provider credentials/keys/proxy, NODE_OPTIONS or arbitrary parent environment. No nondefault CODEX_HOME is needed or implicitly authorized. No auth file is opened, copied or printed. The new profile proxy is disabled. `userConfig:false` requests stock `--ignore-user-config`, excluding user MCP/skills/plugins from this QA selection. It does not create new authentication or promise a strict OS environment. The actual chat path selects read-only sandbox because edits=false; it has no explicit Windows backend scalar. If this CLI/config combination cannot authenticate or run the MCP-only turn, stop and retain the actual error. Do not enable all global config, inject elevated/full-access, add WSL/runtime or repeat the model automatically. Stage03 strictness remains deferred under19.

## Current preparation result

R1 `acc13195` remains preserved. Its independent SOURCE report (`D:/codex-evidence/accept09-selected-mcp-astra-acc1319/source-review.md`, SHA256 `D92A904A503C4AC178B539A62123A800ED9CBCBBCD1D9E2905B923847DDAC0CC`) found the ACK/terminal, Inspector import and window ownership gaps. R2 fixes all three, plus Root's explicit whitelist. Four matching controls produce 0/4 RED on the exact archived R1 module and 4/4 GREEN on R2; the full R2 set passes 10/10, including true deadline/one Stop, refusal/read/replacement without Stop, busy after pending=false and stalled RPC/Stop settlement. Tests use injected public ports/handles and an in-process Inspector, not Electron/Core/Native/model. Independent SOURCE R2 **PASS** for freeze 9b4eccef26db1df46401ca1810cfe13e0471f321: D:/codex-evidence/accept09-selected-mcp-astra-9b4ecce/source-review.md, independently verified SHA256 EC4319D826C6CCDC3141B92BED9CA37FE8810B640FF097F19FD7719DB1C6AA9E. The reviewer passed 10 stock controls, two independent ACK/refusal/observer cases and all 1313 pins. This qualifies the plan/prototype for implementing the execution harness, not actual subscription/MCP/Electron acceptance. If both preparation and app.close fail, process exit remains unverified; do not retry or claim shutdown.

Syntax, `--check` (all pins and 1313 artifacts), scoped ESLint and formatting pass. The reserved root is absent. No Electron/Core/Native/model/receiver/external network call or product change was made. The script has no runnable effectful CLI mode; Root must review this plan/prototype and separately authorize the small execution harness and each actual phase.
