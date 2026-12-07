import type { CiLookup, CiResult, CiRun, CiState, CiTarget } from './model/ci.js';

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : null;
}

/** GitHub IDs can arrive as JSON numbers or strings. Never stringify an unsafe number. */
function positiveDecimal(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? value : null;
}

function isOid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function trustedRef(value: unknown): { name: string } | null {
  if (typeof value !== 'string') return null;
  const match = /^refs\/(?:heads|tags)\/(.+)$/.exec(value);
  return match && match[1].length > 0 ? { name: match[1] } : null;
}

function validTarget(target: unknown): target is CiTarget {
  const value = record(target);
  if (!value) return false;
  return (
    value.provider === 'github' &&
    value.host === 'github.com' &&
    typeof value.remoteProjectId === 'string' &&
    positiveDecimal(value.remoteProjectId) === value.remoteProjectId &&
    typeof value.workflowId === 'string' &&
    positiveDecimal(value.workflowId) === value.workflowId &&
    trustedRef(value.ref) !== null &&
    isOid(value.sha) &&
    typeof value.event === 'string' &&
    value.event.length > 0
  );
}

function sameTarget(left: CiTarget, right: CiTarget): boolean {
  return (
    left.provider === right.provider &&
    left.host === right.host &&
    left.remoteProjectId === right.remoteProjectId &&
    left.workflowId === right.workflowId &&
    left.ref === right.ref &&
    left.sha === right.sha &&
    left.event === right.event
  );
}

/** A successful dispatch response is a receipt only; it is not CI evidence. */
export function parseDispatchReceipt(status: number, body: unknown): CiLookup {
  if (status !== 200) return { kind: 'unknown', reason: 'GitHub dispatch response did not confirm acceptance' };
  const id = positiveDecimal(record(body)?.workflow_run_id);
  return id ? { kind: 'receipt', id } : { kind: 'unknown', reason: 'GitHub dispatch response has no valid workflow run ID' };
}

/**
 * Parse the provider's raw run identity. `dispatchRef` must be the exact branch/tag ref
 * retained from trusted dispatch context; `head_branch` supplies its actual name.
 */
export function parseGitHubRun(expected: CiRun, dispatchRef: string, raw: unknown): CiRun | null {
  const expectedValue = record(expected);
  if (!expectedValue || !validTarget(expectedValue.target)) return null;
  const target = expectedValue.target;
  const expectedId = positiveDecimal(expectedValue.id);
  const expectedAttempt = positiveDecimal(expectedValue.attempt);
  if (!expectedId || !expectedAttempt || dispatchRef !== target.ref) return null;
  const ref = trustedRef(dispatchRef);
  const value = record(raw);
  const repository = record(value?.repository);
  const headRepository = record(value?.head_repository);
  if (!ref || !value || !repository || !headRepository) return null;

  const id = positiveDecimal(value.id);
  const attempt = positiveDecimal(value.run_attempt);
  const repositoryId = positiveDecimal(repository.id);
  const headRepositoryId = positiveDecimal(headRepository.id);
  const workflowId = positiveDecimal(value.workflow_id);
  if (
    !id ||
    !attempt ||
    id !== expectedId ||
    attempt !== expectedAttempt ||
    repositoryId !== target.remoteProjectId ||
    headRepositoryId !== target.remoteProjectId ||
    workflowId !== target.workflowId ||
    value.event !== target.event ||
    value.head_branch !== ref.name ||
    value.head_sha !== target.sha ||
    !isOid(value.head_sha)
  )
    return null;

  // Every identity field above came from raw provider data or the retained dispatch ref.
  return { target, id, attempt };
}

function workflowState(run: RecordValue): CiState | null {
  if (run.status === 'queued' || run.status === 'requested' || run.status === 'waiting' || run.status === 'pending') return 'queued';
  if (run.status === 'in_progress') return 'running';
  if (run.status !== 'completed') return null;
  if (run.conclusion === 'success') return 'passed';
  if (run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'action_required') return 'failed';
  if (run.conclusion === 'cancelled' || run.conclusion === 'canceled') return 'canceled';
  if (run.conclusion === 'neutral' || run.conclusion === 'skipped' || run.conclusion === 'stale') return 'failed';
  return null;
}

function matchesCheckout(value: unknown, expectedSha: string): value is { source: 'verified-checkout'; sha: string } {
  const checkout = record(value);
  return checkout?.source === 'verified-checkout' && isOid(checkout.sha) && checkout.sha === expectedSha;
}

/**
 * Build a result only from the raw run, every fully read jobs page, and explicit checkout
 * evidence. `pagesComplete` is supplied by the future transport after it validates every
 * page link and reaches the end of pagination.
 */
export function parseGitHubResult(
  expected: CiRun,
  dispatchRef: string,
  rawRun: unknown,
  rawJobEvidence: unknown,
  checkoutEvidence: unknown,
  requiredJobs: readonly string[],
  pagesComplete: boolean,
): CiResult | null {
  const target = expected.target;
  const run = parseGitHubRun(expected, dispatchRef, rawRun);
  const rawRunRecord = record(rawRun);
  const jobEvidence = record(rawJobEvidence);
  const state = rawRunRecord ? workflowState(rawRunRecord) : null;
  if (
    !run ||
    !state ||
    !jobEvidence ||
    jobEvidence.source !== 'workflow-run-attempt-jobs' ||
    positiveDecimal(jobEvidence.runId) !== run.id ||
    positiveDecimal(jobEvidence.attempt) !== run.attempt ||
    !Array.isArray(jobEvidence.pages) ||
    jobEvidence.pages.length === 0 ||
    !pagesComplete ||
    !matchesCheckout(checkoutEvidence, target.sha)
  )
    return null;
  if (requiredJobs.length === 0 || requiredJobs.some((name) => typeof name !== 'string' || name.trim() === '')) return null;
  if (new Set(requiredJobs).size !== requiredJobs.length) return null;

  const seenIds = new Set<string>();
  const names = new Map<string, number>();
  const passedJobs = new Set<string>();
  let declaredTotal: number | undefined;
  for (const rawPage of jobEvidence.pages) {
    const page = record(rawPage);
    if (
      !page ||
      !Object.hasOwn(page, 'total_count') ||
      typeof page.total_count !== 'number' ||
      !Number.isSafeInteger(page.total_count) ||
      page.total_count < 0 ||
      !Array.isArray(page.jobs)
    )
      return null;
    if (declaredTotal === undefined) declaredTotal = page.total_count;
    else if (page.total_count !== declaredTotal) return null;
    for (const rawJob of page.jobs) {
      const job = record(rawJob);
      if (!job) return null;
      const id = positiveDecimal(job.id);
      const runId = positiveDecimal(job.run_id);
      if (
        !id ||
        seenIds.has(id) ||
        runId !== run.id ||
        (Object.hasOwn(job, 'run_attempt') && (typeof job.run_attempt !== 'number' || positiveDecimal(job.run_attempt) !== run.attempt)) ||
        job.head_sha !== target.sha ||
        !isOid(job.head_sha) ||
        typeof job.name !== 'string' ||
        job.name.length === 0 ||
        typeof job.status !== 'string' ||
        typeof job.conclusion !== 'string'
      )
        return null;
      seenIds.add(id);
      names.set(job.name, (names.get(job.name) ?? 0) + 1);
      if (job.status === 'completed' && job.conclusion === 'success') passedJobs.add(job.name);
    }
  }
  if (declaredTotal !== seenIds.size) return null;

  // A repeated required name is ambiguous even if one of its jobs succeeded.
  if (requiredJobs.some((name) => names.get(name) !== 1)) return null;
  for (const name of requiredJobs) if (passedJobs.has(name) && state !== 'passed') passedJobs.delete(name);
  if (state === 'passed' && requiredJobs.some((name) => !passedJobs.has(name))) return null;

  return {
    run,
    state,
    testedSha: checkoutEvidence.sha,
    passedJobs: [...passedJobs].sort(),
    complete: true,
  };
}

/** True only when a complete successful result is for this exact remote attempt and target. */
export function confirms(expected: CiRun, required: readonly string[], actual: CiResult): boolean {
  const expectedValue = record(expected);
  const actualValue = record(actual);
  const expectedRun = expectedValue;
  const actualRun = record(actualValue?.run);
  const actualTarget = record(actualRun?.target);
  const passedJobs = actualValue?.passedJobs;
  if (
    !expectedRun ||
    !actualValue ||
    !validTarget(expectedRun.target) ||
    !actualRun ||
    !actualTarget ||
    !Array.isArray(required) ||
    !Array.isArray(passedJobs)
  )
    return false;
  if (
    !validTarget(actualTarget) ||
    !sameTarget(expectedRun.target, actualRun.target as CiTarget) ||
    expectedRun.id !== actualRun.id ||
    expectedRun.attempt !== actualRun.attempt ||
    !positiveDecimal(expectedRun.id) ||
    !positiveDecimal(expectedRun.attempt) ||
    actualValue.state !== 'passed' ||
    actualValue.complete !== true ||
    actualValue.testedSha !== expectedRun.target.sha ||
    !isOid(actualValue.testedSha) ||
    required.length === 0 ||
    required.some((name) => typeof name !== 'string' || name.trim() === '') ||
    new Set(required).size !== required.length ||
    passedJobs.length === 0 ||
    passedJobs.some((name) => typeof name !== 'string') ||
    new Set(passedJobs).size !== passedJobs.length
  )
    return false;
  return required.every((name) => passedJobs.includes(name));
}
