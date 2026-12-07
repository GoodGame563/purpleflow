# ACCEPT-09: source-package wire prompt R2

07.12.2026. Author checks PASS; fresh independent SOURCE pending. R1 code `d29514261c107686d619acd09de892edb85b4d63` and docs `42ecf57ffdadec7c9a2a7ce0e929dd2609d06bcc` remain in history. R2 code freeze: `6be4967a6cd1a806f7ce911641167c5c775e1a2e`, same `codex/accept09-source-wire-prompt` branch and existing D: checkout. This does not certify a generated package or close ACCEPT-09.

## Independent findings

R1 SOURCE requested two P2 corrections. Report: `D:/codex-evidence/accept09-source-wire-prompt-source-d295142/source-review.md`, SHA256 `2E56CB36AD744BEDA5D2B0A73B5C250055440F838287881AE20C49EF43ABFBBA`.

1. The prompt unconditionally allowed absent facts, while real transport requires them in WRITE execute input and in a ready WRITE preflight response. Destination/capability must match the request and declared operation exactly.
2. The test's READ manifest declared a token for all three methods but supplied `{}`. Real ProgramAdapters requires the declared binding/value before invoking transport. The test must supply a declared synthetic token or a genuinely secretless manifest.

## Corrections

Only the existing prompt and its scoped test changed. The prompt now identifies its empty-secrets example as a READ operation whose method declares no secrets. It states the exact declared method-name set/nonempty value requirement and permits `{}` only for an empty list; missing real bindings remain unavailable. Local examples use explicitly fictitious values or a secretless manifest. No credentials or real secret references were added.

Facts are now described conditionally: optional for READ; required in WRITE execute input and ready WRITE preflight output, with exact destination/capability matching. WRITE preflight input and status may omit facts. Any ready.checked includes runtime, config, connection and every manifest dependency. The conformance instruction distinguishes valid READ omissions from negative WRITE cases.

The test now forwards a fixed clearly synthetic token under the exact declared method name. It also installs a separate WRITE manifest and exercises real transport request validation, package verification/admission and reply validation. Only process launch remains substituted; no adapter child/native process runs. This is not a serializer-predicate-only test, a vault-binding test or Native qualification.

## Targeted evidence

| Actual transport control | Result |
| --- | --- |
| READ: preflight/execute/status × absent/externalId/facts/both optional-field variants | 12 PASS, with the declared synthetic token; connectionId stays out of child wire. The existing extra-private-field negative remains. |
| WRITE execute: absent facts, wrong destination, wrong capability | ACCESS before the process boundary in all three cases. |
| WRITE ready preflight: absent facts, wrong destination, wrong capability | SCHEMA on reply validation in all three cases. |
| WRITE ready preflight with incomplete checked | SCHEMA. Fixture dependencies are empty; the prompt separately preserves the validator's all-dependencies requirement. |
| Correct WRITE ready preflight, execute and declared status | PASS. Preflight request/status may omit facts; execute forwards exact facts. |

The expanded pre-fix control ran these READ/WRITE boundaries successfully, then failed because R1's prompt lacked the WRITE condition (`red.log`). After the prompt correction, the control passed (`green-final.log`): 22 invocation attempts, three refused before the process boundary and 19 captured synthetic process calls. These counts are not native launches or external effects.

Original independent `make-write-check.py` and `write-conditions.log` were preserved as byte-identical copies under `D:/codex-evidence/accept09-sol-source-wire-prompt-r2/`. Probe SHA256: `411E8733F1736E94A489B7045368271E66964D3C1E15BADE77A8727BA88FE461`. Prior R1 evidence was not overwritten.

Final core/core-test TypeScript, scoped ESLint/Prettier and diff checks passed. The first test typecheck exposed an ES2023-only toSorted call; it was replaced with copy+sort for the existing ES2022 target. Both failed and successful typecheck logs are retained. The unchanged R1 reserve/reopen host control is reused; no full suite/build was repeated.

Reproduce the targeted test with installed Node 22 and D: temp paths:

```powershell
$env:TMP = 'D:/CodexTemp'
$env:TEMP = 'D:/CodexTemp'
& 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe' --import ./node_modules/tsx/dist/loader.mjs --test core/src/job-source-task-wire.test.ts
```

No transport/API/Orchestrator/claim/requestHash/profile change was made. QA740 and its archive, approvals, generated code and metadata were untouched. No model, network, real credential, GUI or Native execution was used. This remains guidance for future newly compiled tasks; a future generated package still needs independent review and actual transport conformance.
