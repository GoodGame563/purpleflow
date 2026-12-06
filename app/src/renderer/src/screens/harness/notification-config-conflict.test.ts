import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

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

test('real notification form preserves a dirty draft and recovers a revision conflict through explicit rebase or reload', async () => {
  const source = fs.readFileSync(new URL('./Notifications.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let cursor = 0;
  const slots: unknown[] = [],
    effects: (() => unknown)[] = [],
    timers: (() => unknown)[] = [];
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
        effects.push(effect);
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
    setInterval: (callback: () => unknown) => {
      timers.push(callback);
      return 1;
    },
    clearInterval() {},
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
        requests: [{ ref: { id: 'retained-request', version: 1 }, state: 'open', blocker: { reason: 'ask', link: null } }],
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
  const props = { project: 'local-test', api, connections: [], openRequest: async () => {} };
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
  render();
  effects.splice(0).forEach((effect) => effect());
  await tick();
  edit(true);
  server = { ...server, revision: 2 };
  timers[0]();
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
  assert.equal(server.revision, 3);
  edit(false);
  server = { ...server, revision: 4 };
  timers[0]();
  await tick();
  assert.equal(checked(), false);
  click('Загрузить настройки сервера и заменить черновик');
  assert.equal(checked(), true);
  assert.equal(submissions.length, 1);
  // A new server race still goes through CAS; rebase is not an implicit permission to overwrite later revisions.
  edit(false);
  server = { ...server, revision: 5 };
  click('Сохранить каналы');
  await tick();
  timers[0]();
  await tick();
  assert.deepEqual(submissions, [
    { revision: 2, windows: true },
    { revision: 4, windows: false },
  ]);
  assert.equal(server.revision, 5);
  assert.equal(button('Сохранить каналы').props.disabled, true);
  assert.ok(JSON.stringify(render()).includes('retained-request'));
  const dirtyBeforeFailure = checked(),
    submissionsBeforeFailure = submissions.length;
  available = false;
  timers[0]();
  await tick();
  assert.equal(JSON.stringify(render()).includes('retained-request'), false);
  assert.equal(checked(), dirtyBeforeFailure);
  assert.equal(button('Сохранить каналы').props.disabled, true);
  click('Сохранить каналы');
  await tick();
  assert.equal(submissions.length, submissionsBeforeFailure);
  available = true;
  timers[0]();
  await tick();
  assert.ok(JSON.stringify(render()).includes('retained-request'));
  assert.equal(checked(), dirtyBeforeFailure);
  delayNext = true;
  timers[0]();
  timers[0]();
  await tick();
  rejectDelayed!();
  await tick();
  assert.ok(JSON.stringify(render()).includes('retained-request'));
  assert.equal(checked(), dirtyBeforeFailure);
});
