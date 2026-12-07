import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import path from 'node:path';
import { assertSetup, closeObserved, agentEvidence, runPhase } from './accept09-selected-run.mjs';
import { pins } from './accept09-selected-turn.mjs';

const checkpoint = () => ({
  phase: 'setup',
  phaseClaimed: true,
  state: 'PASS',
  root: pins.root,
  build: '220ad98a2572d930902a478d1299c98727f7db1f',
  exit: {
    close: 'fulfilled',
    wrapper: { pid: 101, state: 'observed', code: 0, signal: null },
    main: { pid: 202, state: 'not-running-observed', exitCode: null },
  },
  scope: {
    projectId: 'p',
    connectionId: 'c',
    source: { id: 's', version: 1 },
    selected: ['search', 'read-mail', 'read-recruiter-messages'].map((operation) => ({ operation, optionId: operation })),
  },
});

test('only exact successful setup with observed exit admits the separate turn phase', () => {
  assertSetup(checkpoint());
  for (const change of [
    (c) => {
      c.state = 'STOP';
    },
    (c) => {
      c.phaseClaimed = false;
    },
    (c) => {
      c.phase = 'turn';
    },
    (c) => {
      c.root += '-other';
    },
    (c) => {
      c.build = 'other';
    },
    (c) => {
      c.exit.wrapper.state = 'unverified';
    },
    (c) => {
      c.exit.wrapper.code = 1;
    },
    (c) => {
      c.exit.wrapper.signal = 'SIGTERM';
    },
    (c) => {
      c.exit.close = 'rejected';
    },
    (c) => {
      c.exit.main.state = 'running-observed';
    },
    (c) => {
      c.exit.main.state = 'unverified';
    },
    (c) => {
      c.exit.main.exitCode = 0;
    },
    (c) => {
      c.scope.selected.pop();
    },
    (c) => {
      c.scope.source.version = 0;
    },
  ]) {
    const value = checkpoint();
    change(value);
    assert.throws(() => assertSetup(value));
  }
});

test('main PID liveness, wrapper exit and close acknowledgement are separate facts', async () => {
  for (const kind of [
    'success',
    'reject-with-exit',
    'reject-no-exit',
    'close-no-exit',
    'already-exited',
    'main-running',
    'probe-denied',
    'pid-unavailable',
  ]) {
    const child = new EventEmitter();
    child.pid = 101;
    child.exitCode = kind === 'already-exited' ? 0 : null;
    child.signalCode = null;
    let closes = 0,
      pidReads = 0,
      probes = 0;
    const app = {
      process: () => child,
      evaluate: async () => {
        pidReads++;
        if (kind === 'pid-unavailable') throw Error('unavailable');
        return 202;
      },
      close: async () => {
        closes++;
        if (['success', 'main-running', 'probe-denied', 'pid-unavailable'].includes(kind)) child.emit('exit', 0, null);
        if (kind === 'reject-with-exit') child.emit('exit', 1, null);
        if (kind.startsWith('reject')) throw Error('cleanup refused');
      },
    };
    const result = await closeObserved(app, 5, (pid) => {
      probes++;
      assert.equal(pid, 202);
      if (kind === 'main-running') return true;
      throw Object.assign(Error('probe'), { code: kind === 'probe-denied' ? 'EPERM' : 'ESRCH' });
    });
    assert.equal(closes, 1);
    assert.equal(pidReads, 1);
    assert.equal(probes > 0, kind !== 'pid-unavailable');
    assert.equal(result.close, kind.startsWith('reject') ? 'rejected' : 'fulfilled');
    assert.equal(result.wrapper.state, kind.endsWith('no-exit') ? 'unverified' : 'observed');
    assert.equal(result.wrapper.code, kind === 'reject-with-exit' ? 1 : kind.endsWith('no-exit') ? null : 0);
    assert.equal(
      result.main.state,
      kind === 'main-running'
        ? 'running-observed'
        : ['probe-denied', 'pid-unavailable'].includes(kind)
          ? 'unverified'
          : 'not-running-observed',
    );
    assert.equal(result.main.exitCode, null);
    assert.equal(child.listenerCount('exit'), 0);
  }
});

test('agent evidence reads only actual Electron Core data directory and exact principal', () => {
  const ownProfile = 'D:/never-opened/synthetic';
  const expected = path.join(ownProfile, 'data/adapters/operations');
  let directories = 0;
  const file = (id, principalId) => ({
    row: {
      key: id,
      context: { project: 'p', source: 'agent', principalId },
      call: { connectionId: 'c', operation: 'search', intent: 'i', input: { neverPublish: 'secret' } },
      state: 'succeeded',
    },
    digest: 'digest',
    inputHash: 'hash',
    attempts: [{ id: 'attempt', method: 'execute', code: 'OK' }],
    secret: 'neverPublish',
  });
  const names = ['11111111-1111-4111-8111-111111111111.json', '22222222-2222-4222-8222-222222222222.json'];
  const result = agentEvidence(
    { chatId: 'chat', answerId: 'answer' },
    {
      readdirSync(directory) {
        directories++;
        assert.equal(directory, expected);
        return names;
      },
      readFileSync(filePath) {
        assert.equal(path.dirname(filePath), expected);
        return JSON.stringify(
          file(path.basename(filePath, '.json'), path.basename(filePath) === names[0] ? 'jobs:chat:answer' : 'jobs:other:answer'),
        );
      },
    },
    ownProfile,
  );
  assert.equal(directories, 1);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].operation, 'search');
  assert.equal(JSON.stringify(result).includes('neverPublish'), false);
});

test('a late write failure reports claimed STOP_UNVERIFIED and never before-phase', async () => {
  for (const claimed of [false, true]) {
    const result = await runPhase('turn', async (_phase, progress) => {
      progress.claimed = claimed;
      throw Error('write refused');
    });
    assert.equal(result.state, 'STOP_UNVERIFIED');
    assert.equal(result.phaseClaimed, claimed);
    assert.equal(result.repeatAuthorized, false);
  }
});
