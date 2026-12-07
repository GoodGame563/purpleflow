import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import type { ParticipationRequestRef } from '@purpleflow/core';

type Node = { type: unknown; props: Record<string, unknown> };
const text = (value: unknown): string =>
  Array.isArray(value) ? value.map(text).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
function nodes(value: unknown, predicate: (node: Node) => boolean, found: Node[] = []): Node[] {
  if (Array.isArray(value)) for (const child of value) nodes(child, predicate, found);
  else if (value && typeof value === 'object' && 'props' in value) {
    const node = value as Node;
    if (predicate(node)) found.push(node);
    nodes(node.props.children, predicate, found);
  }
  return found;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function mount() {
  const source = fs.readFileSync(new URL('./Notifications.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let cursor = 0;
  const slots: unknown[] = [],
    effects: (() => unknown)[] = [],
    timers = new Map<number, () => unknown>(),
    cleanups = new Map<number, () => void>();
  let nextTimer = 0;
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [
        slots[index],
        (value: unknown) => {
          slots[index] = typeof value === 'function' ? (value as (previous: unknown) => unknown)(slots[index]) : value;
        },
      ];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      return (slots[index] ??= { current: initial });
    },
    useEffect(effect: () => unknown, deps: unknown[]) {
      const index = cursor++,
        old = slots[index] as unknown[] | undefined;
      if (!old || old.some((value, position) => value !== deps[position])) {
        slots[index] = deps;
        effects.push(() => {
          cleanups.get(index)?.();
          const cleanup = effect();
          if (typeof cleanup === 'function') cleanups.set(index, cleanup as () => void);
        });
      }
    },
  };
  const element = (type: unknown, props: Record<string, unknown>): Node => ({ type, props });
  const exports: Record<string, (props: unknown) => Node> = {};
  vm.runInNewContext(code, {
    exports,
    require: (id: string) => {
      if (id === 'react') return react;
      if (id === 'react/jsx-runtime') return { jsx: element, jsxs: element };
      if (id.endsWith('components/ui')) return { Button: 'Button', Field: 'Field' };
      if (id.endsWith('lib/api')) return { cleanErr: (error: Error) => error.message };
      throw new Error(`Unexpected dependency ${id}`);
    },
    setTimeout: (callback: () => unknown, delay: number) => {
      assert.equal(delay, 2500);
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  });
  let server = { revision: 1, center: true, windows: false, telegramEnabled: false, telegramConnectionId: null };
  let available = true;
  let delayNext = false,
    rejectDelayed: (() => void) | undefined;
  const submissions: { revision: number; windows: boolean }[] = [];
  const api = {
    async getHarnessNotifications() {
      if (delayNext) {
        delayNext = false;
        await new Promise<void>((_resolve, reject) => {
          rejectDelayed = () => reject(new Error('Old failed read'));
        });
      }
      if (!available) throw new Error('NOTIFICATION_COORDINATOR_AUTHORITY');
      return {
        config: { ...server },
        requests: [
          {
            ref: { id: 'retained-request', project: 'local-test', version: 1, sourceSeq: 1, bindingDigest: 'a'.repeat(64) },
            state: 'open',
            source: { kind: 'graph', id: 'retained-source' },
            blocker: { reason: 'ask', link: null },
          },
        ],
        deliveries: [],
      };
    },
    async configureHarnessNotifications(_project: string, revision: number, config: Omit<typeof server, 'revision'>) {
      submissions.push({ revision, windows: config.windows });
      if (revision !== server.revision) throw new Error('Stale notification configuration');
      server = { ...config, revision: revision + 1 };
      return { ...server };
    },
  };
  const props = {
    project: 'local-test',
    api,
    connections: [],
    openRequest: async () => {},
    focusRequest: undefined as ParticipationRequestRef | undefined,
  };
  const render = () => {
    cursor = 0;
    return exports.Notifications(props);
  };
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const button = (label: string) => nodes(render(), (node) => node.type === 'Button' && text(node.props.children).startsWith(label))[0];
  const click = (label: string) => {
    const control = button(label);
    assert.ok(control, label);
    (control.props.onClick as () => void)();
  };
  const edit = (checked: boolean) =>
    (nodes(render(), (node) => node.type === 'input')[1].props.onChange as (event: unknown) => void)({ target: { checked } });
  const checked = () => nodes(render(), (node) => node.type === 'input')[1].props.checked;
  return {
    render,
    tick,
    button,
    click,
    edit,
    checked,
    props,
    api,
    submissions,
    start() {
      render();
      effects.splice(0).forEach((effect) => effect());
    },
    dispose() {
      cleanups.forEach((cleanup) => cleanup());
      cleanups.clear();
    },
    poll() {
      const entry = timers.entries().next().value;
      assert.ok(entry, 'one scheduled poll');
      const [id, callback] = entry;
      timers.delete(id);
      callback();
    },
    scheduled: () => timers.size,
    get server() {
      return server;
    },
    set server(value: typeof server) {
      server = value;
    },
    get available() {
      return available;
    },
    set available(value: boolean) {
      available = value;
    },
    get delayNext() {
      return delayNext;
    },
    set delayNext(value: boolean) {
      delayNext = value;
    },
    rejectDelayed() {
      assert.ok(rejectDelayed);
      rejectDelayed();
    },
  };
}

test('a center-only target focuses its exact row after the asynchronous first view, once across later polls', async (t) => {
  const f = mount();
  t.after(() => f.dispose());
  f.props.focusRequest = { id: 'retained-request', project: 'local-test', version: 1, sourceSeq: 1, bindingDigest: 'a'.repeat(64) };
  let scrolls = 0;
  const attach = () => {
    for (const node of nodes(f.render(), (node) => node.props.id === 'harness-request-retained-request'))
      (node.props.ref as (element: unknown) => void)({ scrollIntoView: () => scrolls++ });
  };
  f.start();
  attach();
  assert.equal(scrolls, 0);
  await f.tick();
  attach();
  assert.equal(scrolls, 1);
  f.poll();
  await f.tick();
  attach();
  assert.equal(scrolls, 1);
  f.props.focusRequest = { ...f.props.focusRequest, version: 2 };
  attach();
  assert.equal(scrolls, 1);
});

test('real notification form preserves a dirty draft and recovers a revision conflict through explicit rebase or reload', async (t) => {
  const f = mount(),
    { tick, edit, checked, button, click, submissions, render } = f;
  t.after(() => f.dispose());
  f.start();
  await tick();
  edit(true);
  f.server = { ...f.server, revision: 2 };
  f.poll();
  await tick();
  assert.equal(checked(), true);
  assert.equal(button('Сохранить каналы').props.disabled, true);
  click('Сохранить каналы');
  await tick();
  assert.equal(submissions.length, 0);
  click('Использовать мои значения с версией 2');
  assert.equal(checked(), true);
  assert.equal(submissions.length, 0);
  click('Сохранить каналы');
  await tick();
  assert.deepEqual(submissions, [{ revision: 2, windows: true }]);
  assert.equal(f.server.revision, 3);
  edit(false);
  f.server = { ...f.server, revision: 4 };
  f.poll();
  await tick();
  assert.equal(checked(), false);
  click('Загрузить настройки сервера и заменить черновик');
  assert.equal(checked(), true);
  assert.equal(submissions.length, 1);
  // A new server race still goes through CAS; rebase is not an implicit permission to overwrite later revisions.
  edit(false);
  f.server = { ...f.server, revision: 5 };
  click('Сохранить каналы');
  await tick();
  f.poll();
  await tick();
  assert.deepEqual(submissions, [
    { revision: 2, windows: true },
    { revision: 4, windows: false },
  ]);
  assert.equal(f.server.revision, 5);
  assert.equal(button('Сохранить каналы').props.disabled, true);
  assert.ok(JSON.stringify(render()).includes('retained-request'));
  const dirtyBeforeFailure = checked(),
    submissionsBeforeFailure = submissions.length;
  f.available = false;
  f.poll();
  await tick();
  assert.equal(JSON.stringify(render()).includes('retained-request'), false);
  assert.equal(checked(), dirtyBeforeFailure);
  assert.equal(button('Сохранить каналы').props.disabled, true);
  click('Сохранить каналы');
  await tick();
  assert.equal(submissions.length, submissionsBeforeFailure);
  f.available = true;
  f.poll();
  await tick();
  assert.ok(JSON.stringify(render()).includes('retained-request'));
  assert.equal(checked(), dirtyBeforeFailure);
  f.delayNext = true;
  f.poll();
  click('Открыть точный запрос'); // A newer explicit read may overlap the single pending background read.
  await tick();
  f.rejectDelayed();
  await tick();
  assert.ok(JSON.stringify(render()).includes('retained-request'));
  assert.equal(checked(), dirtyBeforeFailure);
});

test('a stale post-action GET failure preserves the newer poll snapshot; a current GET failure still clears it', async (t) => {
  const f = mount();
  t.after(() => f.dispose());
  f.start();
  await f.tick();
  f.edit(true);
  f.delayNext = true;
  f.click('Открыть точный запрос');
  await f.tick();
  f.poll();
  await f.tick();
  assert.ok(JSON.stringify(f.render()).includes('retained-request'));
  f.rejectDelayed();
  await f.tick();
  assert.ok(JSON.stringify(f.render()).includes('retained-request'));
  assert.equal(JSON.stringify(f.render()).includes('Old failed read'), false);
  assert.equal(f.checked(), true);
  assert.equal(f.button('Сохранить каналы').props.busy, false);
  f.delayNext = true;
  f.click('Открыть точный запрос');
  await f.tick();
  f.rejectDelayed();
  await f.tick();
  assert.equal(JSON.stringify(f.render()).includes('retained-request'), false);
  assert.ok(JSON.stringify(f.render()).includes('Old failed read'));
  assert.equal(f.checked(), true);
  assert.equal(f.button('Сохранить каналы').props.disabled, true);
  f.poll();
  await f.tick();
  assert.ok(JSON.stringify(f.render()).includes('retained-request'));
  assert.equal(JSON.stringify(f.render()).includes('Old failed read'), false);
});

test('slow background replies are displayed and only one poll is issued before the next completion', async (t) => {
  const f = mount(),
    fast = f.api.getHarnessNotifications,
    replies: Array<ReturnType<typeof deferred>> = [];
  t.after(() => f.dispose());
  f.api.getHarnessNotifications = async () => {
    const reply = deferred();
    replies.push(reply);
    await reply.promise;
    return fast();
  };
  f.start();
  let displayed = 0;
  for (let i = 0; i < 5; i++) {
    assert.equal(replies.length, i + 1);
    assert.equal(f.scheduled(), 0, 'no next poll while the current response takes longer than its period');
    await f.tick();
    assert.equal(replies.length, i + 1);
    replies[i].resolve();
    await f.tick();
    if (JSON.stringify(f.render()).includes('retained-request')) displayed++;
    assert.equal(f.scheduled(), 1);
    if (i < 4) f.poll();
  }
  assert.equal(displayed, 5);
  assert.equal(replies.length, 5);
  f.dispose();
  assert.equal(f.scheduled(), 0);
  console.log('SLOW_POLL', JSON.stringify({ successfulReplies: 5, totalIssued: replies.length, displayed }));
});

test('current mutation failure survives newer poll success and invalidates reads issued before the failure', async (t) => {
  const f = mount(),
    mutation = deferred(),
    oldRead = deferred(),
    fast = f.api.getHarnessNotifications;
  t.after(() => f.dispose());
  let delay = false;
  f.api.getHarnessNotifications = async () => {
    if (delay) {
      delay = false;
      await oldRead.promise;
    }
    return fast();
  };
  f.api.configureHarnessNotifications = async () => {
    await mutation.promise;
    throw new Error('Current CAS conflict');
  };
  f.start();
  await f.tick();
  f.edit(true);
  f.click('Сохранить каналы');
  await f.tick();
  f.server = { ...f.server, revision: 2 };
  f.poll();
  await f.tick();
  assert.ok(JSON.stringify(f.render()).includes('retained-request'));
  delay = true;
  f.poll();
  await f.tick();
  mutation.resolve();
  await f.tick();
  assert.equal(JSON.stringify(f.render()).includes('retained-request'), false);
  assert.ok(JSON.stringify(f.render()).includes('Current CAS conflict'));
  assert.equal(f.checked(), true);
  oldRead.resolve();
  await f.tick();
  assert.equal(JSON.stringify(f.render()).includes('retained-request'), false, 'a pre-failure poll cannot restore a denied snapshot');
  assert.ok(JSON.stringify(f.render()).includes('Current CAS conflict'));
  f.poll();
  await f.tick();
  assert.ok(JSON.stringify(f.render()).includes('retained-request'));
  assert.ok(JSON.stringify(f.render()).includes('Current CAS conflict'), 'a later successful poll cannot dismiss the mutation error');
  assert.equal(f.checked(), true);
  f.click('Использовать мои значения с версией 2');
  assert.equal(JSON.stringify(f.render()).includes('Current CAS conflict'), false);
  assert.equal(f.checked(), true);
});

test('a project generation change cancels its scheduled poll and ignores late action reads and failures', async (t) => {
  const f = mount();
  t.after(() => f.dispose());
  f.start();
  await f.tick();
  f.delayNext = true;
  f.click('Открыть точный запрос');
  await f.tick();
  f.props.project = 'next-project';
  f.start();
  await f.tick();
  f.edit(true);
  assert.equal(f.scheduled(), 1);
  f.rejectDelayed();
  await f.tick();
  assert.ok(JSON.stringify(f.render()).includes('retained-request'));
  assert.equal(JSON.stringify(f.render()).includes('Old failed read'), false);
  assert.equal(f.checked(), true);
  assert.equal(f.button('Сохранить каналы').props.busy, false);
  assert.equal(f.scheduled(), 1);
});
