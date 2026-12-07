# ACCEPT-17 private assigned run and package proof

This separate delta starts at common09 checkpoint `fd321794d94ec591a1a0a9082d48f44f725e75aa`, including Root080/terminal4949. It extends the existing job coding task path for the first **create-only** site host. It does not connect site API/UI, certify coding completion, register a package, resume browser execution or grant operations. The common09 MCP branch and H11 build remain independent.

The exact private interfaces for the site host are:

```ts
// model/source-package-run.ts
type SourcePackageRunIdentity = JobSourceRunIdentity | SiteTaskIdentity;
interface SourcePackageRunStart { id: string; identity: SourcePackageRunIdentity }
// engine.ts — same private third argument, not public StartRunInput
start(kernel: Kernel, input: StartRunInput, assigned?: SourcePackageRunStart): Promise<string>;
// services/job-source-run.ts
parseSourcePackageRunIdentity(value: unknown): SourcePackageRunIdentity;
parseSourcePackageRunStart(value: unknown): SourcePackageRunStart;
sameSourcePackageRun(run: RunFile, assigned: SourcePackageRunStart, projectPath: string): boolean;
sourcePackageProjectAuthority(projects: ProjectMembersService, projectId: string): {root:string;authorityHash:string};
// services/job-source-package-check.ts — existing physical capture, existing check format
assignedPackageDirectory(identity: SourcePackageRunIdentity): string;
captureSourcePackageCheck(run: RunFile, command: string): JobSourcePackageCheck | null;
// services/source-package-commit.ts
readCommittedSourcePackage(kernel: Kernel, run: RunFile, assertCurrent: () => void): Promise<CommittedSourcePackage | null>;
```

`CommittedSourcePackage` contains `{gitSha,directory,manifest,files:[{path,bytes:Uint8Array}],check,evidenceHash}`. It supplies actual committed bytes for `checkSitePackage(claim.input,files)`; it is not a trusted test-success boolean. The caller must enforce the current claim, membership/access, authoritative profile RunFile and any required terminal/driver checks, and recheck them at publication. The existing Orchestrator site dispatch is not fabricated here: until the actual site host is composed, a site assignment through its missing production authority is refused.

V1 job parsing remains job-only. Generic engine/store/effect boundaries accept the strict tagged v2 site form. Initial-save, task/worktree constraints, original assigned ID, immutable metadata, missing profile/index and no fallback to worker copies retain the same existing behavior. The site directory equals the passed compiler's deterministic directory; its descriptor is `site-automation.json`, never `job-source.json`. No SQLite or runtime schema is added.

Physical capture retains original file-handle/parent/device/inode/nlink checks and SHA-1/SHA-256 Git blob hashes. Committed proof requires the latest overall successful pipeline and its exact successful test check; aggregate pre-commit/lint command text is permitted. Every declared file must match both its captured test blob and the immutable committed tree. Raw Buffer reads through the existing Git executable preserve binary files/BOMs. All proof reads use `--no-replace-objects --no-optional-locks`, no shell, a 10s per-command timeout, 1 MiB tree/256 KiB manifest/64 MiB total content limits. The evidence hash binds the assigned run/identity/project, exact test/check position, commit and check blobs. Job-specific descriptor semantics still run in JobSourceTasks; site semantics remain in the passed checker. Job readiness also retains its final full project and profile-record recheck; intermediate Git awaits use cheap current membership/access/physical directory/claim checks.

Validation uses local Git/SQLite/files and injected runners only. The existing source-run suite plus three new site controls passed 13/13; new cases cover actual queued engine assignment/reopen, job↔site substitution, owner-input forgery, malformed v2 history and revoked launch with 0 model calls. Existing job host controls passed 6/6 before proof extraction; its changed readiness control passed 1/1 after extraction. Raw-byte controls cover aggregate checks, non-UTF8 file bytes, post-test commit mutation, local Git replacement refs, late/async authority refusal and hardlink denial. Hand-written finished/check metadata in byte tests is a primitive test fixture, not real coding-completion proof. No model, Native owner, real adapter, account or browser call is made by this delta; no full build.

Logs: `D:/codex-evidence/accept09-common-a41-36-author/site-assigned-run.tap`, `site-assigned-job-host.tap`, `site-shared-git-byte.tap`, `site-shared-byte-final.tap`, `site-shared-git-job-final.tap`. Core production/test and app main types, scoped lint/format/diff checks are required before freeze. Independent SOURCE and actual site-host composition remain separate gates.

## SOURCE R1 and exact site subtree correction

Independent review of `a632d89` reproduced one P2 on both capture boundaries: an unlisted file inside the site directory disappeared from the captured/returned projection. Report: `D:/codex-evidence/accept17-shared-review-a632d89/source-review.md`, SHA-256 `EFFA979733B5E2B589980563CA848EECA4C2DB10F2585BFF0270B91EBF742D67`.

For v2 only, physical capture now walks the complete site subtree before and after the blob reads. It permits only declared regular single-link files and their required parent directories, with exact physical paths, at most 4096 entries and 64 path components. The directory/file identity and modification snapshot must remain equal. Git proof requires the complete committed subtree to contain exactly the expected regular blobs; extra files, symlinks and gitlinks cannot be discarded by projection. V1 keeps its existing manifest projection. Neither check claims an atomic filesystem snapshot or authorizes execution.

Both author negative controls first failed on the original code (`site-exact-tree-red.tap`, `site-physical-tree-red.tap`). The combined correction passes the unchanged byte/aggregate/replacement/authority case with added physical-extra, empty-directory, nested-positive and committed-extra file/symlink/gitlink controls (`site-exact-physical-tree-green.tap`). All logs are under the same evidence directory above. Fresh independent SOURCE remains required.
