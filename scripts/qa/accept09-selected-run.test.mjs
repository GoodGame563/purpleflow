import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { assertSetup, closeObserved } from './accept09-selected-run.mjs';
import { pins } from './accept09-selected-turn.mjs';

const checkpoint = () => ({
  phase: 'setup',
  state: 'PASS',
  root: pins.root,
  build: '220ad98a2572d930902a478d1299c98727f7db1f',
  exit: { state: 'observed', code: 0, signal: null, close: 'fulfilled' },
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
      c.phase = 'turn';
    },
    (c) => {
      c.root += '-other';
    },
    (c) => {
      c.build = 'other';
    },
    (c) => {
      c.exit.state = 'unverified';
    },
    (c) => {
      c.exit.code = 1;
    },
    (c) => {
      c.exit.signal = 'SIGTERM';
    },
    (c) => {
      c.exit.close = 'rejected';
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

test('close acknowledgement and an actual child exit are recorded separately', async () => {
  for (const kind of ['success', 'reject-with-exit', 'reject-no-exit', 'close-no-exit', 'already-exited']) {
    const child = new EventEmitter();
    child.exitCode = kind === 'already-exited' ? 0 : null;
    child.signalCode = null;
    let closes = 0;
    const app = {
      process: () => child,
      close: async () => {
        closes++;
        if (kind === 'success') child.emit('exit', 0, null);
        if (kind === 'reject-with-exit') child.emit('exit', 1, null);
        if (kind.startsWith('reject')) throw Error('cleanup refused');
      },
    };
    const result = await closeObserved(app, 5);
    assert.equal(closes, 1);
    assert.equal(result.close, kind.startsWith('reject') ? 'rejected' : 'fulfilled');
    assert.equal(result.state, kind.endsWith('no-exit') ? 'unverified' : 'observed');
    assert.equal(result.code, kind === 'reject-with-exit' ? 1 : kind.endsWith('no-exit') ? null : 0);
    assert.equal(child.listenerCount('exit'), 0);
  }
});
