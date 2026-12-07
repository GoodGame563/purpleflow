import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import type { JobChatReadCatalog, JobChatReadSelection } from '@purpleflow/core';
import type { useChatJobSources } from './useChatJobSources';

const ready: JobChatReadCatalog = { state: 'ready', choices: [] };
const choice: JobChatReadSelection = {
  sources: [{ source: { id: 'source', version: 1 }, optionId: 'read', receiptId: 'receipt', input: { query: 'owner filter' } }],
  collections: ['vacancy'],
  includeText: false,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
function mount() {
  const source = fs.readFileSync(new URL('./useChatJobSources.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const slots: unknown[] = [];
  let cursor = 0;
  const cleanups: (() => void)[] = [];
  const react = {
    useRef(initial: unknown) {
      return (slots[cursor++] ??= { current: initial });
    },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (value: unknown) => (slots[index] = typeof value === 'function' ? value(slots[index]) : value)];
    },
    useEffect(effect: () => () => void) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = true;
        cleanups.push(effect());
      }
    },
  };
  const exports = {} as { useChatJobSources: typeof useChatJobSources };
  vm.runInNewContext(code, { exports, structuredClone, require: () => react });
  let context: string | null = 'A',
    busy = false,
    reads = 0;
  const pending: ReturnType<typeof deferred<JobChatReadCatalog>>[] = [];
  return {
    context(value: string | null) {
      context = value;
    },
    busy(value: boolean) {
      busy = value;
    },
    get reads() {
      return reads;
    },
    pending,
    render() {
      cursor = 0;
      return exports.useChatJobSources(
        context,
        busy,
        () => {
          reads++;
          const next = deferred<JobChatReadCatalog>();
          pending.push(next);
          return next.promise;
        },
        (catalog, value) => value === undefined || catalog?.state === 'ready',
      );
    },
    close() {
      cleanups.forEach((cleanup) => cleanup());
    },
  };
}
test('only explicit refresh reads; late A response cannot publish through A → B → A or unmount', async () => {
  const view = mount();
  assert.equal(view.render().value, undefined);
  assert.equal(view.reads, 0);
  const first = view.render().refresh();
  await view.render().refresh();
  assert.equal(view.reads, 1);
  assert.equal(view.render().loading, true);
  view.context('B');
  assert.equal(view.render().catalog, null);
  view.context('A');
  assert.equal(view.render().loading, false);
  view.pending[0].resolve(ready);
  await first;
  assert.equal(view.render().catalog, null);
  const second = view.render().refresh();
  view.pending[1].resolve(ready);
  await second;
  assert.equal(view.render().catalog?.state, 'ready');
  const third = view.render().refresh();
  view.close();
  view.pending[2].resolve({ state: 'unavailable', reason: 'late' });
  await third;
  assert.equal(view.render().catalog?.state, 'ready');
});
test('one send snapshots filters, locks edits, consumes only its selection and preserves it on failure', async () => {
  const view = mount();
  const refresh = view.render().refresh();
  view.pending[0].resolve(ready);
  await refresh;
  view.render().change(choice);
  view.render().change({ ...choice, includeText: true });
  assert.equal(view.render().value?.includeText, true);
  view.render().change(choice);
  const first = view.render().beginSend();
  assert.notEqual(first.selection, choice);
  assert.equal(
    first.selection?.sources[0].input && JSON.stringify(first.selection.sources[0].input),
    JSON.stringify(choice.sources[0].input),
  );
  view.render().change(undefined);
  assert.equal(view.render().value, choice);
  first.assertCurrent();
  first.finish(false);
  assert.equal(view.render().value, choice);
  const second = view.render().beginSend();
  second.finish(true);
  assert.equal(view.render().value, undefined);
  assert.equal(view.render().beginSend().selection, undefined);
});
test('busy, current catalog denial and a new context block selected sends; old completion cannot clear the new choice', async () => {
  const view = mount();
  let refresh = view.render().refresh();
  view.pending[0].resolve(ready);
  await refresh;
  view.render().change(choice);
  view.busy(true);
  assert.equal(view.render().blocked, true);
  assert.throws(() => view.render().beginSend());
  view.busy(false);
  const previous = view.render().beginSend();
  view.context('B');
  assert.equal(view.render().value, undefined);
  assert.throws(previous.assertCurrent);
  refresh = view.render().refresh();
  view.pending[1].resolve(ready);
  await refresh;
  view.render().change(choice);
  previous.finish(true);
  assert.equal(view.render().value, choice);
  refresh = view.render().refresh();
  assert.equal(view.render().blocked, true);
  view.pending[2].resolve({ state: 'unavailable', reason: 'revoked' });
  await refresh;
  assert.equal(view.render().value, choice);
  assert.equal(view.render().blocked, true);
  assert.throws(() => view.render().beginSend());
});
