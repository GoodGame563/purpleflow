# Development roles and dependency cache Implementation Plan

> **For agentic workers:** Follow the repository development process. In this side conversation sub-agents are prohibited; implement locally, preserve the main checkout and leave independent review for handoff.

**Goal:** Record Sol/Astra/Luna assignments and provision isolated worktrees from a verified local dependency cache without downloads.

**Architecture:** Key snapshots by lockfile, workspace manifests, platform, architecture, exact Node and ABI. Seed regular dependency files only, validate installed versions and Electron, publish atomically. Attach package junctions and local bin shims with fresh workspace links; refuse existing node_modules. Copy mode is available for tools that write dependency files.

**Tech Stack:** Node 22, standard library filesystem/crypto, Windows junctions, node:test.

**Spec:** User decision 03.12.2026; AGENTS.md; docs/specs/development-process.md.

## Global Constraints

- Separate branch/worktree. Do not edit the main checkout, original OneDrive folder, running agents or their dependencies.
- No npm install, downloads, provider commands, credentials, profile copies or destructive cleanup.
- Cache and runtime manifests stay outside Git. Every completed logical change has its own commit.

### Task 1 — Roles

- [ ] Update AGENTS.md and process/decisions with Sol main, Astra review, Luna small; retain independent preparation/audit and Terra.
- [ ] Inspect diff and commit documentation separately.

### Task 2 — Cache

- [ ] Add scripts/dependency-cache.mjs with seed/attach/verify/info commands, --project/--cache and optional --copy/--electron-from. Unknown options fail.
- [ ] Test distinct lock keys, package version validation, tampered snapshots, target refusal, fresh workspace links and Electron binaries using synthetic packages.
- [ ] Seed current AA43 lock from an existing install with Electron, and mail lock 88564 using the same verified Electron version.
- [ ] Attach the common snapshot into this isolated worktree; verify package versions and module resolution, own workspace realpaths and Electron executable path. No scripts or providers execute during seed/attach.
- [ ] Run node --test scripts/dependency-cache.test.mjs, ESLint and Prettier for new code; inspect diff and commit.
- [ ] Deliver commands, cache receipts and exact commits. Main-thread adoption and independent review remain explicit follow-up, not implied by this side conversation.
