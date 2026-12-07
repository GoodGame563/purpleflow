# ACCEPT-09: read composition RD-1/RD-2

This narrow delta fixes the two SOURCE findings on read GUI freeze `6988319`. It follows task composition `9996dc0` without changing that task scope; task review findings remain separate.

- **RD-1:** a returned registered binding is checked against the exact public schema and confirmed request. Only the single top-level host-created `firstPageOfPass: true` may be removed before comparing canonical input. Nested cursor/proof/claim, undeclared properties, changed query, wrong query type, string or false first-page flags are rejected. Closed graph/rule/qualification metadata checks remain intact.
- **RD-2:** pinned workflow Save uses existing `ProgramAdapters.backgroundProgram` resolution, including current operation input schema, read policy and package/pin validation. The source assertion also compares initial input against the same `jobReadActualInput` transformation used by the draft builder. This avoids separate interpretations of public filters versus host-owned fields. Final project/source checks still run immediately before config/trust writes.

Evidence:

- The original independent `public-projection.mjs` ran unchanged against this checkout and the retained real control graph: valid draft passed; all six negative variants were unavailable with no extra content published. Log: `D:/codex-evidence/accept09-read-draft-host/public-projection-r2.log`.
- Real Core API control returned valid public forms and pinned drafts for search, recruiter messages and mail. For each of those three projections, numeric query, undeclared note, nested cursor, string first-page flag and false first-page flag were refused by Save (15 refusals), preserving the existing config bytes. Explicit valid Save and late access-generation refusal remain passing. Evidence: `D:/codex-evidence/accept09-read-draft-host/result-r2.json`, `run-r2.log`, `source-read.mts`.
- The initial composition failure and pre-fix successful controls remain in their original files/profiles. They were not overwritten by this recheck.
- The 24 scoped read tests passed with the additional returned-input negatives; log `D:/CodexTemp/accept09-read-rd-fixes-r2.log`. Core test TypeScript and selected ESLint/Prettier/diff checks passed. No native execute, preflight, model invocation or external network request was issued.

Independent R2 SOURCE and integrated visual acceptance remain required. These controls do not establish scheduled page import, live qualification or whole ACCEPT-09 completion.
