# ACCEPT-09: public filter form and existing schedule draft

This delta composes the SOURCE-reviewed source-read command (`ef19520`, documentation endpoint `31ffcb45`) with the existing installed-adapter host and retained job-search navigation. The source-run foundation `ee18c77` is an ancestor; its five reviewed fixes are unchanged. Coding-task host composition remains separately saved WIP.

## Behavior

- An explicitly selected source read opens a retained filter editor. It uses `SchemaForm` and the existing two `JobSearchApi` methods. Profile/document editors remain mounted; disappearing project IDs still require a new explicit selection.
- Schema and draft preparation do not save, grant, start, import or qualify. Public filters cannot contain cursor, `firstPageOfPass`, claim or proof fields. The host resolves the registered project, source selection, package descriptor, operation, input and permission pins.
- A synchronous private lease captures actual registered membership/access generations and verifies physical member identities. The reviewed command checks that lease at dispatch and publication.
- The owner separately prepares and saves a draft. Saving replaces the current Harness workflow only after an explicit confirmation, then opens the existing Harness/Schedules interface. Start and permissions remain separate owner steps. Pinned job workflow saves also recheck source/connection pins and the captured project lease after asynchronous project resolution, immediately before writing config/trust.
- The initial composition test found a real mismatch: the reviewed leaf's public graph whitelist rejected existing declared `adapterCall` and `pageImport.job`, and the public-input JSON rule also rejected host-created `firstPageOfPass`. The failure was safe unavailable with no operation issued. The new projection admits only those declared nested fields; existing exact binding/job/qualification validators and closed rule metadata remain mandatory. Public input/schema retain the reserved-field prohibition.

## Scoped evidence

- `job-search-source-read.test.ts`: reviewed publication controls plus a full registered binding/job-pin positive, nested binding/job/rule/qualification/source extension negatives, and rejection of public `firstPageOfPass` before the port.
- `job-source-read-authority.test.ts`: real registered Git project, access-generation change, close and physical replacement; final workflow-save guard refuses before config/trust writes.
- `job-source-read-draft.test.ts`: public schema versus host input, source pins, immutable input and unsupported credential-shaped fields.
- Real Core API control, using the pinned external F9 v1.0.1 package (`24a3ca5cfea1126b0d3957c7eb4e6ad9c78c9f5049a83a96473b0a0fa909a952`): all three operations—search, recruiter messages and mail—returned public schemas and real pinned drafts; public cursor was refused. No workflow existed before explicit Save. Save wrote the existing workflow; an access-generation change invalidated a later save without changing its bytes. Adapter operation history stayed empty, with zero execute/model/network calls. No preflight was requested.
- External evidence: `D:/codex-evidence/accept09-read-draft-host/source-read.mts`, `result.json`, `run.log`. The initial failed composition is retained as `r1-composition-failure.log`; its separate synthetic profile was not reused.
- Scoped log: `D:/CodexTemp/accept09-read-gui-host-r2.log`. Core test TypeScript, renderer TypeScript, selected ESLint, Prettier and diff checks passed.

This is preparation/Save evidence, not actual scheduled page execution, GUI visual acceptance, live account qualification, application delivery, completed coding-package generation or final ACCEPT-09 acceptance. Independent SOURCE and integrated GUI checks are still required.
