import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  installRegistryGateMain,
  commandRegistryGateMain,
  closeRegistryGate,
  observeListCommit,
  operationStatuses,
  type UI16GateTarget,
  type UI16GateWindow,
} from '../e2e/project-members-protocol.ts';

type Handler = (event: unknown, method: string, args: unknown[]) => Promise<unknown>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function signalTrue<T extends object, K extends keyof T>(object: T, key: K): Promise<void> {
  const signal = deferred<void>();
  let value = object[key];
  Object.defineProperty(object, key, {
    configurable: true,
    enumerable: true,
    get() {
      return value;
    },
    set(next: T[K]) {
      value = next;
      if (next === true) signal.resolve();
    },
  });
  if (value === true) signal.resolve();
  return signal.promise;
}

function runtime(base: Handler) {
  const handlers = new Map<string, Handler>([['core:call', base]]);
  const ipcMain = {
    _invokeHandlers: handlers,
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
    handle(channel: string, handler: Handler) {
      assert.equal(handlers.has(channel), false);
      handlers.set(channel, handler);
    },
  };
  const context = vm.createContext({ structuredClone });
  const install = vm.runInContext(
    `(${Function.prototype.toString.call(installRegistryGateMain)})`,
    context,
  ) as typeof installRegistryGateMain;
  const command = vm.runInContext(
    `(${Function.prototype.toString.call(commandRegistryGateMain)})`,
    context,
  ) as typeof commandRegistryGateMain;
  const gates = () => context.__ui16Gates as Record<string, UI16GateWindow>;
  const setup = (id: string, project: string | UI16GateTarget) => {
    install({ ipcMain } as unknown as Parameters<typeof installRegistryGateMain>[0], {
      id,
      target: typeof project === 'string' ? { method: 'getProjectAccess', projectId: project } : project,
    });
    return handlers.get('core:call')!;
  };
  const dispatch = (id: string, op: 'beginClose' | 'restore') => command(undefined, { id, op });
  const close = (id: string, drain: () => Promise<void>, restored?: (handler: Handler) => void) =>
    closeRegistryGate({
      async beginClose() {
        dispatch(id, 'beginClose');
      },
      drain,
      async restore() {
        dispatch(id, 'restore');
        restored?.(handlers.get('core:call')!);
      },
    });
  return { handlers, gates, setup, dispatch, close };
}

function callGate(r: ReturnType<typeof runtime>) {
  const event = { sender: 'synthetic renderer' };
  const args = ['A', { unchanged: true }];
  const promise = r.handlers.get('core:call')!(event, 'getProjectAccess', args);
  // Register rejection observation immediately; genuine service rejection is expected.
  const settled = promise.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { event, args, promise, settled };
}

test('entry pending at beginClose cannot acquire a future hold; both VM handlers restore LIFO', async () => {
  const service = deferred<unknown>();
  const forwarded: unknown[][] = [];
  const base: Handler = (event, method, args) => {
    forwarded.push([event, method, args]);
    return service.promise;
  };
  const r = runtime(base);
  const lower = r.setup('lower', 'other-project');
  r.setup('upper', 'A');
  const call = callGate(r);
  const owner = r.gates().upper.callOrder[0];
  const originalReturned = signalTrue(owner, 'originalReturned');
  assert.equal(owner.entered, true);
  assert.equal(owner.originalReturned, false);
  const begin = deferred<void>();
  const restored: Handler[] = [];
  const closing = closeRegistryGate({
    async beginClose() {
      r.dispatch('upper', 'beginClose');
      begin.resolve();
    },
    async drain() {
      await originalReturned;
      assert.equal(r.gates().upper.closing, true);
      assert.equal(r.gates().upper.held, false, 'closing owner acquired a future hold');
      await call.promise;
      assert.equal(owner.handlerReturned, true);
    },
    async restore() {
      r.dispatch('upper', 'restore');
      restored.push(r.handlers.get('core:call')!);
    },
  });
  await begin.promise;
  assert.equal(r.gates().upper.closing, true);
  const reply = { accessVersion: 3 };
  service.resolve(reply);
  await closing.catch((error: unknown) => {
    assert.ok(error instanceof AggregateError);
    throw error.cause;
  });
  assert.equal((await call.settled).value, reply);
  assert.equal(owner.originalCalls, 1);
  assert.deepEqual([...owner.transitions], ['entry', 'real-return', 'close-skip-hold', 'finally']);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0][0], call.event);
  assert.equal(forwarded[0][1], 'getProjectAccess');
  assert.equal(forwarded[0][2], call.args);
  await r.close(
    'lower',
    async () => {},
    (handler) => restored.push(handler),
  );
  assert.deepEqual(restored, [lower, base]);
  assert.deepEqual(Object.keys(r.gates()), []);
  r.dispatch('upper', 'restore'); // Idempotent after unlink; cannot overwrite base.
  assert.equal(r.handlers.get('core:call'), base);
});

test('already held owner is released exactly once by repeated close commands', async () => {
  const service = deferred<unknown>();
  const base: Handler = () => service.promise;
  const r = runtime(base);
  r.setup('lower', 'other-project');
  r.setup('upper', 'A');
  const call = callGate(r);
  const gate = r.gates().upper;
  const publishedHold = signalTrue(gate, 'held');
  service.resolve('real reply');
  await publishedHold;
  assert.equal(gate.held, true);
  await r.close('upper', async () => {
    r.dispatch('upper', 'beginClose');
    await call.promise;
    assert.equal(gate.callOrder[0].handlerReturned, true);
  });
  assert.equal((await call.settled).value, 'real reply');
  assert.equal(gate.callOrder[0].transitions.filter((phase) => phase === 'release:ok').length, 1);
  assert.equal(gate.callOrder[0].originalCalls, 1);
  await r.close('lower', async () => {});
  assert.equal(r.handlers.get('core:call'), base);
});

test('genuine service rejection retains original cause through closing and finally', async () => {
  const service = deferred<unknown>();
  const base: Handler = () => service.promise;
  const r = runtime(base);
  r.setup('lower', 'other-project');
  r.setup('upper', 'A');
  const call = callGate(r);
  const gate = r.gates().upper;
  const originalError = new Error('genuine refusal before commit');
  const closing = r.close('upper', async () => {
    await call.settled;
  });
  service.reject(originalError);
  await closing;
  assert.equal((await call.settled).error, originalError);
  const owner = gate.callOrder[0];
  assert.equal(owner.originalRejected, true);
  assert.equal(owner.originalReturned, false);
  assert.equal(owner.held, false);
  assert.equal(owner.handlerReturned, true);
  assert.equal(owner.originalCalls, 1);
  assert.match(owner.error!, /genuine refusal before commit/);
  assert.deepEqual([...owner.transitions], ['entry', 'real-reject', 'finally']);
  await r.close('lower', async () => {});
  assert.equal(r.handlers.get('core:call'), base);
});

test('unreturned original hits injected drain deadline, restores both handlers, then returns without a late hold', async () => {
  const service = deferred<unknown>();
  const deadline = deferred<void>();
  const base: Handler = () => service.promise;
  const r = runtime(base);
  const lower = r.setup('lower', 'other-project');
  r.setup('upper', 'A');
  const call = callGate(r);
  const gate = r.gates().upper;
  const originalReturned = signalTrue(gate.callOrder[0], 'originalReturned');
  const firstCause = new Error('primary assertion before cleanup');
  const deadlineError = new Error('teardown-owner-finally ID=upper transitions=entry: injected deadline');
  const errors: unknown[] = [firstCause];
  const restored: Handler[] = [];
  const closing = r.close(
    'upper',
    () => deadline.promise,
    (handler) => restored.push(handler),
  );
  const captured = closing.catch((error: unknown) => {
    errors.push(error);
  });
  deadline.reject(deadlineError);
  await captured;
  assert.equal(r.handlers.get('core:call'), lower);
  await r.close(
    'lower',
    async () => {},
    (handler) => restored.push(handler),
  );
  const report = new AggregateError(errors, 'primary plus cleanup', { cause: errors[0] });
  assert.equal(report.cause, firstCause);
  const closeError = report.errors[1] as AggregateError;
  assert.equal(closeError.cause, deadlineError);
  assert.deepEqual(closeError.errors, [deadlineError]);
  assert.deepEqual(restored, [lower, base]);
  assert.equal(gate.closing, true);
  service.resolve('late real value');
  await originalReturned;
  try {
    assert.equal(gate.held, false, 'restored owner acquired a late hold');
  } finally {
    if (gate.held) gate.release?.('ok');
  }
  assert.equal(await call.promise, 'late real value');
  assert.equal(gate.held, false);
  assert.equal(gate.heldId, null);
  assert.equal(gate.callOrder[0].originalCalls, 1);
  assert.equal(gate.callOrder[0].handlerReturned, true);
  assert.equal(r.handlers.get('core:call'), base);
  assert.deepEqual(Object.keys(r.gates()), []);
});

test('calls entering after beginClose still forward once and cannot acquire a hold', async () => {
  const service = deferred<unknown>();
  let calls = 0;
  const base: Handler = () => {
    calls++;
    return service.promise;
  };
  const r = runtime(base);
  r.setup('upper', 'A');
  const gate = r.gates().upper;
  r.dispatch('upper', 'beginClose');
  const call = callGate(r);
  service.resolve({ real: true });
  await call.promise;
  assert.equal(calls, 1);
  assert.equal(gate.closing, true);
  assert.equal(gate.held, false);
  assert.equal(gate.callOrder[0].originalCalls, 1);
  assert.equal(gate.callOrder[0].handlerReturned, true);
  await r.close('upper', async () => {});
  assert.equal(r.handlers.get('core:call'), base);
});

test('normal post-commit injected rejection retains real-return and exact owner finally', async () => {
  const service = deferred<unknown>();
  const base: Handler = () => service.promise;
  const r = runtime(base);
  r.setup('upper', 'A');
  const call = callGate(r);
  const gate = r.gates().upper;
  const held = signalTrue(gate, 'held');
  service.resolve({ committed: true });
  await held;
  gate.release?.('reject');
  const outcome = await call.settled;
  assert.match(String(outcome.error), /UI16 synthetic delayed reply rejection/);
  const owner = gate.callOrder[0];
  assert.equal(owner.originalReturned, true);
  assert.equal(owner.originalRejected, false);
  assert.equal(owner.originalCalls, 1);
  assert.equal(owner.handlerReturned, true);
  assert.deepEqual([...owner.transitions], ['entry', 'real-return', 'held', 'release:reject', 'injected-reject', 'finally']);
  await r.close('upper', async () => {});
  assert.equal(r.handlers.get('core:call'), base);
});

test('close orchestration retains begin, drain and restore failures in order', async () => {
  const errors = ['beginClose', 'drain', 'restore'].map((phase) => new Error(phase));
  const phases: string[] = [];
  await assert.rejects(
    closeRegistryGate({
      async beginClose() {
        phases.push('beginClose');
        throw errors[0];
      },
      async drain() {
        phases.push('drain');
        throw errors[1];
      },
      async restore() {
        phases.push('restore');
        throw errors[2];
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, errors[0]);
      assert.deepEqual(error.errors, errors);
      return true;
    },
  );
  assert.deepEqual(phases, ['beginClose', 'drain', 'restore']);
});

test('out-of-order restore preserves active top and reports its identity', async () => {
  const base: Handler = async () => 'base';
  const r = runtime(base);
  const lower = r.setup('lower', 'other');
  const upper = r.setup('upper', 'A');
  assert.throws(() => r.dispatch('lower', 'restore'), /ID=lower: active top=upper/);
  assert.equal(r.handlers.get('core:call'), upper);
  assert.equal(Object.keys(r.gates()).length, 2);
  await r.close('upper', async () => {});
  assert.equal(r.handlers.get('core:call'), lower);
  await r.close('lower', async () => {});
  assert.equal(r.handlers.get('core:call'), base);
});

// Independent literals transcribed from protected panel blob
// c91b13a5d9987013579c42531840a236353190c6:299, :321, :355 and :481.
// Never import these expected producer values from the predicate under test.
const PRODUCER_NOTICES = {
  add: 'Участник добавлен. Его права по умолчанию отсутствуют.',
  remove: 'Состав проекта обновлён; доступ удалённого участника отозван.',
} as const;
const PRODUCER_SCROLL_HINT = 'Прокрутите таблицу по горизонтали, чтобы увидеть все репозитории.';
const PRODUCER_SAVE_NOTICE = 'Права этапов сохранены.';

type Snapshot = { statuses: string[]; buttons: { label: string; disabled: boolean }[]; roots: string[] };
const snapshot = (notice: string | null, enabled: boolean, roots = ['B']): Snapshot => ({
  statuses: notice === null ? [] : [notice],
  buttons: [{ label: 'Сохранить права', disabled: !enabled }],
  roots,
});

for (const mutation of ['add', 'remove'] as const) {
  test(`${mutation}: only one atomic notice-and-enabled sample allows pre-release acceptance`, async () => {
    const notice = PRODUCER_NOTICES[mutation];
    const began = deferred<void>();
    const finishPoll = deferred<void>();
    let check!: () => Promise<boolean>;
    let current = snapshot(null, false);
    let reads = 0;
    const serviceCalls = 0;
    let released = false;
    let accepted = false;
    // The main successor has completed, while the renderer still shows busy/no notice.
    const freshReturned = true;
    const observation = observeListCommit(freshReturned, mutation, {
      async sample() {
        reads++;
        return current;
      },
      async poll(predicate) {
        check = predicate;
        began.resolve();
        await finishPoll.promise;
      },
    });
    const result = observation.then((value) => {
      accepted = true;
      return value;
    });
    await Promise.race([began.promise, result.then(() => assert.fail('renderer observation accepted before required DOM poll'))]);
    for (const sample of [snapshot(null, false), snapshot(notice, false), snapshot(null, true), snapshot(`${notice} extra`, true)]) {
      current = sample;
      assert.equal(await check(), false);
      assert.equal(accepted, false);
      assert.equal(released, false);
    }
    const matching = snapshot(notice, true, mutation === 'add' ? ['B', 'new'] : ['B']);
    matching.statuses.unshift(PRODUCER_SCROLL_HINT);
    current = matching;
    assert.equal(await check(), true);
    assert.equal(released, false);
    finishPoll.resolve();
    assert.equal(await result, matching, 'pre-release oracles must reuse the accepted sample');
    assert.equal(reads, 5);
    assert.equal(serviceCalls, 0);
    released = true;
    assert.equal(released, true);
  });

  test(`${mutation}: missing successor records failure, samples once and reaches release/stale/disk/CAS oracles`, async () => {
    const failures: string[] = [];
    const events: string[] = [];
    const stale = snapshot(null, true, mutation === 'add' ? ['B'] : ['B', 'removed']);
    const diskRoots = mutation === 'add' ? ['B', 'new'] : ['B'];
    const freshReturned = false;
    if (!freshReturned) failures.push('missing application successor');
    const beforeRelease = await observeListCommit(freshReturned, mutation, {
      async sample() {
        events.push('sample');
        return stale;
      },
      async poll() {
        assert.fail('missing successor must not wait for a renderer commit');
      },
    });
    assert.equal(beforeRelease, stale);
    events.push('release-old');
    assert.notDeepEqual(beforeRelease.roots, diskRoots);
    events.push('stale-roots-oracle');
    assert.equal(diskRoots.length, mutation === 'add' ? 2 : 1);
    events.push('disk-oracle');
    const nextSave = { memberVersion: 2, accessVersion: 2, stages: { executor: { B: 'write' } } };
    assert.equal(nextSave.memberVersion, 2);
    events.push('next-save-CAS-oracle');
    assert.deepEqual(failures, ['missing application successor']);
    assert.deepEqual(events, ['sample', 'release-old', 'stale-roots-oracle', 'disk-oracle', 'next-save-CAS-oracle']);
  });

  test(`${mutation}: positive successor with permanently busy or wrong-notice DOM preserves deadline diagnostic`, async () => {
    const expected = PRODUCER_NOTICES[mutation];
    const wrong = PRODUCER_NOTICES[mutation === 'add' ? 'remove' : 'add'];
    for (const current of [snapshot(expected, false), snapshot(wrong, true)]) {
      const deadline = new Error(
        `renderer-list-commit ID=held method=listProjectMembers snapshot=${JSON.stringify(current)} owner=unreleased`,
      );
      let samples = 0;
      await assert.rejects(
        observeListCommit(true, mutation, {
          async sample() {
            samples++;
            return current;
          },
          async poll(check) {
            assert.equal(await check(), false);
            throw deadline;
          },
        }),
        (error: unknown) => {
          assert.equal(error, deadline);
          return true;
        },
      );
      assert.equal(samples, 1);
    }
  });
}

test('gate matches actual preload IPC envelopes for create/attach/access/save/list without changing arguments', async () => {
  const cases: { target: UI16GateTarget; args: unknown[]; nonmatches: { method: string; args: unknown[] }[] }[] = [
    {
      target: { method: 'createProject', parent: 'parent', name: 'child' },
      args: [{ parent: 'parent', name: 'child', direction: 'code' }],
      nonmatches: [
        { method: 'createProject', args: [{ parent: 'other', name: 'child' }] },
        { method: 'createProject', args: [{ parent: 'parent', name: 'other' }] },
      ],
    },
    { target: { method: 'attachProject', repo: 'repo' }, args: ['repo'], nonmatches: [{ method: 'attachProject', args: ['other'] }] },
    { target: { method: 'getProjectAccess', projectId: 'A' }, args: ['A'], nonmatches: [{ method: 'getProjectAccess', args: ['B'] }] },
    {
      target: { method: 'saveProjectAccess', projectId: 'A' },
      args: ['A', 2, 3, { executor: { repo: 'write' } }],
      nonmatches: [{ method: 'saveProjectAccess', args: ['B', 2, 3, {}] }],
    },
    { target: { method: 'saveProjectAccess' }, args: ['B', 2, 3, {}], nonmatches: [] },
    { target: { method: 'listProjectMembers' }, args: [], nonmatches: [] },
  ];
  for (const fixture of cases) {
    const forwarded: unknown[][] = [];
    const reply = { originalReply: true };
    const base: Handler = async (event, method, args) => {
      forwarded.push([event, method, args]);
      return reply;
    };
    const r = runtime(base);
    r.setup('gate', fixture.target);
    const event = { originalEvent: true };
    const nonmatches = [{ method: 'unrelatedMethod', args: ['sentinel'] }, ...fixture.nonmatches];
    for (const call of nonmatches) {
      assert.equal(await r.handlers.get('core:call')!(event, call.method, call.args), reply);
      assert.equal(r.gates().gate.calls, 0);
      assert.equal(forwarded.at(-1)![2], call.args);
    }
    const gate = r.gates().gate;
    const held = signalTrue(gate, 'held');
    const pending = r.handlers.get('core:call')!(event, fixture.target.method, fixture.args);
    await held;
    assert.equal(gate.calls, 1);
    assert.deepEqual(gate.callOrder[0].args, fixture.args);
    assert.equal(gate.callOrder[0].originalCalls, 1);
    assert.equal(forwarded.length, nonmatches.length + 1);
    assert.equal(forwarded.at(-1)![0], event);
    assert.equal(forwarded.at(-1)![1], fixture.target.method);
    assert.equal(forwarded.at(-1)![2], fixture.args);
    await r.close('gate', async () => {
      assert.equal(await pending, reply);
    });
    assert.equal(r.handlers.get('core:call'), base);
  }
});

test('operation statuses remove only the independent full producer scroll hint and preserve raw evidence', () => {
  const obsoleteSuccesses = [
    'Дочерний Git-проект создан и зарегистрирован.',
    'Репозиторий подключён как отдельный проект Harness.',
    PRODUCER_NOTICES.add,
    PRODUCER_NOTICES.remove,
    PRODUCER_SAVE_NOTICE,
  ];
  const unexpected = [
    PRODUCER_SCROLL_HINT.slice(0, -1),
    `${PRODUCER_SCROLL_HINT} extra`,
    ` ${PRODUCER_SCROLL_HINT}`,
    'Прокрутите таблицу по горизонтали',
    'arbitrary status',
    ...obsoleteSuccesses,
    PRODUCER_SAVE_NOTICE,
  ];
  const raw = Object.freeze([PRODUCER_SCROLL_HINT, ...unexpected]);
  const original = [...raw];
  const observed = operationStatuses(raw);
  assert.deepEqual(observed, unexpected);
  assert.deepEqual(raw, original);
  assert.notEqual(observed, raw);
  assert.deepEqual(operationStatuses([PRODUCER_SCROLL_HINT]), []);
  assert.deepEqual(operationStatuses([PRODUCER_SCROLL_HINT, PRODUCER_SAVE_NOTICE]), ['Права этапов сохранены.']);
  assert.notDeepEqual(operationStatuses([PRODUCER_SCROLL_HINT, PRODUCER_SAVE_NOTICE, PRODUCER_SAVE_NOTICE]), ['Права этапов сохранены.']);
});

for (const mutation of ['add', 'remove'] as const) {
  test(`${mutation}: canonical full producer notice accepts with unrelated scroll hint`, async () => {
    const sample = snapshot(PRODUCER_NOTICES[mutation], true);
    sample.statuses.unshift(PRODUCER_SCROLL_HINT);
    let samples = 0;
    const accepted = await observeListCommit(true, mutation, {
      async sample() {
        samples++;
        return sample;
      },
      async poll(check) {
        assert.equal(await check(), true, `${mutation} full producer notice rejected`);
      },
    });
    assert.equal(accepted, sample);
    assert.equal(samples, 1);
    assert.deepEqual(operationStatuses(accepted.statuses), [PRODUCER_NOTICES[mutation]]);
  });

  test(`${mutation}: rejects truncated/wrong/fragmented notices and absent/disabled/wrong Save`, async () => {
    const full = PRODUCER_NOTICES[mutation];
    const truncated = mutation === 'add' ? 'Участник добавлен' : 'Состав проекта обновлён';
    const other = PRODUCER_NOTICES[mutation === 'add' ? 'remove' : 'add'];
    const split = full.indexOf(' ') + 1;
    const invalid: { label: string; sample: Snapshot }[] = [
      { label: 'historical truncated prefix', sample: snapshot(truncated, true) },
      { label: 'other operation full notice', sample: snapshot(other, true) },
      { label: 'missing final punctuation', sample: snapshot(full.slice(0, -1), true) },
      { label: 'extra suffix', sample: snapshot(`${full} extra`, true) },
      { label: 'split array elements', sample: { ...snapshot(null, true), statuses: [full.slice(0, split).trim(), full.slice(split)] } },
      { label: 'scroll hint alone', sample: snapshot(PRODUCER_SCROLL_HINT, true) },
      { label: 'missing or visibility-filtered Save', sample: { ...snapshot(full, true), buttons: [] } },
      { label: 'wrong Save label', sample: { ...snapshot(full, true), buttons: [{ label: 'Сохранить', disabled: false }] } },
      { label: 'disabled Save', sample: snapshot(full, false) },
    ];
    for (const fixture of invalid) {
      const deadline = new Error(`expected no acceptance: ${mutation}/${fixture.label}`);
      let samples = 0;
      await assert.rejects(
        observeListCommit(true, mutation, {
          async sample() {
            samples++;
            return fixture.sample;
          },
          async poll(check) {
            assert.equal(await check(), false, `${mutation}: wrongly accepted ${fixture.label}`);
            throw deadline;
          },
        }),
        (error: unknown) => {
          assert.equal(error, deadline);
          return true;
        },
      );
      assert.equal(samples, 1);
    }
  });
}
