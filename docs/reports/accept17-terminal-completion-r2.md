# Successful site task terminal completion R2

Product `52ea58f3271296e61cf7557fb459168be0be2409` on `codex/accept17-terminal-completion-r2` addresses both findings from `2308129f3028628f90b8750890bc01a9c31b1e91`. Independent R2 SOURCE is pending. The initial freeze remains preserved.

R1 report: `D:/codex-evidence/accept17-terminal-completion-review-2308129/source-review.md`, SHA256 `C4C3CD57117680BDAD84826577A596656451D02287C901E7C32B1EF61FFECE4F`.

## Two bounded fixes

**P1, commit `37ea33e6`:** the private qualified-code result now carries `runRecordHash` from the exact profile snapshot captured and finally rechecked inside the existing lookup. Completion compares live and profile records against that same hash A, records A in its observation and repeats the comparison at CAS. It cannot adopt a newly read B as the basis for A's proof. The public Core candidate still has exactly the original four fields; the internal hash is not projected across owner IPC. There is no new method, store or proof ledger.

**P2, commit `52ea58f3`:** the natural completion path excludes any pending or retained preview for the exact RunID both before settlement and in the capability used immediately before terminal UPDATE. Clearing preview maps through Stop invalidates the site's continuous-completion accounting instead of proving absence. Existing tagged-v2 assignment authority is checked at preview entry and after the existing async boundaries before copies, setup or server launch, so a retired assignment cannot issue another preview. Ordinary/v1 keeps its existing preview policy. No actual preview server is launched by these controls.

Only `engine.ts`, `services/site-automation-tasks.ts`, `services/preview.ts` and the existing owner API test changed in this product delta. No public API/schema/RunFile flag/runtime/ledger, incident schema4, stage15 or GUI change.

## Verification

- The original two independent probes now pass **2/2**, with only source/loader addresses retargeted and all assertions unchanged. `D:/codex-evidence/accept17-terminal-r2/original-controls.tap`, SHA256 `BFF1CA4FFDBA9D69F913D06F7F042E011BC4D157FCE838803AB6220B5C3960B9`. `retarget-provenance.json` beside it proves address-only replacement; original RED files and logs remain in the R1 evidence directory.
- Own matching regressions observed **RED 2/2 → GREEN 2/2**. Logs `D:/codex-evidence/accept17-terminal-r2-red.tap` (`26BB4653822100139801856A922D4F0D517DCE2A2434292D2232E5D161F367A2`) and `accept17-terminal-r2-green.tap` (`05D7F8A609780A3DF5D20570992F2551858908E63CCAE834F60ADE0CDA3CF196`).
- The targeted composition run passed **7/8**; its remaining failure was a new test fixture omitting required `ProjectConfigInput` fields, before preview admission. The fixture was corrected to the actual typed input and that case reran **1/1 PASS**, without product changes or weakened assertions. The eight successful cases cover proof replacement, pending preview, ready preview at CAS, cleared maps after Stop, retired preview denial, current successful gate2 completion, closed public code projection and ordinary/v1 finish. Logs `D:/codex-evidence/accept17-terminal-r2/scoped.tap` SHA256 `6C962499040F069382096F7FD761993EAA9962A3C9627252ACE13D561226270F`, and `retired-preview.tap` SHA256 `BC5CF73CC9A5889B000A2C894BC33817A03805FA3219986733A7F911B01A0D57`. The unchanged seven cases were not repeated solely for that fixture correction.
- All five integrated type projects passed; Core test types were rerun after fixing the fixture. Changed-area ESLint, Prettier and final diff checks passed. Initial R1's 27 scoped controls and the independent review's 16 positive controls remain evidence for unchanged areas; they are not relabeled as a repeated R2 full run.

The preview pending control uses the real Core preview reservation with a deferred fake port provider, then calls existing Stop before releasing it. No socket or preview command runs. Ready-preview maps are explicitly synthetic projections without a process. All test runner counters remain zero: no paid/injected model runner, Native owner, live site/account, receiver, remote network, install or full build.

Natural completion retains its original limits: only new continuously owned create/v2 tasks can release via the real successful drive and exact checked Git evidence. Stop/restart/uncertain work stays held. A receipt still grants no adapter import, installation, routine execution, manual-session or repair rights. Root canonical, immutable `9c901`/H11 builds and registry 67/180, 5/19 are unchanged by this branch.
