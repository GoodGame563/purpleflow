import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureJobQueueSchema } from './sites/queue.js';
import { projectJobAgentQueue } from './job-search-sources/agent-queue.js';
import type { RetainedJobRecord } from './job-search-sources/retained.js';

const scope = { projectId: 'project', sourceId: 'source', accountId: 'allowed-account', streamId: 'vacancies' };
const vacancy: RetainedJobRecord = {
  reference: {
    sourceId: scope.sourceId,
    accountId: scope.accountId,
    streamId: scope.streamId,
    kind: 'vacancy',
    id: 'vacancy-a',
    version: 'v1',
  },
  fields: { title: 'Visible vacancy', company: 'Control', confirmed: [], candidates: [] },
};
test('real SQLite queue projection cuts foreign proof/manual/rule scopes before deriving visible cards', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureJobQueueSchema(db);
    const baseline = projectJobAgentQueue(db, 'project', [vacancy]);
    db.prepare('INSERT INTO job_rules VALUES(?,?,?)').run(
      'project',
      '1',
      JSON.stringify([{ id: 'mail-rule', kind: 'mail', category: 'mail', status: 'contacted', nextStep: 'Read private mail' }]),
    );
    db.prepare('INSERT INTO job_rule_heads VALUES(?,?)').run('project', '1');
    const foreign = { scope: { ...scope, accountId: 'hidden-account', streamId: 'mail' }, id: 'private-mail' };
    db.prepare('INSERT INTO job_manual VALUES(?,?,?)').run(
      'project',
      1,
      JSON.stringify({
        action: 'link',
        seq: 1,
        event: { scope, id: 'vacancy-a' },
        version: 'v1',
        target: foreign,
        reason: 'Foreign relationship',
      }),
    );
    // Even malformed/large neighbouring command bodies do not reach the JS projection.
    db.prepare('INSERT INTO job_manual VALUES(?,?,?)').run(
      'project',
      2,
      JSON.stringify({
        event: foreign,
        reason: 'hidden'.repeat(10000),
      }),
    );
    const withForeignProof: RetainedJobRecord = {
      ...vacancy,
      fields: {
        ...vacancy.fields,
        confirmed: [{ kind: 'source-reference', evidenceId: 'private-proof', target: foreign }],
        candidates: [{ kind: 'thread-hint', evidenceId: 'private-candidate', target: foreign }],
      },
    };
    const result = projectJobAgentQueue(db, 'project', [withForeignProof]);
    assert.deepEqual(result.projection.cards, baseline.projection.cards);
    assert.equal(result.rules.length, 0);
    assert.equal(JSON.stringify(result.projection).includes('hidden-account'), false);
    assert.equal(JSON.stringify(result.projection).includes('private-mail'), false);
    assert.equal(JSON.stringify(result.projection).includes('Foreign relationship'), false);
  } finally {
    db.close();
  }
});
test('selected same-project cross-stream proof remains usable; a missing target cannot affect linking', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureJobQueueSchema(db);
    const message: RetainedJobRecord = {
      reference: { ...vacancy.reference, streamId: 'messages', kind: 'recruiter-message', id: 'message-a' },
      fields: {
        title: 'Allowed reply',
        direction: 'incoming',
        updatedAt: '2026-12-07T00:00:00.000Z',
        confirmed: [{ kind: 'source-reference', evidenceId: 'allowed-proof', target: { scope, id: 'vacancy-a' } }],
        candidates: [],
      },
    };
    const result = projectJobAgentQueue(db, 'project', [vacancy, message]);
    assert.equal(result.projection.cards[0].messages.length, 1);
    assert.equal(result.projection.cards[0].messages[0].event.record.id, 'message-a');
    const without = projectJobAgentQueue(db, 'project', [message]);
    assert.equal(without.projection.cards.length, 0);
    assert.equal(without.projection.decisions[0].linkedTo, null);
    assert.equal(JSON.stringify(without.projection).includes('allowed-proof'), false);
  } finally {
    db.close();
  }
});
