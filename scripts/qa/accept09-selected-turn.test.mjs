import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Session } from 'node:inspector/promises';
import dc from 'node:diagnostics_channel';
import test from 'node:test';
import * as operator from './accept09-selected-turn.mjs';
const { selectedTurn, awaitSelectedAnswer, observeMcp } = operator;

const choices = ['search', 'read-recruiter-messages', 'read-mail'].map((operation, i) => ({
  operation,
  source: { id: 's', version: 1 },
  optionId: `o${i}`,
  receiptId: `r${i}`,
  address: 'https://control.jobs.harness.invalid/',
  accountLabel: 'control-public',
}));
const scope = { source: choices[0].source, selected: choices };
const snapshot = (pending = true, busy = true, extra = {}) => ({
  busy,
  chat: {
    id: 'chat',
    messages: [
      { id: 'u', role: 'user' },
      { id: 'a', role: 'assistant', pending, ...extra },
    ],
  },
});

for (const refusal of [false, true])
  test(refusal ? 'refusal settles its error without Stop or second send' : 'ACK retains observer until exact answer terminal', async () => {
    const calls = [],
      events = [];
    let reads = 0;
    const app = {
      evaluate: async (_fn, enabled) => {
        calls.push(`observer:${enabled}`);
        return [];
      },
    };
    const call = async (method) => {
      calls.push(method);
      if (method === 'createChat') return { id: 'chat' };
      if (method === 'getChatJobReadCatalog') return { state: 'ready', choices };
      if (method === 'getChat') {
        if (reads++ === 0) return { busy: false, chat: { id: 'chat', messages: [] } };
        if (refusal) return snapshot(false, false, { error: 'selected source unavailable' });
        return reads < 3 ? snapshot() : snapshot(false, false, { usage: { input: 7, output: 2 } });
      }
      if (method === 'sendChat' && refusal) throw Error('refused');
    };
    let result, failure;
    try {
      result = await selectedTurn(app, call, 'synthetic', scope, (e) => events.push(e));
    } catch (error) {
      failure = error;
    }
    assert.equal(calls.includes('stopChat'), false);
    if (!refusal) assert.ok(reads >= 3, 'ACK must be followed by actual pending and terminal reads');
    assert.ifError(failure);
    assert.equal(result.state, refusal ? 'failed' : 'completed');
    assert.equal(result.answerId, 'a');
    assert.equal(calls.filter((name) => name === 'sendChat').length, 1);
    assert.ok(calls.indexOf('observer:false') > calls.lastIndexOf('getChat'));
    assert.equal(events.at(-2).type, 'exact-answer-terminal');
    assert.equal(events.at(-2).result.busy, false);
  });

test('true deadline issues one Stop, then waits for the same stopped answer', async () => {
  let clock = 0,
    stops = 0,
    stoppedReads = 0;
  const events = [];
  const result = await awaitSelectedAnswer(
    async (method) => {
      if (method === 'stopChat') {
        assert.ok(clock >= 10);
        stops++;
        return;
      }
      return stops && ++stoppedReads > 1 ? snapshot(false, false, { stopped: true }) : snapshot();
    },
    'chat',
    (e) => events.push(e),
    {
      now: () => clock,
      wait: async () => {
        clock += 250;
      },
      deadline: 10,
      settleMs: 1000,
    },
  );
  assert.equal(stops, 1);
  assert.ok(stoppedReads > 1);
  assert.equal(result.state, 'stopped');
  assert.equal(result.answerId, 'a');
  assert.equal(result.stopIssued, true);
  assert.equal(events.filter((e) => e.type === 'true-turn-deadline').length, 1);
});

test('a read error or replaced answer never causes Stop', async () => {
  for (const replaced of [false, true]) {
    let reads = 0,
      clock = 0,
      stops = 0;
    await assert.rejects(
      awaitSelectedAnswer(
        async (method) => {
          if (method === 'stopChat') {
            stops++;
            return;
          }
          if (!replaced) throw Error('read unavailable');
          return snapshot(true, true, { id: ++reads === 1 ? 'a' : 'replacement' });
        },
        'chat',
        () => {},
        {
          now: () => clock,
          wait: async () => {
            clock += 1;
          },
          deadline: 100,
        },
      ),
    );
    assert.equal(stops, 0);
  }
});

test('pending=false alone does not settle a still busy chat', async () => {
  let reads = 0;
  const result = await awaitSelectedAnswer(
    async () => snapshot(false, ++reads < 3),
    'chat',
    () => {},
    { wait: async () => {} },
  );
  assert.equal(reads, 3);
  assert.equal(result.state, 'completed');
});

test('a stalled public read cannot bypass the absolute deadline', async () => {
  let reads = 0,
    stops = 0;
  const result = await awaitSelectedAnswer(
    async (method) => {
      if (method === 'stopChat') {
        stops++;
        return;
      }
      if (++reads === 1) return new Promise(() => {});
      return snapshot(false, false, { stopped: true });
    },
    'chat',
    () => {},
    { deadline: performance.now() + 10, settleMs: 100 },
  );
  assert.equal(stops, 1);
  assert.equal(reads, 2);
  assert.equal(result.state, 'stopped');
});

test('a stalled Stop acknowledgement leaves settlement unconfirmed without retry', async () => {
  let stops = 0;
  await assert.rejects(
    awaitSelectedAnswer(
      async (method) => {
        if (method === 'stopChat') {
          stops++;
          return new Promise(() => {});
        }
        return snapshot();
      },
      'chat',
      () => {},
      { deadline: performance.now() - 1, settleMs: 10 },
    ),
    /STOP_SETTLEMENT_UNCONFIRMED/,
  );
  assert.equal(stops, 1);
});

test('unconfirmed Stop and refusal remain bounded without another Stop', async () => {
  for (const refused of [false, true]) {
    let clock = 0,
      stops = 0;
    await assert.rejects(
      awaitSelectedAnswer(
        async (method) => {
          if (method === 'stopChat') {
            stops++;
            return;
          }
          return snapshot();
        },
        'chat',
        () => {},
        {
          now: () => clock,
          wait: async () => {
            clock += 250;
          },
          deadline: 1,
          settleMs: 100,
          refused,
        },
      ),
      new RegExp(refused ? 'REFUSAL_SETTLEMENT_UNCONFIRMED' : 'STOP_SETTLEMENT_UNCONFIRMED'),
    );
    assert.equal(stops, refused ? 0 : 1);
  }
});

test('actual observer callback works in Node Inspector and never reads headers or body', async () => {
  const session = new Session();
  session.connect();
  const { result: global } = await session.post('Runtime.evaluate', { expression: 'globalThis' });
  const app = {
    evaluate: async (fn, enabled) => {
      const result = await session.post('Runtime.callFunctionOn', {
        objectId: global.objectId,
        functionDeclaration: fn.toString(),
        arguments: [{ value: null }, { value: enabled }],
        awaitPromise: true,
        returnByValue: true,
      });
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.text);
      return result.result.value;
    },
  };
  try {
    await observeMcp(app, true);
    dc.channel('http.server.response.finish').publish({
      request: {
        url: '/mcp/jobs',
        method: 'POST',
        get headers() {
          throw Error('must not inspect headers');
        },
      },
      response: { statusCode: 200 },
    });
    const result = await observeMcp(app, false);
    assert.equal(result.length, 1);
    assert.deepEqual(Object.keys(result[0]).sort(), ['at', 'method', 'status']);
    assert.equal(result[0].status, 200);
  } finally {
    session.disconnect();
  }
});

test('launcher waits for window and preload; validation failure closes exactly once', async () => {
  const source = fs.readFileSync(new URL('./accept09-selected-turn.mjs', import.meta.url), 'utf8');
  const code = source
    .slice(source.indexOf('export async function launchHidden'), source.indexOf('export function publicCalls'))
    .replace('export async', 'async')
    .replace('import.meta.url', "'file:///synthetic/operator.mjs'");
  for (const failure of ['window', 'preload', 'validation', null]) {
    const calls = [],
      profile = path.resolve('D:/synthetic-unopened/profile');
    let launchedEnv;
    const app = {
      firstWindow: async () => {
        calls.push('window');
        if (failure === 'window') throw Error('window');
        return {
          waitForFunction: async () => {
            calls.push('preload');
            if (failure === 'preload') throw Error('preload');
          },
        };
      },
      evaluate: async () => {
        calls.push('validation');
        return { profile, packaged: false, windows: [{ visible: failure === 'validation', focused: false, offscreen: true }] };
      },
      close: async () => {
        calls.push('closed');
      },
    };
    const context = {
      URL,
      assert,
      path,
      pins: { root: path.dirname(profile), build: 'synthetic', node: 'C:/Node/node.exe' },
      process: { env: { USERPROFILE: 'C:/Users/synthetic', SystemRoot: 'C:/Windows', NODE_OPTIONS: 'forbidden', CODEX_HOME: 'forbidden' } },
      read: () => ({ electron: { path: 'synthetic' } }),
      createRequire: () => () => ({
        _electron: {
          launch: async (o) => {
            launchedEnv = o.env;
            calls.push('launch');
            return app;
          },
        },
      }),
    };
    const run = vm.runInNewContext(`${code}\nlaunchHidden(${JSON.stringify(profile)})`, context);
    if (failure) await assert.rejects(run);
    else assert.equal((await run).app, app);
    assert.equal(calls[0], 'launch');
    assert.equal(calls[1], 'window');
    assert.equal(calls.filter((call) => call === 'closed').length, failure ? 1 : 0);
    assert.equal(launchedEnv.NODE_OPTIONS, undefined);
    assert.equal(launchedEnv.CODEX_HOME, undefined);
    assert.equal(launchedEnv.PURPLEFLOW_E2E_OFFSCREEN, '1');
    assert.equal(launchedEnv.HOME, 'C:/Users/synthetic');
  }
});
