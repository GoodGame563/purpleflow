# Personal Harness Implementation Plan

> **For agentic workers:** Execute the scoped tasks below in separate worktrees using the already authorised project agent process. Additional workflow skills are not installed or required by the user.

**Goal:** Удалить зависимость персонального Harness от сервисов исходного поставщика.

**Architecture:** Удаляем ненужные вертикальные функции целиком. IPC-совместимость старой истории сохраняется только через локальные ответы без удалённого исполнения. Данные проектов и собственные CLI продолжают использовать существующее ядро.

**Tech Stack:** TypeScript, Electron, React, Node 22, npm workspaces.

**Spec:** `docs/specs/personal-only.md`.

## Global Constraints

- Сохранить MIT-уведомление в LICENSE/NOTICE.
- Не переносить секреты, не менять глобальные пользовательские конфиги CLI.
- Каждая завершённая часть получает отдельный проверенный Git-коммит.
- Удалённые функции нельзя вернуть переменными окружения или старым settings.json.

### Task 1: Backend

Files and interfaces: BACKEND ownership and compatibility fields defined in the spec.

- [ ] Read provider/account/media/settings, preload IPC consumers and core agent environment construction.
- [ ] Remove account/media network implementations and telemetry; use local unsupported results where compatibility demands them. Remove automatic supplier catalogs and proxy defaults.
- [ ] Add regression coverage for stale supplier settings and agent environments: no supplier endpoint or secret passed to a child; explicit custom proxy remains usable.
- [ ] Run workspace typechecks/tests; inspect diff and commit `refactor: remove supplier services from personal runtime`.

### Task 2: Desktop UI

Files: `app/src/renderer/**`; consumes compatibility fields from Task 1 but never exposes account or supplier media actions.

- [ ] Remove account/balance/trial components, imports, account navigation and image-generation offers.
- [ ] Keep native CLI model selection and onboarding with tools/models/app settings.
- [ ] Verify renderer contains no retired supplier strings with the `npm run test:personal` repository guard; typecheck, inspect diff and commit.

### Task 3: Installer

Files: `installer/**`; preserve dependency installation and own repository release downloads.

- [ ] Remove account and provider connection UI/IPC/implementation/tests.
- [ ] Set release repository to `GoodGame563/purpleflow` and appId to `dev.goodgame563.harness`; update and test Windows registration GUID against that appId.
- [ ] Verify installer does not read or write provider configuration in agent/editor profiles; run its tests/typecheck and commit.

### Task 4: Integration and acceptance

Files: manifests/lockfile, app packaging, scripts, workflows, README/guide/architecture and stale historical documents.

- [ ] Change package author/homepage, own releases/issues, appId and workflows; remove unused telemetry package from lockfile.
- [ ] Replace current product docs and remove stale supplier-only docs; preserve legal attribution. Scan every tracked text file for supplier names/domains and classify every remaining hit.
- [ ] Run Node 22 `npm run check` and `npm run build`; run Electron scenario smoke plus fresh and migrated profile UI acceptance.
- [ ] Have stronger-model review and independent audit check exact integrated SHA against each spec criterion, repair failures within six cycles, commit each logical fix and deliver.
