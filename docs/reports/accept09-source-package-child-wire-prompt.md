# ACCEPT-09: source-package task describes actual child stdin

07.12.2026. Author checks PASS; independent SOURCE pending. This change improves future coding-task instructions; it does not certify generated packages or close ACCEPT-09.

Base/docs endpoint: `07abc7e126ed24c78f8cf60d482f622bfe9ad472`. Code freeze: `d29514261c107686d619acd09de892edb85b4d63`, branch `codex/accept09-source-wire-prompt`, existing D: checkout. Sol 05 explicitly leased only the existing `JobSourceTasks.input` prompt and scoped tests; its current shared work does not change this protocol.

## Gap and change

Root's actual coding QA found a generated adapter requiring `connectionId` in child stdin after reading the private host `AdapterRequest` type. Its manually augmented fixture passed despite differing from transport output. This author did not run or modify that QA task, its archive/profile, code, approvals or metadata.

Read-only inspection confirmed that the existing source-package prompt described manifest/page contracts but omitted the child wire. The actual `core/src/adapters/transport.ts` serializer constructs eight fields: `protocol`, `method`, `key`, `operation`, `destination`, `config`, `input`, `secrets`; it conditionally adds `externalId` and `facts`. `connectionId` is validated/used internally by the host and is not serialized. `docs/specs/program-adapters.md`, the source-task host/R1 contracts and the unchanged transport were consulted before editing.

Five lines were added to that same prompt:

- An explicit JSON example containing the complete required top-level wire and a separate example of its two optional fields.
- Methods `preflight`, `execute` and declared `status`; schema-controlled config/input and secret names from `operation.secrets[method]`. No real values, credentials or secret references are supplied.
- The distinction between internal `AdapterRequest.connectionId` and child stdin; no private host context may be inserted into the top-level wire.
- Conformance on actual serialized child input, including absent optional fields and a negative extra-private-field case. A fixture augmented with a private host field must not count as a valid transport-conformance PASS.

No serializer, transport, API, Orchestrator, claim/requestHash, run or profile code changed. Already assigned tasks remain on lookup/held paths with their original stored instructions. Only a future newly claimed task compiles the updated prompt. This does not rewrite or repair run `74050b1f-6348-476e-afe8-534c9da0593a`.

## Validation

New committed control: `core/src/job-source-task-wire.test.ts`. It compiles the actual existing prompt builder without starting a run, then loads the real transport source with only its process-launch boundary substituted. Real package verification, request schema checks, canonical serialization and reply validation still execute. A local installed synthetic fixture is used; its native process/Node child is not launched. The test-local owner metadata is not evidence of Native execution or qualification.

- RED before the prompt change: exit 1, missing `Child stdin protocol=1` description.
- GREEN: 1/1 test, covering **12 serialized requests** — three methods times absent/externalId/facts/both optional-field combinations. The actual wire conforms to the prompt's required/optional key sets. The private connection ID and its value are absent. Adding a top-level `connectionId` fails the declared wire-conformance check; the test does not hand the full private `AdapterRequest` to an adapter and call that conformance.
- Existing `owner source command reserves one coding RunFile in existing pipeline and reopens without another start`: 1/1 PASS, including zero model calls. No unchanged full suite was repeated.
- Core and core-test TypeScript, scoped ESLint/Prettier, staged diff-check: exit 0.

Logs: `D:/codex-evidence/accept09-sol-source-wire-prompt/` (`red.log`, `green.log`, `host-prepare.log`, `core-types.log`, `test-types.log`, `lint-format.log`). Installed Node 22 and existing D: dependencies/temp paths were reused. No new install, worktree, runtime, network or model call was needed.

Reproduce the targeted control from this checkout:

```powershell
$env:TMP = 'D:/CodexTemp'
$env:TEMP = 'D:/CodexTemp'
& 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe' --import ./node_modules/tsx/dist/loader.mjs --test core/src/job-source-task-wire.test.ts
```

The prompt is an instruction, not a new enforcement layer or proof that a future model follows it. Generated packages still require independent review and actual transport-conformance checks. No extra paid QA/model replay, GUI acceptance, Native qualification or live-service acceptance is claimed here.
