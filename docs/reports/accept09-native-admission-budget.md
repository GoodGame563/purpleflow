# ACCEPT-09 · bounded READY/admission correction

Base: `bd2d9f4e6f40ae574003cdea23611f2ee36c475d`. Product: `1070142d27e7a031e7e87223813f1f6e20744cdb`. Branch: `codex/accept09-native-admission-budget`, exclusive e050 worktree. Independent SOURCE is pending at this freeze. Preserved QA operator endpoint: `38eb955dafa581c7088327cb6dc6e29b80542b34` on its prior branch.

## Actual finding and correction

QA2 stopped on search run `b32e8a17-ae15-48a4-a9b2-c75aca862110`, operation `b8038477-966f-46ce-b207-5efa33f0e102`: `OWNER_UNAVAILABLE`, diagnostic `admission/startSent:false/ready-deadline`, aggregate duration 5032ms, localStop unverified. There was no storageFault. The same absolute five-second deadline covered both full READY and subsequent synchronous admission. Individual guard durations were not persisted, so the aggregate does not identify a slow guard.

The parent TS now requires complete valid READY strictly before its original five-second deadline, including buffered version bytes. Owned admission gets a separate five-second absolute deadline from complete READY. It is checked before the callback and after the final binary hash immediately before START, followed by the existing abort check. Owned outer watchdog grows by exactly 5000ms; unowned outer budget, START command timeout, cleanup, helper bytes/protocol, all target/package/Git/claim/authority guards and single synchronous callback remain. New failure reason `admission-deadline` uses the existing closed diagnostic; historical `ready-deadline` remains readable. No journal/schema migration or held-operation rewrite.

The prep contract is `D:/codex-evidence/accept09-native-admission-prep-bd2d9f4/plan.md`, SHA256 `9581DB4204591345BD84EEBDEAAF23D3E3C91EE95E608AE4BA3F17E769C23816`.

## Checks and boundaries

- Event-clock owner controls: baseline 24/29, corrected 29/29; final expanded owner suite 31/31. Timely full READY at 4800ms and final hash at 6200ms produces START once, original command timeout, callback once. Complete READY at the 5000ms boundary produces no callback/START. Callback or final hash exhausting admission, early expiry, and abort produce no START. Existing SHA/binding/target/thenable failures remain. Owned/unowned watchdogs are explicitly 15100/10100ms for a 100ms command. New diagnostic settles once and survives journal reopen; legacy reason projection remains valid.
- One local Core integration fixture uses real Git, package inspect/install/hash validation, registry, policy, AdapterService journal and final `authorizeSpawn`. Actual owner/proc/transport TS executes with an injected child, virtual receipt filesystem and clock. The installed entry throws if executed; it is not executed on the corrected injected path. The constructor-cached `runTransport` and both invoke ports are injected and asserted before public calls; a stock `child_process.spawn` trap fails closed. Final observation: `stockSpawnAttempts:0`, preflight/execute each callback1/START1; after actual connection revocation inside final callback, callback1/START0. This qualifies the local composition, not Windows ownership or Native success.
- Last scoped phase rerun 2/2. Virtual READY-to-START duration is 1400ms. Separately observed real callback wall times were approximately 686/822/894/987ms on this machine, including the revoked case. They are test-fixture observations, not a decomposition of QA2's 5032ms.
- Existing synthetic graph grant-revoke and Stop controls 2/2. Core production/test TypeScript, scoped ESLint, Prettier and diff checks pass. No full build.

The stock main/utility after-RPC `nextBackgroundDue`/notification scan is untouched. Its possible latency is separate and was not established as QA2's cause.

## Preserved diagnostic mistakes

Two early attempts of the new local Core test incorrectly replaced only `ports.invoke/invokeVerified`, leaving the constructor-cached read `runTransport` unchanged. The stock path consequently spawned the explicitly configured fixture owner binary, Node `process.execPath`, with owner arguments; both returned failed/EXIT before callback/START. This was an author test-injection error. It was not a ProcessOwner helper or adapter entry/model/network launch. The overall development activity includes Git and Node qualification subprocesses and these two erroneous Node children; it is **not** described as zero subprocesses.

Original test stdout/stderr logs and exact runner commands are retained below. Production drained the attempted helper stderr, so no raw child stderr or PID was retained. The intermediate test source was uncommitted and was not separately hashed before correction; it is not presented as an immutable exact source snapshot and has not been reconstructed. Both temporary fixture roots were normally removed by test cleanup. No deleted fixture state has been recreated.

Further injected attempts exposed a missing explicit LocalOwner argument in the test transport wrapper, then a callback-count observation bypass. Those failures and the corrected outcomes are retained, without relabelling them product failures. The final control includes both the cached-port assertion and spawn trap.

## Evidence

All logs are under `D:/codex-evidence/`:

| File | SHA256 |
| --- | --- |
| accept09-native-admission-budget-red.log | DF5974FE51104D737D1A33E37CC67424C5DD4B2E5883DFF2BF5320F406ED03D0 |
| accept09-native-admission-budget-green.log | E958F4DCB0B95CE357F787F7F940052400C7350B15CD0E20397E9FDA6F3764D2 |
| accept09-native-admission-core.log | BA931C87A40F26A95C47AD8ACE080C824C865E30093A8747E5353A3F5EF62A12 |
| accept09-native-admission-core-debug.log | 169ED340DDBC9E4335F8117622A6B6C2F0629300F0A6C60397BBB49DC0F41044 |
| accept09-native-admission-core-injected.log | 309460AFF5DA33DCD18968F0CFA8E1E21BF1D25896547B30E0D571F8D4C21CD8 |
| accept09-native-admission-core-injected2.log | 1BC3EDAF2C7DB0D78CC0C722020ACEA42F3B077B58997002A73D6438B7BDAFDD |
| accept09-native-admission-core-green.log | 5FA9D28923D7EF2978C765583D8D4E9365C2465C1C0D6EAF6DC23649478C3AEE |
| accept09-native-admission-final-owner.log | 95588393B35B15F7923132293F3090FEB8A95800737F395AEE4683FE90E39F27 |
| accept09-native-admission-phase-controls.log | A4B2771ECAE265C88E13943BB0937EAE1FA6C7161AB40473565D6844E33D2107 |
| accept09-native-admission-graph.log | BD7D68A82A1846B674E5F35B1E3BD083C4634F009F0AB3E45C835A4D3E629FA1 |

Runner: `C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe`, `TEMP=TMP=D:/CodexTemp`. Commands from e050:

```text
node --import tsx --test core/src/owner-diagnostic.test.ts
node --unhandled-rejections=strict --import tsx --test --test-name-pattern="public Core and real installed-package admission" core/src/owner-diagnostic.test.ts
node --unhandled-rejections=strict --import tsx --test core/src/owner-diagnostic.test.ts
node --unhandled-rejections=strict --import tsx --test --test-name-pattern="public Core and real installed-package admission|admission reason is closed" core/src/owner-diagnostic.test.ts
node --unhandled-rejections=strict --import tsx --test --test-name-pattern="synthetic READY grant revocation|stop closes target admission synchronously" core/src/harness-background.test.ts
node node_modules/typescript/bin/tsc -p core/tsconfig.json --noEmit --pretty false
node node_modules/typescript/bin/tsc -p core/tsconfig.test.json --pretty false
node node_modules/eslint/bin/eslint.js core/src/windows-owner.ts core/src/owner-diagnostic.ts core/src/owner-diagnostic.test.ts
node node_modules/prettier/bin/prettier.cjs --check core/src/windows-owner.ts core/src/owner-diagnostic.ts core/src/owner-diagnostic.test.ts docs/superpowers/plans/2026-12-07-native-admission-budget.md
git diff --check
```

QA1/QA2 STOP, unknown operations, claims and profiles were not changed. Root completed owned cleanup separately. STARTfalse/absent stop receipt is never evidence of absence, safe replay or release. No new actual setup, Electron, ProcessOwner Native helper, paid model turn, external receiver/API or account access was run for this correction. A future fresh runtime check requires independent SOURCE and separate Root GO; this patch does not guarantee its admission finishes within five seconds.
