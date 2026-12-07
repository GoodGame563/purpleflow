# ACCEPT-09: formal filtering of retained vacancies

07.12.2026. Author checks PASS; independent SOURCE review pending. This is a leaf implementation, not whole-09 acceptance, live-provider acceptance or Terra visual acceptance. The acceptance registry is unchanged.

Base: `383a106df57c980fa651b9b087e394bb9619580f`. Plan: `dcb3df1`. Code freeze: `0ac86d04e370406f22e09ed513ab56b7f38734dd`, branch `codex/accept09-filter-ui`, existing checkout `D:/CodexWorktrees/accept04-astra-source-b347a63`.

## Delivered behavior

The real `JobSearchScreen` search tab now mounts `FilterPanel`. The owner explicitly selects a saved profile ID/version. The panel applies only its structured constraints to retained vacancies, shows pass/reject/unknown totals and reasons, keeps unknown rows visible and offers a checkbox to inspect rejected rows. Detail shows the exact source/account/vacancy ID/version and saved content. The panel has no API or mutation callback.

The existing `filterJobVacancy` body was extracted unchanged to `core/src/jobs/vacancy-filter.ts`; the backend modelbridge retains its original export as a re-export of that same function. The supported fields/operators and missing-field behavior are unchanged. Notes/preferences and the profile editor's unsaved structured changes are not filter inputs. No generated analysis, history, usage measurement, import or model call is created by filtering.

Selection resolves against the current saved arrays by full reference. A newer retained version does not replace the chosen version. If the chosen version disappears, the panel asks for an explicit new selection. Project changes reset the local selections. Existing source availability is displayed; an unavailable retained-data reader does not appear as a successful zero-result filter.

## Validation

All commands used the installed Node `C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe`, the existing dependency cache, and D: temporary paths. No install or shared cache write was performed.

| Check | Result and scope |
| --- | --- |
| Existing `core/src/job-search-modelbridge.test.ts` plus new `core/src/jobs/vacancy-filter.test.ts` | 11/11 PASS. Existing eight synthetic modelbridge cases reused; three pure/export cases cover the compatibility export, all existing field/operator combinations, missing fields, nonmandatory notes/preferences, input preservation and rejection precedence. No real model was called. |
| Exact extraction comparison | PASS: function body/comment equals `git show 383a106:core/src/services/job-search-modelbridge.ts` from its existing filter marker, without changing rules/reasons. |
| `app/.../job-search/filter-screen.test.ts` | 1 actual ReactDOM control PASS, with the entire real screen, profile editor and new panel bundled together. No component/hook stubs. The small XML DOM provides host nodes; committed React props invoke events under `act`. It is not a browser layout or Electron test. |
| React control details | Initially unselected; saved profile/version choice; unknown visible; rejected disclosure and reason; unsaved constraint/notes/preferences edits do not change results; saved v2 explicitly selectable while v1 remains selected; exact account/version selection; newer coexisting vacancy does not replace v1; removed version requires reselect; soft-only saved profile passes all; unavailable reader suppresses totals; project reset and no-profile state. |
| Model/write boundary | React control records 10 workspace GETs from initial open, explicit refreshes and project change; **0 mutation/model commands**. Filtering has no port that can invoke the model. The real model and native execution were not used. |
| Browser build | esbuild browser platform bundles the real screen and pure filter successfully; modelbridge is absent from bundle inputs and `node:` imports are absent from output. React packages are external for the control to use the installed actual React runtime. |
| Types | Core `tsconfig.json --noEmit`, app `tsconfig.web.json --noEmit`, app `tsconfig.test.json --noEmit`: exit 0. |
| Lint/format/diff | Scoped ESLint, Prettier and `git diff --check`: exit 0. The first lint pass reported two test-only style errors, corrected before freeze. |

Reproduce the scoped behavioral checks from the checkout:

```powershell
$env:TMP = 'D:/CodexTemp'
$env:TEMP = 'D:/CodexTemp'
& 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe' --import ./node_modules/tsx/dist/loader.mjs --test core/src/jobs/vacancy-filter.test.ts core/src/job-search-modelbridge.test.ts
& 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe' --import ./node_modules/tsx/dist/loader.mjs --test app/src/renderer/src/screens/job-search/filter-screen.test.ts
```

Logs for the final React control, renderer/test types and lint/format: `D:/codex-evidence/accept09-sol-filter-ui/`. The core 11/11 and core typecheck results are also recorded in the author tool outputs. The committed tests are the reproducible source of assertions.

## Limits and handoff

The new panel presents formal selection on retained data. It does not change model-analysis selection, application permissions or the provider's source-side query. It does not delete rejected vacancies or imply that passing rules authorizes an application. No shared API/Orchestrator/IPC/model DTO, live provider, native fixture pin or acceptance status was changed. No GUI screenshot/layout or live HH/mail/send check was run. Root coordinates independent SOURCE and the existing final GUI/audit gates for whole 09.
