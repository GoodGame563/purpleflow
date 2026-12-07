# Personal Harness

A local desktop application for managing AI agents, scripts and personal automations. One interface for **software development, job search and investments**, built on PurpleFlow.

> The personal Harness delivery is merged into `main`. Stages 01–06 are accepted within their agreed scope: 72 of 180 items and 6 of 19 stages. Work on 09/11/17 is incomplete; code presence does not imply acceptance. Development is paused. [Status and limitations](docs/reports/owner-pause-2026-12-07.md).

Harness divides a task into stages, assigns executors, runs checks and records results. Programs handle routine work through CLI, API or MCP connections. Models handle analysis, planning and code generation where needed.

## Available foundation

- **Code projects:** desktop views for Git repositories, branches, changes and history, with existing GitHub and GitLab integrations.
- **Configurable stages:** executor, model, reasoning level, instructions, skills and tools in the Scenarios screen. Program stages run commands without calling a model.
- **Development workflow:** planning, implementation, automated checks, review, visual acceptance and audit. External agents submit reports tied to an author and a specific code revision.
- **External operations and recovery:** a saved key links dispatch and result reconciliation after a lost reply. Uncertain outcomes remain explicitly unknown; tested with controlled local adapters.
- **Observability:** saved runs, attempts, available measurements, check results and artifacts. Full stage 11 acceptance remains open, including a known timing-completeness defect in root and retry stages.

Stage profiles preserve requested settings. Strict Codex skill/tool enforcement, read isolation outside a project and Windows-login startup qualification are deferred to [stage 19](docs/specs/stage-19-refinements.md).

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

See the [acceptance registry](docs/reports/acceptance-progress.json) and [current delivery journal](docs/reports/parallel-delivery-checkpoint-2026-12-07.md) for acceptance and verification status. The [first release](docs/specs/first-release.md) defines the initial working scope; the [product specification](docs/specs/harness-v1.md) and [decisions](docs/specs/decisions.md) define the broader target.

## Project development

The project follows Spec Driven Development: requirements, scoped plans, implementation, checks, independent review, audit and integration. Each code-writing agent uses a separate branch/worktree. Terra 6.1 handles visual acceptance.

Current assignments: Luna 6 writes code, Sol 6.1 performs independent review, Astra 6.2 handles preparation and a separate final audit, and Terra 6.1 handles visual acceptance. User-workflow models are configured separately. Development has no fixed iteration cap; stalled work requires revising the approach. User-workflow graph finiteness is checked separately. Neither the role change nor this merge resumes paused development.

## Run from source

Requires Git, **Node.js 22.18+** and npm. Install and authenticate a supported agent CLI (`codex`, `claude`, `opencode` or `agy`) separately for agent tasks. Program stages do not require agent authentication. Windows is the current validation environment; WSL2 and containers are allowed, with individual isolation modes subject to acceptance.

```sh
git clone --branch main https://github.com/GoodGame563/purpleflow.git
cd purpleflow
npm ci
npm run build
cd app
npx electron .
```

These commands build the current main branch. It contains accepted components and incomplete modules; consult the registry for their status. Uncommitted changes in isolated worktrees are excluded from this merge.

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
- [Specification](docs/specs/harness-v1.md), [decisions](docs/specs/decisions.md) and [delivery slices](docs/specs/delivery-slices.md).
- [Development process](docs/specs/development-process.md) and [delivery journal](docs/reports/full-delivery-progress.md).
- [Русский](README.md).

A personal project at [GoodGame563/purpleflow](https://github.com/GoodGame563/purpleflow), based on PurpleFlow. MIT licensing and copyright attribution are preserved in [LICENSE](LICENSE) and [NOTICE](NOTICE).
