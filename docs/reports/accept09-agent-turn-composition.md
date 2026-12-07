# ACCEPT-09 explicit chat-turn source read candidate

Current SOURCE-passed freeze: `083ab11321f5c0d444f542f18eaac758cf0eb966`, product `a996834acd4703c7f4a38fd23680438f0a7af5e8`, merged into `codex/accept09-common-integration` by `a97241b`. The original R1 product `51e73c6` remains historical. This candidate combines Root080, qualified09 `36c1c77`, passed filter/prompt fixes and the separately reviewed shared17 create-only assignment/proof. H11 remains the immutable `0acf0fc` build; no build, install, model or Native control was run here.

## Actual path

`ChatScreen` now mounts the source selector outside the message form. It starts with no selection and loads the catalog only after the owner's Refresh. For a new draft, an explicit button creates an ordinary empty Codex chat; the text and attachments remain, and the next explicit Refresh reads its catalog. Selection is controlled by the parent and tied to the exact chat/project/agent generation. Changed catalog pins remain visible and block Send until removed or selected again; the host and GUI both limit one request to eight sources. Busy selected turns cannot silently become queued grants. Ordinary messages retain their existing queue behavior.

One send snapshots the public filters, validates the current catalog again after attachment awaits and passes the selection as the fourth argument to the existing `sendChat`. Success consumes that selection once; failure retains it. A late response cannot clear another chat's selection or a newer draft. Newly typed text and newly attached files survive completion of an earlier send. A new empty-chat result arriving after unmount never navigates the owner away from the new screen.

Core creates a random in-memory bearer for the actual pending answer, after its answer ID exists. The existing Codex runner receives the bearer only through that child's environment. Its MCP configuration contains the environment-variable name, never the token value. The existing main MCP listener handles exact `/mcp/jobs`; private main/utility IPC carries the token to `jobAgentRead`, which is deliberately absent from renderer `CoreApi`/`coreMethodNames`. A captured utility-host identity, turn generation, expiry and current project/source lease gate dispatch and disclosure. Stop, completion, replacement and close retire the grant. Already disclosed conversation content remains in history; the tool grant is not an OS sandbox.

The production host resolves selected references through current saved source/selection/qualification and actual registered connection pins. Paired receipts and exact allowed streams/kinds constrain retained reads. Opaque references/cursors are turn-local and version-bound. Queue derivation removes foreign proofs and manual targets before matching and obtains rules from admissions of selected records, not an unrelated global rule head. Stored rule versions are returned as exact strings: `v1`, `01` and `1` remain distinct. The JSON leaf still accepts old positive safe-integer versions from legacy callers.

Registered reads go through the existing adapter service with `source:'agent'`, the actual turn principal, host-pinned input and final current admission after secret awaits. An explicit tool read invokes at most one initial provider page: no collector, import pass, receipt publication or cursor advance. `firstPageOfPass:true` is host-owned and supplied only when declared. More pages/partial coverage/response bounds yield `next:null` with `truncated:true`; they do not grant the provider cursor. Per-turn intent promises coalesce repeated requests; uncertainty never authorizes another execute or automatic status lookup. The current public-schema projection supports the reviewed F9 shape; an unsupported provider schema is unavailable.

The catalog also carries a private synchronous publication lease across the outer Core await. A reproduced late-revoke control initially returned stale ready data; it now returns unavailable. The final check covers current membership/access/physical roots, saved source/receipt and connection generations. Actual tool dispatch/disclosure performs the full physical source checks again.

## Independent components used unchanged

| Component | Passed source | Report SHA-256 |
| --- | --- | --- |
| Retained reader, closed nested proofs, bounded metadata/body phases | `31be6e6` | `CF9114CED3D585C8A078966371A5A9C3994BC9FBA79598957C0465B5491130B0` |
| Read JSON address/enum guards | `b5e3cf8` | `1323E38F12939549C4BF945F0750D85FA8773F953AFFFF8B7E64557B92381B36` |
| Exact rule-version compatibility | `1c8c53b` | `88961E567D242B75E84BD11CFE6535C0CA1A544BC0AD9D385D44BD42808007EC` |
| Source-selector limit/index correction | `ddc18f8` | `C89A1443D2E03F960AAD4ACE7CF76363B3F7096FE72B208BCF6B413609286B4D` |
| Native admission reason discriminator | `036a57d` | `CA86CC0826B8B1A52B1741EAC2C671A19CDFE990786D337B65AF651F4302F7BD` |
| Shared17 exact physical/committed site subtree proof | `a3850c2` | `16EA8FFB3AEBD6180F584097D5CA8A0874D71F7101986538C10367706028EA5C` |

These reports are under `D:/codex-evidence/` in their corresponding SOURCE directories. Retained-reader and picker production files match their passed source exactly. The shared17 union required a small renderer integration check: the job-task resolver now explicitly requires identity version1. A site identity with matching extra job fields is refused. Site host dispatch/terminal composition is still separate; no site task was started by this candidate.

## Scoped evidence and limits

Evidence directory: `D:/codex-evidence/accept09-common-a41-36-author/`.

- `common-agent-final.tap`: 34/34 focused JSON/turn/queue/final-admission/HTTP/GUI controls. It includes actual Core send → actual chat answer lifecycle → private Core bearer → real local HTTP; its runner and source fixture are injected, so this is not a paid Codex or Native read.
- `host-rule-versions.tap` and `catalog-publication-green.tap`: real same-profile SQLite receipt writer/retained/queue owner with actual host, turn registry and JSON leaf; three exact rule versions plus the late publication control pass. Qualification/account/process boundaries are trusted synthetic fixtures. One coalesced explicit adapter read, zero import/checkpoint mutations.
- `chat-source-gui.tap`: 11/11 source-picker ReactDOM/real SchemaForm plus parent hook/actual ChatScreen VM controls. The 512-choice control reads 1024 source IDs, compared with the preserved rejected 525312-read implementation.
- `common-ipc-navigation.tap`: 7/7. Actual main capture code in VM rejects a replaced host before ready and before reply, clears timers, and refuses stopping/missing hosts. Actual utility handler runs in a local Node child with an injected Core class and verifies private request forwarding and fixed error normalization. The five job-task navigation controls include version discrimination. No actual Electron window or utility process is claimed.
- Core production/test and app main/web/test types pass. Combined renderer types first caught the new site union at the job-task resolver; the explicit version guard resolves that integration error. Scoped lint/format and diff checks pass. Six preserved 06/11/09 method bodies still match the qualified parent ASTs (`final-merge-methods.json`). Earlier merge controls remain unchanged evidence, not rerun Native proof.

Whole-composition independent SOURCE is pending. Actual Codex MCP invocation, GUI/visual acceptance, full-stage audit and later build require their separate gates. The frozen Native application attempts remain unknown/held: `startSent:false` is never absence, stop confirmation or retry permission. No old intent, consent, execute or receiver data was edited. Live HH/mail/account integration and full ACCEPT-09 remain open. The previously observed 9–16s workspace timings on the Native profile have not been attributed or remeasured on this candidate; a bounded copy-profile timing control remains to be reviewed before running it. Stage15 is deferred.

## SOURCE R1 and separate R2 correction

The immutable `482e65c` candidate received REQUEST_CHANGES: one P1 and three P2. Report `D:/codex-evidence/accept09-turn-composition-astra-482e65c/source-review.md`, SHA-256 `D973EFF1CF18CD18DDE892E29939282196664FA2BB459D33D38DAB994D37E792`. Expiry/final-Git findings were static; selected unavailable capture and concurrent distinct-intent refusal were reproduced with injected ports and zero model/Native calls.

The correction is on separate `codex/accept09-turn-composition-r2`, preserving the original freeze:

- `09abc3b`: one absolute deadline is captured before source preparation, and the exact host admission closure also checks a retired bit. Binding close retires that same closure. Initial capture expiry, late expiry and close while an injected adapter waits all refuse final admission. The expiry and initial-capture controls first failed on R1; the corrected complete turn suite passed 9/9. Logs `turn-guard-r2-{red,green,suite}.tap`.
- `887a9b9`: selected sends carry a private local outcome through the existing driver. If source preparation/final admission refuses before entering the Codex runner, the failed answer is first durably settled, ordinary queued messages are still drained, and that selected `sendChat` rejects with a fixed safe diagnostic. Ordinary and already-entered runner outcomes retain their previous semantics. Core records the failed message/attachment; the renderer preserves text/files/filters. The new actual chat control first failed on R1 (`selected-send-r2-red.tap`), then passes alongside Stop; the actual ChatScreen rejection control also passes.
- The host serializes distinct per-turn intent promises before acquiring the facade's existing principal association. Same-intent calls still coalesce; two distinct allowed intents each dispatch once. The repeated three-version SQL/host control first failed on the original overlap and now passes. No global lock, new queue store or retry mechanism is introduced.
- Catalog publication requests full registered-member Git verification once at the final owner publication, after the outer Core await. Intermediate current-generation/physical checks stay cheap. The injected Git-association control first failed with the old physical-only guard, then passes; actual Core caller wiring explicitly requests full verification. No real project Git association was modified.

R2 targeted results: `turn-composition-r2-scoped.tap` 21/21, plus `catalog-git-r2-green.tap` 4/4 (one overlapping Core case, three host cases). Core test, app main and renderer test types, scoped lint/format/diff pass. Original Source probes are retained for independent R2; the overlap probe must naturally enter through the real host serialization boundary. Actual external effects remain zero. The new native admission reason does not establish a historical cause or relax any existing unknown hold.

## Independent R2 result

SOURCE PASS on exact `083ab11321f5c0d444f542f18eaac758cf0eb966`, report `D:/codex-evidence/accept09-turn-composition-astra-083ab11/source-review.md`, SHA-256 `B05083B8ABECA4C70C313F762F5C1C5E80EF712510AB606E16ADBA5AD3268879`. All four R1 findings are closed. The unchanged unavailable-selection control now rejects after durable error settlement with zero runner calls. An independent real-host/turn SQL control held the first submission while a second intent and its duplicate arrived, then confirmed two successful distinct keys and one coalesced duplicate. Static expiry/retirement and final Git checks were also verified; no real Native/model call or Git reassociation was performed.

The R2 branch is merged normally into `codex/accept09-common-integration`; the original rejected `482e65c`, passed component refs and Root history remain available. This qualifies the common source composition, not the later actual Codex MCP, Native application completion, GUI or whole-stage acceptance gates above.
