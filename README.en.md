# Personal Harness

A personal desktop development orchestrator based on PurpleFlow. Original copyright and license information is preserved in [NOTICE](NOTICE) and [LICENSE](LICENSE).

The Scenarios screen configures ordered stages, agent models, reasoning, instructions, skills and tools. Program stages run commands without a model. External stages accept revision-bound agent reports. Runs retain timing, attempts, results and artifacts, with a maximum of six attempts.

The default flow uses Astra 6.2 for planning, Sol 6.1 for implementation, stronger independent review and audit, and Terra 6.1 for visual acceptance. External sessions are launched by the orchestrator and clearly recorded as external reports. Background scheduling after application exit is outside the first release.

## Development

Requires Git, Node.js 22.18+ and npm. Install and authenticate your own agent CLI separately. Program stages do not require agent authentication.

```sh
git clone https://github.com/GoodGame563/purpleflow.git
cd purpleflow
git switch codex/harness-development
npm ci
npm run build
cd app
npx electron .
```

Run `npm run dev` from the root for development, `npm run check` for static and unit checks, and `npm run test:e2e` for Electron tests.

There is no bundled supplier account, balance, subscription, media generation service or remote telemetry. Existing supplier settings are disabled on load. User-configured compatible APIs remain separate from native CLI subscriptions. Updates and issue links point to [the personal repository](https://github.com/GoodGame563/purpleflow); use a source build until personal binary releases are published.

Data lives in Electron's `userData` directory. `PURPLEFLOW_USER_DATA` overrides it. Internal package names and this environment prefix remain compatible with existing projects and history.

[Русский](README.md) · [Architecture](ARCHITECTURE.md)
