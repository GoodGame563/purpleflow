# ACCEPT-09 · selected MCP operator retarget to ef75/qa3

QA product `96b72fb06c3fbb64cc102619595e33310730f325`, based on `ef75c57f0d86bb69c6b80dad9d82b595147a1cba`. Branch `codex/accept09-ef75-qa-retarget`, exclusive e050 worktree. Independent narrow SOURCE pending at this freeze. Runtime launch remains subject to separate Root GO.

The four QA files are carried from the SOURCE-passed `38eb955dafa581c7088327cb6dc6e29b80542b34` endpoint, including offscreen opt-in and actual offscreen window guard. Relative to that endpoint, changes are build/seal/root pins, setup revision/test pin, prototype SHA, artifact count and one evidence comment. No action, permissions, model prompt/count, default subscription HOME, environment whitelist, public Core/MCP transport, timeout/Stop policy or close classification changed. Core/App diff against ef75 is empty.

Prior qualification reused: retarget SOURCE `D:/codex-evidence/accept09-bd2-retarget-astra-54763c8/source-review.md`, SHA `C0E934013352352E7126D0510D844CA1638BA37B690F85C81387A902B813FAEF`; execution lifecycle SOURCE `D:/codex-evidence/accept09-selected-run-astra-17266f8/source-review.md`, SHA `F467C1AB959110DEA4285AA44E13635A157983308A45EC1A7A57A4525EC73F4F`.

## Exact binding

| Item | Value |
| --- | --- |
| Build | D:/CodexAcceptance/h09-h11-build-ef75c57 |
| Product | D:/CodexAcceptance/h09-h11-build-ef75c57/product |
| Source | ef75c57f0d86bb69c6b80dad9d82b595147a1cba |
| Seal SHA256 | DCE328E9075F9C3BA018552A74D1AA81F178317DA8C1D4617B6AF51D1721FFCD |
| Artifact index SHA256 | 1D8F6DE73677669CB6800B1AF74EA2630A3F9202D6AD086397B198E5392BFD5A |
| Artifact count | 1316 |
| Fresh fixed root | D:/CodexAcceptance/accept09-selected-mcp-ef75c57-qa3 |
| Prototype SHA256 | 6B12324B13B9DDFFF6D48E8EAF9909DFF76C33279500DD258A2B249E1A87FAF6 |
| Glue SHA256 | 958FA28CF413AA09D4101A6D8D6992BFAB733FC50A11BDB1E72CF94A61F71652 |

The builder rebuilt actual main/CoreHost with the changed Core; this is not old bd2 CoreHost reuse. The actual `app/out/main/coreHost.js` SHA is `3C597928E81115D9D4C41A2C308F7BDEB150308CC1DB01084027BF1FADC4F001`; its shared `chunks/stdio-D3tbX94x.js` SHA is `233C1A03933ECF36CA726CB0A5B3583D7E5C0DF14CD311BA3D45F7174A5D5AF3`. Both were read/hash-checked here. Root's independent 1168-source/1316-output/46-evidence/9-command verification and 16 tool pins are reused: `evidence/root-verification.json` SHA `F38F0D11F3134941356F63C2B52A29330A4591F1C57A2D483BFC7DA07DBFE504`, `root-tool-verification.json` SHA `B184601C713FA47FE30B8CBFE177CDB4AD12505DF4266035454A2FB80763356C`. No repeated full index scan, build or Core tests.

## Checks and future observation

Fourteen existing pure/VM/Inspector QA tests pass. Critical `accept09-selected-run.mjs --check` passes with the exact source/root and `profileCreated:false, actualCalls:0`. Scoped lint/format/diff checks pass; qa3 root is absent. Evidence under `D:/codex-evidence/accept09-ef75-retarget/`: `unit.log` SHA `1701CEE8FDC487B63A6D3F78CAF80F042ABE2EB8B58EA7381BFA90FC7D8E27C6`, `critical.json` SHA `1D49277134CA119F94EC6EFF519AEF9AA13797AF3CAE0842DFAC2F39B4056682`.

After SOURCE and a separate Root setup GO, retain the existing public-call timings, exact run IDs and import-result entries. Each of the same three imports must pass before setup can PASS. On interruption, preserve the new STOP and stop progression; a separately authorized read-only inspection can correlate the exact new RunFile and operation attempts with their diagnostic phase/reason/START marker. Aggregate durations do not identify an individual slow guard; no per-guard timing subsystem is added. Historical qa1/qa2 `ready-deadline` and unknown/held operations are never rewritten as a new outcome.

Close observation stays at 30 seconds with actual main PID existence, wrapper exit and close acknowledgment reported separately. Pending/rejected/unverified close means STOP and no turn; main exitCode remains null. Root owns any subsequent identity-checked cleanup; the operator gains no kill/retry path. Only setup PASS with its exact build/root/checkpoint and verified close can be considered for a separate, single model-turn GO. No second send or automatic turn follows from this retarget.

No setup, Electron, Native, model, profile creation, old profile access or external receiver call was performed. QA1/QA2 STOP, holds and sealed bd2 remain untouched. The future 17 shared production contract is separate from this frozen QA branch.
