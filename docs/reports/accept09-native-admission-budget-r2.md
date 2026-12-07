# ACCEPT-09 · monotonic admission budget, SOURCE R2

Base freeze `63e4424875b7b24f1a50a4a7379010bd2cffcc64` remains preserved. R2 product `a03dbc6b5ee24b93abfe9aa7301afbceaef18158` changes only `windows-owner.ts` and its existing test. Independent SOURCE pending at this freeze. Earlier diagnostics, failed fixture attempts and boundaries remain in [R1 report](accept09-native-admission-budget.md).

R1 SOURCE requested changes for one P2: wall-clock jumps can falsely expire or extend an elapsed deadline while synchronous admission occupies JS. Formal report: `D:/codex-evidence/accept09-native-admission-source-astra-63e4424/source-review.md`, SHA256 `6A11801943915AD47CBD59130FF00A7F9D2BCE24E51B70742A1BF12A81A24FB0`. Its other ten scoped controls passed.

All owner elapsed-time calculations now use `node:perf_hooks` `performance.now()`: complete READY, admission, overall watchdog deadline/remaining and terminal deadline/remaining. Historical service/journal/proc calendar timestamps are unchanged. The two five-second phase limits, original command timeout, cleanup, single callback, all authority/pin/hash/abort checks, failure classification and old held operations remain unchanged.

Four added controls model system wall-clock changes without altering OS clocks: rollback at complete READY, rollback in callback, rollback at final hash, and a forward jump during valid admission. The unchanged R1 product gives 0/4; R2 gives 4/4. The VM separately controls monotonic time and Date, so elapsed expiry still denies START while wall-clock changes alone do not. The original reviewer forward-jump probe was copied byte-identically into a temporary test path (SHA `F890032910A96C4B6C48A4ABF2A99430F0816865B2DE91FFDF5EEE1687BBB600`), run against current production with its original assertion and then removed: 1/1 PASS.

Final full owner suite: 35/35, including real Core/Git/package/AdapterService with virtual owner and `stockSpawnAttempts:0`, revocation denial, original command timeout, ordinary unowned budget and immutable diagnostic reopen. Core production/test TypeScript, scoped ESLint/Prettier and diff checks pass. R1 graph revoke/Stop controls remain 2/2 on unchanged graph code. No build, actual setup, Electron, ProcessOwner Native helper or model turn. QA1/QA2 profiles, STOP and unknown/held operations were not accessed or changed during R2.

| Log under D:/codex-evidence/ | SHA256 |
| --- | --- |
| accept09-native-admission-monotonic-red.log | AF0E1D72A26F0505827F0FF359C73EB2635BC8A17CFD2F3B99AA42BE2A3808D3 |
| accept09-native-admission-monotonic-green.log | 33F0C1328F2C6E4244B0625066B2E28751D1F0619AFB6CE7315D1531BD3CD1C8 |
| accept09-native-admission-source-r1-unchanged-green.log | D6ED884D42C1A707BFDECEE194A7250274BBC359709C306BCDED4E80897576E6 |
| accept09-native-admission-r2-owner.log | F70439E9D988AB6174BED6A91AA97749221DC3CF08F380BEB8E5E3E9C7994A84 |

Use the pinned Node22 runner and commands from the R1 report. New targeted pattern: `system wall-clock jumps`; original reviewer probe pattern: `timely complete READY gets a separate finite admission budget`. Full suite command remains `node --unhandled-rejections=strict --import tsx --test core/src/owner-diagnostic.test.ts`.

These are elapsed-budget and local composition checks. They do not prove a future real admission fits five seconds or identify the guard responsible for QA2's aggregate 5032ms. Any future fresh runtime test still requires separate Root GO; no old-key retry or release follows from STARTfalse.
