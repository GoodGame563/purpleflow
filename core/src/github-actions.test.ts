import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CiResult, CiRun, CiTarget } from './model/ci.js';
import { confirms, parseDispatchReceipt, parseGitHubResult, parseGitHubRun } from './github-actions.js';

const sha = 'a'.repeat(40);
const target: CiTarget = {
  provider: 'github',
  host: 'github.com',
  remoteProjectId: '17',
  workflowId: '61',
  ref: 'refs/tags/check-a',
  sha,
  event: 'workflow_dispatch',
};
const run: CiRun = { target, id: '200', attempt: '1' };

function rawRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 200,
    run_attempt: 1,
    workflow_id: 61,
    event: 'workflow_dispatch',
    head_sha: sha,
    head_branch: 'check-a',
    status: 'completed',
    conclusion: 'success',
    repository: { id: 17 },
    head_repository: { id: 17 },
    ...overrides,
  };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 301,
    run_id: 200,
    name: 'unit',
    status: 'completed',
    conclusion: 'success',
    head_sha: sha,
    ...overrides,
  };
}

const checkout = { source: 'verified-checkout', sha };
const jobEvidence = (pages: unknown[], overrides: Record<string, unknown> = {}, pageCounts?: readonly unknown[]) => {
  const totalCount = pages.reduce<number>((count, page) => {
    const jobs = page && typeof page === 'object' ? (page as { jobs?: unknown }).jobs : undefined;
    return count + (Array.isArray(jobs) ? jobs.length : 0);
  }, 0);
  return {
    source: 'workflow-run-attempt-jobs',
    runId: '200',
    attempt: '1',
    pages: pages.map((page, index) => {
      if (!page || typeof page !== 'object' || Array.isArray(page)) return page;
      const count = pageCounts && index in pageCounts ? pageCounts[index] : totalCount;
      return { ...(page as Record<string, unknown>), total_count: count };
    }),
    ...overrides,
  };
};

test('confirms accepts only the exact complete run, SHA, and required successful jobs', () => {
  const result: CiResult = { run, testedSha: sha, state: 'passed', complete: true, passedJobs: ['unit'] };
  assert.equal(confirms(run, ['unit'], result), true);
  assert.equal(confirms(run, ['lint'], result), false);
  assert.equal(confirms(run, [], result), false);
  assert.equal(confirms(run, ['unit'], { ...result, complete: false }), false);
  assert.equal(confirms(run, ['unit'], { ...result, testedSha: 'b'.repeat(40) }), false);
  assert.equal(confirms(run, ['unit'], { ...result, passedJobs: [] }), false);
  assert.equal(confirms(run, ['unit'], { ...result, passedJobs: ['unit', 'unit'] }), false);
  assert.equal(confirms(run, ['unit'], null as unknown as CiResult), false);
  assert.equal(confirms(null as unknown as CiRun, ['unit'], result), false);
  for (const conclusion of ['skipped', 'neutral', 'cancelled', 'timed_out', 'unknown'])
    assert.equal(confirms(run, ['unit'], { ...result, state: conclusion } as unknown as CiResult), false);

  const identityChanges: CiRun[] = [
    { ...run, target: { ...target, provider: 'other' } },
    { ...run, target: { ...target, host: 'github.example' } },
    { ...run, target: { ...target, remoteProjectId: '18' } },
    { ...run, target: { ...target, workflowId: '62' } },
    { ...run, target: { ...target, ref: 'refs/heads/check-a' } },
    { ...run, target: { ...target, sha: 'b'.repeat(40) } },
    { ...run, target: { ...target, event: 'pull_request' } },
    { ...run, id: '201' },
    { ...run, attempt: '2' },
  ];
  for (const differentRun of identityChanges) assert.equal(confirms(run, ['unit'], { ...result, run: differentRun }), false);
});

test('dispatch response is only a receipt when GitHub returns HTTP 200 and a safe positive run ID', () => {
  assert.deepEqual(parseDispatchReceipt(200, { workflow_run_id: 200 }), { kind: 'receipt', id: '200' });
  assert.deepEqual(parseDispatchReceipt(200, { workflow_run_id: '200' }), { kind: 'receipt', id: '200' });
  for (const [status, body] of [
    [204, null],
    [200, null],
    [200, {}],
    [200, { workflow_run_id: 0 }],
    [200, { workflow_run_id: -1 }],
    [200, { workflow_run_id: 1.5 }],
    [200, { workflow_run_id: Number.MAX_SAFE_INTEGER + 1 }],
    [200, { workflow_run_id: '01' }],
    [200, { workflow_run_id: '1e3' }],
    [200, { workflow_run_id: {} }],
  ] as const)
    assert.equal(parseDispatchReceipt(status, body).kind, 'unknown');
});

test('workflow run uses actual raw identity before constructing CiRun', () => {
  assert.deepEqual(parseGitHubRun(run, target.ref, rawRun()), run);
  const badEvidence = [
    rawRun({ repository: undefined }),
    rawRun({ repository: { id: '17-fork' } }),
    rawRun({ repository: { id: 18 } }),
    rawRun({ head_repository: { id: 18 } }),
    rawRun({ head_repository: undefined }),
    rawRun({ workflow_id: undefined }),
    rawRun({ workflow_id: Number.MAX_SAFE_INTEGER + 1 }),
    rawRun({ id: undefined }),
    rawRun({ run_attempt: '1x' }),
    rawRun({ run_attempt: 2 }),
    rawRun({ event: undefined }),
    rawRun({ event: 'pull_request' }),
    rawRun({ head_sha: undefined }),
    rawRun({ head_sha: 'a'.repeat(39) }),
    rawRun({ head_sha: 'b'.repeat(40) }),
    rawRun({ head_branch: undefined }),
    rawRun({ head_branch: 'other' }),
  ];
  for (const evidence of badEvidence) assert.equal(parseGitHubRun(run, target.ref, evidence), null);
  assert.equal(parseGitHubRun(run, 'refs/heads/check-a', rawRun()), null);
});

test('result requires exact attempt jobs, unambiguous required names, explicit checkout SHA, and complete pagination', () => {
  const good = parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }]), checkout, ['unit'], true);
  assert.deepEqual(good, { run, state: 'passed', testedSha: sha, passedJobs: ['unit'], complete: true });
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job({ name: 'same' }), job({ id: 302, name: 'same' })] }]),
      checkout,
      ['same'],
      true,
    ),
    null,
  );
  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }], { attempt: '2' }), checkout, ['unit'], true),
    null,
  );
  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job({ run_id: 201 })] }]), checkout, ['unit'], true),
    null,
  );
  const skipped = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job({ conclusion: 'skipped' })] }]),
    checkout,
    ['unit'],
    true,
  );
  assert.equal(skipped === null || !confirms(run, ['unit'], skipped), true);
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job()] }]),
      { source: 'verified-checkout', sha: undefined },
      ['unit'],
      true,
    ),
    null,
  );
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job()] }]),
      { source: 'verified-checkout', sha: 'b'.repeat(40) },
      ['unit'],
      true,
    ),
    null,
  );
  assert.equal(parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }]), checkout, ['unit'], false), null);
  assert.equal(parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }, null]), checkout, ['unit'], true), null);
  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }], { runId: '201' }), checkout, ['unit'], true),
    null,
  );
  const neutral = parseGitHubResult(
    run,
    target.ref,
    rawRun({ conclusion: 'neutral' }),
    jobEvidence([{ jobs: [job()] }]),
    checkout,
    ['unit'],
    true,
  );
  assert.equal(neutral?.state, 'failed');
  assert.equal(neutral && confirms(run, ['unit'], neutral), false);
});

test('job evidence rejects a declared total_count larger than the fully read jobs list', () => {
  const valid = parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }], {}, [1]), checkout, ['unit'], true);
  assert.ok(valid);
  assert.equal(confirms(run, ['unit'], valid), true);

  const lostJob = parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }], {}, [2]), checkout, ['unit'], true);
  assert.equal(lostJob, null, 'the provider reports two jobs but only one distinct job was read');
});

test('job evidence rejects inconsistent total_count values across pages', () => {
  const valid = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job()] }, { jobs: [job({ id: 302, name: 'optional' })] }], {}, [2, 2]),
    checkout,
    ['unit'],
    true,
  );
  assert.ok(valid);
  assert.equal(confirms(run, ['unit'], valid), true);

  const inconsistent = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job()] }, { jobs: [job({ id: 302, name: 'optional' })] }], {}, [2, 3]),
    checkout,
    ['unit'],
    true,
  );
  assert.equal(inconsistent, null, 'both pages must report the same complete total');
});

test('job evidence counts all unique jobs across pages, including optional jobs and empty tails', () => {
  const extraJob = job({ id: 302, name: 'optional' });
  const withOptionalJob = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job()] }, { jobs: [extraJob] }], {}, [2, 2]),
    checkout,
    ['unit'],
    true,
  );
  assert.ok(withOptionalJob);
  assert.equal(confirms(run, ['unit'], withOptionalJob), true);

  const withEmptyTail = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job()] }, { jobs: [] }], {}, [1, 1]),
    checkout,
    ['unit'],
    true,
  );
  assert.ok(withEmptyTail);
  assert.equal(confirms(run, ['unit'], withEmptyTail), true);

  const lowerCounts = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job()] }, { jobs: [extraJob] }], {}, [1, 1]),
    checkout,
    ['unit'],
    true,
  );
  assert.equal(lowerCounts, null, 'every page can agree and still undercount the returned job set');

  for (const counts of [
    [2, 3],
    [3, 2],
  ]) {
    assert.equal(
      parseGitHubResult(
        run,
        target.ref,
        rawRun(),
        jobEvidence([{ jobs: [job()] }, { jobs: [extraJob] }], {}, counts),
        checkout,
        ['unit'],
        true,
      ),
      null,
      `page counts ${counts.join(',')} must agree`,
    );
  }

  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [] }], {}, [0]), checkout, ['unit'], true),
    null,
    'a truly empty set cannot satisfy a required job',
  );
});

test('job evidence rejects missing, malformed, or mismatched total_count on any page', () => {
  const firstPage = { jobs: [job()] };
  const emptyTail = { jobs: [] };
  const missingFirst = jobEvidence([firstPage], {}, [1]);
  delete (missingFirst.pages[0] as Record<string, unknown>).total_count;
  assert.equal(parseGitHubResult(run, target.ref, rawRun(), missingFirst, checkout, ['unit'], true), null);

  const missingSecond = jobEvidence([firstPage, emptyTail], {}, [1, 1]);
  delete (missingSecond.pages[1] as Record<string, unknown>).total_count;
  assert.equal(parseGitHubResult(run, target.ref, rawRun(), missingSecond, checkout, ['unit'], true), null);

  const malformedCounts: unknown[] = [
    undefined,
    null,
    false,
    true,
    '1',
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const badCount of malformedCounts) {
    const evidence = jobEvidence([firstPage, emptyTail], {}, [1, badCount]);
    assert.equal(Object.hasOwn(evidence.pages[1] as object, 'total_count'), true);
    assert.equal(
      parseGitHubResult(run, target.ref, rawRun(), evidence, checkout, ['unit'], true),
      null,
      `malformed second-page total_count ${String(badCount)} must reject the result`,
    );
  }

  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([firstPage], {}, [Number.MAX_SAFE_INTEGER]), checkout, ['unit'], true),
    null,
    'a safe integer count still must match the one observed job',
  );
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job()] }, { jobs: [job({ id: 302, name: 'unit' })] }], {}, [2, 2]),
      checkout,
      ['unit'],
      true,
    ),
    null,
    'a count that exposes a second job with the required name remains ambiguous',
  );
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job()] }, { jobs: [job({ name: 'optional' })] }], {}, [2, 2]),
      checkout,
      ['unit'],
      true,
    ),
    null,
    'a count cannot make a repeated job ID unique',
  );
});

test('job evidence accepts absent or matching run_attempt and rejects every conflicting job', () => {
  const parsedWithoutJobAttempt = parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job()] }]), checkout, ['unit'], true);
  assert.ok(parsedWithoutJobAttempt);
  assert.equal(confirms(run, ['unit'], parsedWithoutJobAttempt), true);

  const parsedWithMatchingJobAttempt = parseGitHubResult(
    run,
    target.ref,
    rawRun(),
    jobEvidence([{ jobs: [job({ run_attempt: 1 })] }]),
    checkout,
    ['unit'],
    true,
  );
  assert.ok(parsedWithMatchingJobAttempt);
  assert.equal(confirms(run, ['unit'], parsedWithMatchingJobAttempt), true);

  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job({ run_attempt: 2 })] }]), checkout, ['unit'], true),
    null,
    'a required job from another attempt must reject the result',
  );
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job()] }, { jobs: [job({ id: 302, name: 'optional', run_attempt: 2 })] }]),
      checkout,
      ['unit'],
      true,
    ),
    null,
    'a conflicting optional job on another page must reject the result',
  );
  assert.equal(
    parseGitHubResult(
      run,
      target.ref,
      rawRun(),
      jobEvidence([{ jobs: [job(), job({ id: 302, name: 'optional', run_attempt: 2 })] }]),
      checkout,
      ['unit'],
      true,
    ),
    null,
    'a conflicting additional job must reject the result',
  );

  const run2: CiRun = { ...run, attempt: '2' };
  const parsedAttempt2 = parseGitHubResult(
    run2,
    target.ref,
    rawRun({ run_attempt: 2 }),
    jobEvidence([{ jobs: [job({ run_attempt: 2 })] }], { attempt: '2' }),
    checkout,
    ['unit'],
    true,
  );
  assert.ok(parsedAttempt2);
  assert.equal(confirms(run2, ['unit'], parsedAttempt2), true, 'all identity sources agreeing on attempt 2 remains valid');

  const malformedAttempts: unknown[] = [
    undefined,
    null,
    true,
    '1',
    '01',
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const badAttempt of malformedAttempts) {
    const rawJob = job({ run_attempt: badAttempt });
    assert.equal(Object.hasOwn(rawJob, 'run_attempt'), true);
    assert.equal(
      parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [rawJob] }]), checkout, ['unit'], true),
      null,
      `present job.run_attempt ${String(badAttempt)} is malformed`,
    );
  }

  const maximumAttempt = Number.MAX_SAFE_INTEGER;
  const runAtMaximum: CiRun = { ...run, attempt: String(maximumAttempt) };
  const matchingMaximum = parseGitHubResult(
    runAtMaximum,
    target.ref,
    rawRun({ run_attempt: maximumAttempt }),
    jobEvidence([{ jobs: [job({ run_attempt: maximumAttempt })] }], { attempt: String(maximumAttempt) }),
    checkout,
    ['unit'],
    true,
  );
  assert.ok(matchingMaximum, 'Number.MAX_SAFE_INTEGER is a valid matching attempt');
  assert.equal(confirms(runAtMaximum, ['unit'], matchingMaximum), true);
  assert.equal(
    parseGitHubResult(run, target.ref, rawRun(), jobEvidence([{ jobs: [job({ run_attempt: maximumAttempt })] }]), checkout, ['unit'], true),
    null,
    'a safe but conflicting attempt cannot be replaced with the expected attempt',
  );
});

test('GitHub runtime target IDs must be canonical strings and cannot validate null against null', () => {
  const badValues: Array<{ label: string; present: boolean; value?: unknown }> = [
    { label: 'missing', present: false },
    { label: 'own undefined', present: true, value: undefined },
    { label: 'null', present: true, value: null },
    { label: 'number', present: true, value: 17 },
    { label: 'empty string', present: true, value: '' },
    { label: 'zero', present: true, value: '0' },
    { label: 'leading zero', present: true, value: '01' },
  ];

  for (const field of ['remoteProjectId', 'workflowId'] as const) {
    for (const bad of badValues) {
      const badTarget: Record<string, unknown> = { ...target };
      if (bad.present) badTarget[field] = bad.value;
      else delete badTarget[field];

      const raw = rawRun();
      const rawRecord = raw as unknown as Record<string, unknown>;
      if (field === 'workflowId') {
        if (bad.present) rawRecord.workflow_id = bad.value;
        else delete rawRecord.workflow_id;
      } else {
        const repository = raw.repository as Record<string, unknown>;
        const headRepository = raw.head_repository as Record<string, unknown>;
        if (bad.present) {
          repository.id = bad.value;
          headRepository.id = bad.value;
        } else {
          delete repository.id;
          delete headRepository.id;
        }
      }

      const invalidRun = { ...run, target: badTarget } as unknown as CiRun;
      assert.equal(parseGitHubRun(invalidRun, target.ref, raw), null, `${field} ${bad.label} must not validate`);
      assert.equal(
        parseGitHubResult(invalidRun, target.ref, raw, jobEvidence([{ jobs: [job()] }]), checkout, ['unit'], true),
        null,
        `${field} ${bad.label} must not produce a result`,
      );
      const forged: CiResult = {
        run: invalidRun,
        state: 'passed',
        testedSha: sha,
        complete: true,
        passedJobs: ['unit'],
      };
      assert.equal(confirms(invalidRun, ['unit'], forged), false, `${field} ${bad.label} must not confirm`);
    }
  }

  const canonicalStringIds = rawRun({
    repository: { id: '17' },
    head_repository: { id: '17' },
    workflow_id: '61',
    id: '200',
    run_attempt: '1',
  });
  assert.deepEqual(parseGitHubRun(run, target.ref, canonicalStringIds), run);
  assert.equal(parseGitHubRun(run, target.ref, rawRun({ repository: { id: null } })), null);
  assert.equal(parseGitHubRun(run, target.ref, rawRun({ workflow_id: null })), null);
  const missingRepositoryId = rawRun();
  delete (missingRepositoryId.repository as Record<string, unknown>).id;
  assert.equal(parseGitHubRun(run, target.ref, missingRepositoryId), null);
  const missingWorkflowId = rawRun();
  delete (missingWorkflowId as unknown as Record<string, unknown>).workflow_id;
  assert.equal(parseGitHubRun(run, target.ref, missingWorkflowId), null);
});
