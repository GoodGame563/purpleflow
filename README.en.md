# Personal Harness

A local desktop application for managing AI agents, scripts and personal automations. One interface for **software development, job search and investments**, built on PurpleFlow.

> This README describes the personal Harness version. `main` still contains the original codebase; the first version is on `codex/harness-development`, with further integration on `codex/harness-delivery-recovery`. The launch commands below select the personal version branch.

Harness divides a task into stages, assigns executors, runs checks and records results. Programs handle routine work through CLI, API or MCP connections. Models handle analysis, planning and code generation where needed.

## Available foundation

- **Code projects:** desktop views for Git repositories, branches, changes and history, with existing GitHub and GitLab integrations.
- **Configurable stages:** executor, model, reasoning level, instructions, skills and tools in the Scenarios screen. Program stages run commands without calling a model.
- **Development workflow:** planning, implementation, automated checks, review, visual acceptance and audit. External agents submit reports tied to an author and a specific code revision.
- **Observability:** saved runs, attempts, stage timing, check results and artifacts.

## Target capabilities

The full product is under development. The following capabilities belong to the agreed scope. A tested library does not mean its complete GUI workflow is ready.

| Area                 | Target behavior                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Software development | Separate Git project directories, agent branches/worktrees, push, PR/MR, CI and merge with configurable permissions. GitHub Actions is the first CI integration.                                                    |
| Workflow editor      | A visual graph with parallel stages, conditional transitions and bounded rework loops. Models, instruction documents, skills and tools are selected per stage.                                                      |
| Agent memory         | New chats see only their own memory. Other sources require explicit access; another chat's memory is read within granted permissions. A curator model selected in the GUI approves shared lessons.                  |
| Website automation   | Provide a URL and task in the GUI, generate a verifiable adapter and reuse it as a program. Login or CAPTCHA steps hand control to the user before resuming.                                                        |
| Job search           | hh.ru first: vacancies, recruiter messages, action queues, applications and correspondence within granted permissions. Scripts handle recurring collection.                                                         |
| Email                | Connect a personal mailbox, import messages, apply classification rules and combine them with recruiter messages in one queue.                                                                                      |
| Investments          | T-Invest through MCP, operation history, positions, fees and portfolio performance with traceable inputs. Order placement and cancellation use separate permissions and account, instrument and amount constraints. |
| Background execution | Schedules, continued work after closing the window, recovery after Windows login, incremental catch-up and requests for user participation.                                                                         |
| Access control       | Separate permissions for files, memory, tools and external actions. Agreed action categories offer Forbidden, Ask or Automatic modes in the GUI.                                                                    |

See the [delivery journal](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/reports/full-delivery-progress.md) for implementation and acceptance status. The [first release](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/first-release.md) defines the initial working scope; the [product specification](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/harness-v1.md) and [decisions](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/decisions.md) define the broader target.

## Project development

The project follows Spec Driven Development: requirements, scoped plans, implementation, checks, independent review, audit and integration. Each code-writing agent uses a separate branch/worktree. Terra 6.1 handles visual acceptance.

Current assignments: Sol 6.1 for primary implementation, Luna 6 for small tasks with an agreed contract, and Astra 6.2 for preparation, review and a separate independent audit. Models in user workflows are configured separately. Rework loops have explicit limits; extra cycles require the owner's approval.

## Run from source

Requires Git, **Node.js 22.18+** and npm. Install and authenticate a supported agent CLI (`codex`, `claude`, `opencode` or `agy`) separately for agent tasks. Program stages do not require agent authentication. Windows is the current validation environment; WSL2 and containers are allowed, with individual isolation modes subject to acceptance.

```sh
git clone --branch codex/harness-development https://github.com/GoodGame563/purpleflow.git
cd purpleflow
npm ci
npm run build
cd app
npx electron .
```

New components are integrated on `codex/harness-delivery-recovery`; consult the delivery journal for its current status. The command above checks out the first-version branch.

Run these commands from the repository root:

| Command            | Purpose                                         |
| ------------------ | ----------------------------------------------- |
| `npm run dev`      | Develop with application window updates.        |
| `npm run check`    | Type checks, lint, formatting checks and tests. |
| `npm run build`    | Build the core, application and installer.      |
| `npm run test:e2e` | Run Electron end-to-end tests.                  |

## Data and connections

Settings and history are stored locally in Electron's `userData` directory. `PURPLEFLOW_USER_DATA` selects a separate profile path. This prefix and internal npm package names remain for data compatibility.

Agent connections use the user's CLI authentication or an explicitly configured compatible API. Keep keys and passwords out of Git. Connecting a service and authorizing actions that change its state are separate settings.

## Documentation and license

- [Guide](docs/guide.md) and [architecture](ARCHITECTURE.md).
- [Specification](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/harness-v1.md), [decisions](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/decisions.md) and [delivery slices](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/delivery-slices.md).
- [Development process](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/specs/development-process.md) and [delivery journal](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/docs/reports/full-delivery-progress.md).
- [Русский](README.md).

A personal project at [GoodGame563/purpleflow](https://github.com/GoodGame563/purpleflow), based on PurpleFlow. MIT licensing and copyright attribution are preserved in [LICENSE](LICENSE) and [NOTICE](https://github.com/GoodGame563/purpleflow/blob/codex/harness-development/NOTICE).
