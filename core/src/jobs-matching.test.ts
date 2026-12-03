import assert from 'node:assert/strict';
import test from 'node:test';
import { projectJobQueue, type Event, type Facts, type Input, type Scope, type Target } from './jobs/matching.js';

const p = 'project';
const vacancies: Scope = { projectId: p, sourceId: 'site', accountId: 'demo', streamId: 'vacancies' };
const inbox: Scope = { projectId: p, sourceId: 'mail', accountId: 'demo', streamId: 'inbox' };
const A: Target = { scope: vacancies, id: 'A' };
const B: Target = { scope: vacancies, id: 'B' };
const base: Facts = { kind: 'mail', confirmed: [], candidates: [] };
const event = (scope: Scope, id: string, version: string, value: Facts): Event => ({ scope, record: { id, version, value } });
const vacancy = (id: string, title = id): Event =>
  event(vacancies, id, 'v1', {
    kind: 'vacancy',
    title,
    updatedAt: '2026-12-01T10:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
const proof = (target: Target, evidenceId: string, kind: 'source-reference' | 'thread-hint' = 'source-reference') => ({
  target,
  kind,
  evidenceId,
});
const input = (
  events: readonly Event[],
  manual: Input['manual'] = [],
  rules: Input['rules'] = [{ id: 'mail-rule', kind: 'mail', category: 'follow-up' }],
  ruleVersion = 'R1',
): Input => ({
  projectId: p,
  events,
  manual,
  rules,
  ruleVersion,
});

test('one confirmed source reference links incoming mail with evidence and rule provenance', () => {
  const letter = event(inbox, 'm1', 'v1', { ...base, direction: 'incoming', confirmed: [proof(A, 'verified-1')] });
  const result = projectJobQueue(input([vacancy('A'), letter]));
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0]!.messages.length, 1);
  assert.equal(result.cards[0]!.messages[0]!.direction, 'incoming');
  assert.equal(result.cards[0]!.messages[0]!.evidence[0]!.evidenceId, 'verified-1');
  assert.equal(result.cards[0]!.status, null);
  assert.equal(result.decisions.find((decision) => decision.event.record.id === 'm1')!.category, 'follow-up');
  assert.equal(result.decisions.find((decision) => decision.event.record.id === 'm1')!.ruleVersion, 'R1');
});

test('multiple confirmed targets and one thread hint remain unlinked choices', () => {
  const ambiguous = event(inbox, 'ambiguous', 'v1', { ...base, confirmed: [proof(A, 'proof-A'), proof(B, 'proof-B')] });
  const hinted = event(inbox, 'hinted', 'v1', { ...base, candidates: [proof(B, 'thread-1', 'thread-hint')] });
  const result = projectJobQueue(input([vacancy('A'), vacancy('B'), ambiguous, hinted]));
  const decisions = new Map(result.decisions.map((decision) => [decision.event.record.id, decision]));
  assert.equal(decisions.get('ambiguous')!.linkedTo, null);
  assert.equal(decisions.get('ambiguous')!.linkReason, 'ambiguous');
  assert.deepEqual(
    decisions.get('ambiguous')!.candidates.map((candidate) => candidate.target.id),
    ['A', 'B'],
  );
  assert.equal(decisions.get('hinted')!.linkedTo, null);
  assert.equal(decisions.get('hinted')!.linkReason, 'unlinked');
  assert.equal(decisions.get('hinted')!.candidates[0]!.kind, 'thread-hint');
});

test('duplicate pages and property order are normalized, but a version cannot change facts', () => {
  const a = vacancy('A');
  const letter = event(inbox, 'm1', 'v1', { ...base, confirmed: [proof(A, 'p1'), proof(A, 'p2')] });
  const expected = projectJobQueue(input([a, letter]));
  assert.deepEqual(projectJobQueue(input([letter, a, letter])), expected);
  const reordered = event(inbox, 'm1', 'v1', { candidates: [], confirmed: [proof(A, 'p1'), proof(A, 'p2')], kind: 'mail' });
  assert.deepEqual(projectJobQueue(input([a, reordered])), expected);
  assert.throws(() => projectJobQueue(input([letter, event(inbox, 'm1', 'v1', { ...base, title: 'changed' })])), /Conflicting facts/);
  assert.throws(() => projectJobQueue(input([letter, event(inbox, 'm1', 'v2', { ...base, title: 'new version' })])), /multiple versions/);
});

test('mail direction and ordering remain factual and independent of send actions', () => {
  const vacancyEvent = vacancy('A');
  const incoming = event(inbox, 'incoming', 'v1', {
    ...base,
    kind: 'recruiter-message',
    direction: 'incoming',
    updatedAt: '2026-12-01T10:00:00.000Z',
    confirmed: [proof(A, 'r1')],
  });
  const unknown = event(inbox, 'unknown', 'v1', { ...base, updatedAt: '2026-12-01T10:00:00.000Z', confirmed: [proof(A, 'r2')] });
  const result = projectJobQueue(input([unknown, vacancyEvent, incoming]));
  assert.deepEqual(
    result.cards[0]!.messages.map((message) => message.direction),
    ['incoming', 'unknown'],
  );
  assert.equal(result.cards[0]!.updatedAt, '2026-12-01T10:00:00.000Z');
});

test('manual link survives replay, unlink suppresses it, and later link restores it', () => {
  const ambiguous = event(inbox, 'm1', 'v1', { ...base, confirmed: [proof(A, 'pA'), proof(B, 'pB')] });
  const commands: Input['manual'] = [
    { seq: 1, event: { scope: inbox, id: 'm1' }, version: 'v1', reason: 'owner selected B', action: 'link', target: B },
    { seq: 2, event: { scope: inbox, id: 'm1' }, version: 'v1', reason: 'owner removed link', action: 'unlink' },
    { seq: 3, event: { scope: inbox, id: 'm1' }, version: 'v1', reason: 'owner selected A', action: 'link', target: A },
  ];
  const full = input([vacancy('A'), vacancy('B'), ambiguous], commands);
  const linkedToB = projectJobQueue({ ...full, manual: commands.slice(0, 1) });
  assert.equal(linkedToB.decisions.find((decision) => decision.event.record.id === 'm1')!.linkedTo!.id, 'B');
  assert.equal(
    projectJobQueue({ ...full, manual: commands.slice(0, 2) }).decisions.find((decision) => decision.event.record.id === 'm1')!.linkReason,
    'manual-unlink',
  );
  const result = projectJobQueue(full);
  assert.equal(result.decisions.find((decision) => decision.event.record.id === 'm1')!.linkedTo!.id, 'A');
  assert.equal(result.decisions.find((decision) => decision.event.record.id === 'm1')!.manual!.seq, 3);
  const before = structuredClone(full.manual);
  assert.deepEqual(projectJobQueue({ ...full, events: [...full.events, ambiguous] }), result);
  assert.deepEqual(full.manual, before);
  const unlinked = projectJobQueue({ ...full, manual: commands.slice(0, 2) });
  const unlinkedDecision = unlinked.decisions.find((decision) => decision.event.record.id === 'm1')!;
  assert.equal(unlinkedDecision.linkedTo, null);
  assert.equal(unlinkedDecision.linkReason, 'manual-unlink');
});

test('rejects foreign-project targets, confirmed hints, non-vacancy manual targets, and invalid dates', () => {
  const letter = event(inbox, 'm1', 'v1', { ...base, confirmed: [proof(A, 'p1')] });
  const foreign: Target = { scope: { ...vacancies, projectId: 'other' }, id: 'A' };
  assert.throws(
    () => projectJobQueue(input([vacancy('A'), event(inbox, 'm2', 'v1', { ...base, confirmed: [proof(foreign, 'foreign')] })])),
    /project/,
  );
  assert.throws(
    () => projectJobQueue(input([vacancy('A'), event(inbox, 'm2', 'v1', { ...base, confirmed: [proof(A, 'hint', 'thread-hint')] })])),
    /source-reference/,
  );
  const application = event(vacancies, 'application', 'v1', { kind: 'application', confirmed: [], candidates: [] });
  assert.throws(
    () =>
      projectJobQueue(
        input([
          vacancy('A'),
          application,
          event(inbox, 'm2', 'v1', { ...base, confirmed: [proof({ scope: vacancies, id: 'application' }, 'not-vacancy')] }),
        ]),
      ),
    /non-vacancy/,
  );
  assert.throws(
    () =>
      projectJobQueue(
        input(
          [vacancy('A'), application, letter],
          [
            {
              seq: 1,
              event: { scope: inbox, id: 'm1' },
              version: 'v1',
              reason: 'wrong',
              action: 'link',
              target: { scope: vacancies, id: 'application' },
            },
          ],
        ),
      ),
    /vacancy/,
  );
  assert.throws(
    () =>
      projectJobQueue(
        input([event(vacancies, 'A', 'v1', { kind: 'vacancy', confirmed: [], candidates: [], updatedAt: '2026-02-30T00:00:00.000Z' })]),
      ),
    /UTC timestamp/,
  );
});

test('recalculates unresolved targets, preserves versioned manual history, and isolates stream identity', () => {
  const letter = event(inbox, 'm1', 'v1', { ...base, confirmed: [proof(A, 'source-1')] });
  const unresolved = projectJobQueue(input([letter]));
  assert.equal(unresolved.decisions[0]!.linkReason, 'unresolved');
  assert.equal(unresolved.decisions[0]!.candidates[0]!.target.id, 'A');
  const resolved = projectJobQueue(input([vacancy('A'), letter]));
  assert.equal(resolved.decisions.find((decision) => decision.event.record.id === 'm1')!.linkedTo!.id, 'A');
  const otherAccount: Scope = { ...inbox, accountId: 'second-account' };
  const duplicateId = event(otherAccount, 'm1', 'v1', { ...base, direction: 'unknown' });
  const separate = projectJobQueue(input([letter, duplicateId]));
  assert.equal(separate.decisions.length, 2);
  assert.equal(separate.decisions[0]!.event.scope.accountId, 'demo');
  assert.equal(separate.decisions[1]!.event.scope.accountId, 'second-account');
  const history: Input['manual'] = [{ seq: 1, event: { scope: inbox, id: 'm1' }, version: 'v1', reason: 'old', action: 'link', target: A }];
  const newer = event(inbox, 'm1', 'v2', { ...base, direction: 'unknown' });
  const changedRule = projectJobQueue(
    input([vacancy('A'), newer], history, [{ id: 'mail-rule', kind: 'mail', category: 'new-category' }], 'R2'),
  );
  const next = changedRule.decisions.find((decision) => decision.event.record.id === 'm1')!;
  assert.equal(next.version, 'v2');
  assert.equal(next.ruleVersion, 'R2');
  assert.equal(next.category, 'new-category');
  assert.equal(next.linkedTo, null);
});

test('rule order, no-rule results, empty input, and equal-target evidence are deterministic', () => {
  const a = vacancy('A');
  const linked = event(inbox, 'm1', 'v1', { ...base, confirmed: [proof(A, 'proof-2'), proof(A, 'proof-1')] });
  const twoRules: Input['rules'] = [
    { id: 'later', kind: 'mail', category: 'later-category' },
    { id: 'first', kind: 'mail', category: 'first-category', status: 'waiting', nextStep: 'review' },
    { id: 'vacancy-rule', kind: 'vacancy', category: 'jobs', status: 'applied', nextStep: 'check reply' },
  ];
  const result = projectJobQueue(input([a, linked], [], twoRules, 'R2'));
  const messageDecision = result.decisions.find((decision) => decision.event.record.id === 'm1')!;
  assert.equal(messageDecision.ruleId, 'later');
  assert.equal(messageDecision.ruleVersion, 'R2');
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0]!.status, 'applied');
  assert.equal(result.cards[0]!.nextStep, 'check reply');
  assert.equal(result.decisions.find((decision) => decision.event.record.id === 'm1')!.evidence.length, 2);
  const noRules = projectJobQueue(input([a, linked], [], [], 'R3'));
  const noRuleDecision = noRules.decisions.find((decision) => decision.event.record.id === 'm1')!;
  assert.equal(noRuleDecision.category, null);
  assert.equal(noRuleDecision.ruleVersion, null);
  assert.equal(noRuleDecision.classificationReason, 'no-rule');
  const reordered = projectJobQueue(input([a, linked], [], [twoRules[1]!, twoRules[0]!, twoRules[2]!], 'R2'));
  assert.equal(reordered.decisions.find((decision) => decision.event.record.id === 'm1')!.category, 'first-category');
  assert.deepEqual(projectJobQueue(input([])), { cards: [], decisions: [] });
});

test('foreign-project event and manual identifiers fail closed; source IDs remain separate events', () => {
  const foreignScope = { ...inbox, projectId: 'other' };
  assert.throws(() => projectJobQueue(input([event(foreignScope, 'm1', 'v1', base)])), /different project/);
  assert.throws(
    () =>
      projectJobQueue(
        input(
          [vacancy('A')],
          [{ seq: 1, event: { scope: foreignScope, id: 'm1' }, version: 'v1', reason: 'wrong project', action: 'unlink' }],
        ),
      ),
    /different project/,
  );
  const accountOne = event(inbox, JSON.stringify(['account', 'INBOX', '3', 10]), 'v1', base);
  const accountTwoScope = { ...inbox, accountId: 'second-account' };
  const accountTwo = event(accountTwoScope, JSON.stringify(['account', 'INBOX', '4', 10]), 'v1', base);
  const result = projectJobQueue(input([accountTwo, accountOne]));
  assert.equal(result.decisions.length, 2);
  assert.equal(result.decisions[0]!.event.record.id, accountOne.record.id);
});

test('card timestamp includes a confirmed application without adding a message', () => {
  const a = event(vacancies, 'A', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const applications = { ...vacancies, streamId: 'applications' };
  const applied = event(applications, 'apply', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof(A, 'application-vacancy')],
    candidates: [],
  });
  const projection = projectJobQueue(input([a, applied]));
  assert.deepEqual(projection.decisions.find((decision) => decision.kind === 'application')!.linkedTo, A);
  assert.deepEqual(projection.cards[0]!.messages, []);
  assert.equal(projection.cards[0]!.updatedAt, '2026-12-03T00:00:00.000Z');
  assert.deepEqual(projectJobQueue(input([applied, a, applied])), projection);
});

test('card timestamp follows a manual application link and ignores the earlier source proof', () => {
  const a = event(vacancies, 'A', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const b = event(vacancies, 'B', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const applications = { ...vacancies, streamId: 'applications' };
  const applied = event(applications, 'apply', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof(A, 'source-guessed-A')],
    candidates: [],
  });
  const decision = {
    seq: 1,
    event: { scope: applications, id: 'apply' },
    version: 'v1',
    reason: 'owner selected B',
    action: 'link' as const,
    target: B,
  };
  const first = projectJobQueue(input([a, b, applied], [decision]));
  assert.equal(first.decisions.find((row) => row.kind === 'application')!.linkReason, 'manual');
  assert.deepEqual(first.decisions.find((row) => row.kind === 'application')!.linkedTo, B);
  assert.equal(first.cards.find((card) => card.target.id === 'A')!.updatedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(first.cards.find((card) => card.target.id === 'B')!.updatedAt, '2026-12-03T00:00:00.000Z');
  assert.deepEqual(
    first.cards.flatMap((card) => card.messages),
    [],
  );
  assert.deepEqual(projectJobQueue(input([applied, b, a, applied], [decision])), first);

  const removed = projectJobQueue(
    input([a, b, applied], [decision, { ...decision, seq: 2, action: 'unlink', reason: 'owner removed link' }]),
  );
  assert.equal(removed.decisions.find((row) => row.kind === 'application')!.linkReason, 'manual-unlink');
  assert.equal(removed.cards.find((card) => card.target.id === 'A')!.updatedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(removed.cards.find((card) => card.target.id === 'B')!.updatedAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(
    removed.cards.flatMap((card) => card.messages),
    [],
  );
});

test('ambiguous, unresolved, unlinked, and manually unlinked applications do not advance card dates', () => {
  const a = event(vacancies, 'A', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const b = event(vacancies, 'B', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const applications = { ...vacancies, streamId: 'applications' };
  const ambiguous = event(applications, 'ambiguous', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof(A, 'source-A'), proof(B, 'source-B')],
    candidates: [],
  });
  const unresolved = event(applications, 'unresolved', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof({ scope: vacancies, id: 'C' }, 'source-C')],
    candidates: [],
  });
  const unlinked = event(applications, 'unlinked', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const manuallyUnlinked = event(applications, 'manual-unlinked', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof(A, 'source-manual')],
    candidates: [],
  });
  const inputEvents = [a, b, ambiguous, unresolved, unlinked, manuallyUnlinked];
  const manual = [
    {
      seq: 1,
      event: { scope: applications, id: 'manual-unlinked' },
      version: 'v1',
      reason: 'owner removed link',
      action: 'unlink' as const,
    },
  ];
  const projection = projectJobQueue(input(inputEvents, manual));
  for (const id of ['ambiguous', 'unresolved', 'unlinked', 'manual-unlinked']) {
    const row = projection.decisions.find((decision) => decision.event.record.id === id)!;
    assert.equal(row.linkReason, id === 'manual-unlinked' ? 'manual-unlink' : id);
    assert.equal(row.linkedTo, null);
  }
  assert.equal(projection.cards.find((card) => card.target.id === 'A')!.updatedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(projection.cards.find((card) => card.target.id === 'B')!.updatedAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(projectJobQueue(input([unlinked, manuallyUnlinked, b, unresolved, ambiguous, a, unlinked], manual)), projection);
  assert.deepEqual(
    projection.cards.flatMap((card) => card.messages),
    [],
  );
});

test('card date uses linked event dates when vacancy date is missing and stays null when all are missing', () => {
  const a = event(vacancies, 'A', 'v1', { kind: 'vacancy', updatedAt: null, confirmed: [], candidates: [] });
  const applications = { ...vacancies, streamId: 'applications' };
  const applied = event(applications, 'apply', 'v1', {
    kind: 'application',
    updatedAt: null,
    confirmed: [proof(A, 'application-vacancy')],
    candidates: [],
  });
  assert.equal(projectJobQueue(input([a, applied])).cards[0]!.updatedAt, null);
  const datedApplication = event(applications, 'apply', 'v2', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof(A, 'application-vacancy')],
    candidates: [],
  });
  assert.equal(projectJobQueue(input([a, datedApplication])).cards[0]!.updatedAt, '2026-12-03T00:00:00.000Z');
});

test('all linked events affect the card maximum but only mail and recruiter messages are displayed', () => {
  const a = event(vacancies, 'A', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const otherVacancies = { ...vacancies, streamId: 'other-vacancies' };
  const otherA = event(otherVacancies, 'A', 'v1', {
    kind: 'vacancy',
    updatedAt: '2026-12-01T00:00:00.000Z',
    confirmed: [],
    candidates: [],
  });
  const applications = { ...vacancies, streamId: 'applications' };
  const applied = event(applications, 'apply', 'v1', {
    kind: 'application',
    updatedAt: '2026-12-03T00:00:00.000Z',
    confirmed: [proof(A, 'application-vacancy')],
    candidates: [],
  });
  const letter = event(inbox, 'letter', 'v1', {
    kind: 'mail',
    direction: 'incoming',
    updatedAt: '2026-12-02T00:00:00.000Z',
    confirmed: [proof(A, 'letter-vacancy')],
    candidates: [],
  });
  const recruiterMessage = event(inbox, 'recruiter', 'v1', {
    kind: 'recruiter-message',
    direction: 'unknown',
    updatedAt: '2026-12-04T00:00:00.000Z',
    confirmed: [proof(A, 'recruiter-vacancy')],
    candidates: [],
  });
  const projection = projectJobQueue(input([otherA, recruiterMessage, applied, a, letter]));
  const cardA = projection.cards.find((card) => card.target.scope.streamId === 'vacancies')!;
  const cardOtherA = projection.cards.find((card) => card.target.scope.streamId === 'other-vacancies')!;
  assert.equal(cardA.target.id, cardOtherA.target.id);
  assert.equal(cardA.updatedAt, '2026-12-04T00:00:00.000Z');
  assert.equal(cardOtherA.updatedAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(
    cardA.messages.map((message) => message.event.record.id),
    ['letter', 'recruiter'],
  );
  assert.deepEqual(
    cardA.messages.map((message) => message.direction),
    ['incoming', 'unknown'],
  );
  assert.deepEqual(projectJobQueue(input([letter, a, applied, recruiterMessage, otherA])), projection);
});
