# Selected MCP read execution glue — preparation

SOURCE pending for this new glue. The underlying plan/prototype freeze `9b4eccef26db1df46401ca1810cfe13e0471f321` already has independent SOURCE PASS: `D:/codex-evidence/accept09-selected-mcp-astra-9b4ecce/source-review.md`, SHA256 `EC4319D826C6CCDC3141B92BED9CA37FE8810B640FF097F19FD7719DB1C6AA9E`. Its operator and tests remain byte-identical; only new glue/test and this report are added. No product Core/App changes.

The entry point is `scripts/qa/accept09-selected-run.mjs`. Default/`--check` verifies the frozen operator hash, sealed build identity, critical executable hashes and Git only. It reuses the already verified 1313-file evidence rather than repeating that scan. The only effectful commands are these separately approved phases; **neither was run in preparation**:

```powershell
# Only after exact setup GO from Root:
node scripts/qa/accept09-selected-run.mjs --setup --root-go setup
# Only after setup-result.json PASS is reviewed and a separate turn GO from Root:
node scripts/qa/accept09-selected-run.mjs --turn --root-go turn
```

Both use only the fixed fresh root `D:/CodexAcceptance/accept09-selected-mcp-220ad98-qa1`. Setup exclusively creates it, initializes one local Git commit with its own Git config, and writes the non-secret settings from the reviewed plan. It calls the existing stock hidden launcher and public owner setup functions. Each phase claims its own `*-start.json` with an exclusive write before launch, preventing automatic repeat even after a failure. Setup failure does not authorize resetting the profile or selecting another root.

`evidence/setup-result.json` retains the exact build/root, Git head, public project/connection/source/option IDs, outcome and exit observation. The JSONL records partial public IDs before a later failure. Setup is PASS only if the existing owner setup succeeds and app.close fulfills **and** the actual Electron child exit is observed with code0 and no signal. Turn verifies this checkpoint before launch, records its SHA, and invokes exactly one existing selected-turn function. It never performs setup, grants, retries or resumes in the turn phase.

Before close the glue subscribes to the real child `exit` event. Close acknowledgement alone is not exit. Cleanup refusal, missing exit, nonzero exit, failed/unknown/stopped answer or observation error yields STOP. If launcher preparation failed before handing out a handle, exit remains `unverified-preparation`; no second launch/close is guessed. A partial filesystem preparation failure is recorded after the phase-start witness when evidence storage is available; failures before claiming the phase produce only the fixed STOP_BEFORE_PHASE console result, never overwrite prior evidence. App close does not prove arbitrary descendant termination.

For a normally completed answer, the turn phase returns **OBSERVED**, not an MCP acceptance PASS. Existing JSONL events retain explicit selection, passive HTTP outcomes and the exact public terminal answer with CLI-derived usage. After verified process exit, the glue adds a closed projection of agent journal rows matching `jobs:<chatId>:<answerId>`: key, project, connection, read operation, intent, state/code, package/input hashes and attempt metadata. It does not expose credentials/input bodies or use these records as new authority. Missing/truncated tool evidence and absent exact stop proof cannot be filled by model prose or by an empty journal. Root/reviewer must correlate actual calls and key scope before claiming the selected MCP read was exercised.

The ordinary subscription-home whitelist, current source authority, stock Core/MCP/private IPC and deadline/terminal behavior are reused unchanged. No token, auth file, provider config, old profile or receiver is copied. The run flags are explicit operator intent markers, not model capabilities or grants. No new runtime or QA framework is introduced.

Verification performed now: syntax, scoped lint/format/diff, glue `--check`, pure checkpoint refusal controls and fake-child close/exit controls. No setup/turn flag, Git initialization, profile creation, Electron, Core, Native, adapter, model or external network was invoked. The proposed root remains absent. Underlying SOURCE controls and 1313 hashes were not repeated.
