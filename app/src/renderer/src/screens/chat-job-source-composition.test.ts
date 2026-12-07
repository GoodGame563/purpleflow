import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import type { JobChatReadSelection } from '@purpleflow/core';

type Node = { type: unknown; props: Record<string, unknown> };
function nodes(value: unknown, predicate: (node: Node) => boolean, parents: Node[] = [], found: { node: Node; parents: Node[] }[] = []) {
  if (Array.isArray(value)) for (const child of value) nodes(child, predicate, parents, found);
  else if (value && typeof value === 'object' && 'props' in value) {
    const node = value as Node;
    if (predicate(node)) found.push({ node, parents });
    nodes(node.props.children, predicate, [...parents, node], found);
  }
  return found;
}
const selection: JobChatReadSelection = {
  sources: [{ source: { id: 'qualified-source', version: 1 }, optionId: 'read', receiptId: 'proof', input: { query: 'confirmed' } }],
  collections: ['vacancy'],
  includeText: false,
};
function mount(initialId: string | null = 'A') {
  const slots: unknown[] = [],
    effects: (() => void)[] = [],
    cleanups = new Map<number, () => void>();
  let cursor = 0;
  const react = {
    useRef(initial: unknown) {
      return (slots[cursor++] ??= { current: initial });
    },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (value: unknown) => (slots[index] = typeof value === 'function' ? value(slots[index]) : value)];
    },
    useEffect(effect: () => unknown, deps: unknown[]) {
      const index = cursor++,
        previous = slots[index] as unknown[] | undefined;
      if (!previous || deps.some((value, position) => value !== previous[position])) {
        slots[index] = deps;
        effects.push(() => {
          cleanups.get(index)?.();
          const cleanup = effect();
          if (typeof cleanup === 'function') cleanups.set(index, cleanup as () => void);
        });
      }
    },
    useLayoutEffect() {},
    useMemo: (compute: () => unknown) => compute(),
  };
  const messages = new Map<string, object>();
  const chat = (id: string) => ({ id, agent: 'codex', projectPath: `/project-${id}`, model: '', edits: true, messages: [], title: id });
  for (const id of ['A', 'B']) messages.set(id, chat(id));
  let props = { chatId: initialId ?? undefined, initialProject: '/draft', initialText: 'owner draft' };
  const calls: { method: string; args: unknown[] }[] = [];
  let sendWait = Promise.resolve(),
    createWait = Promise.resolve(),
    refuseSend = false;
  const core = {
    listProjects: async () => [],
    chatDefaultModel: async () => '',
    getChat: async (id: string) => ({ chat: messages.get(id), busy: false }),
    getChatJobReadCatalog: async (id: string) => {
      calls.push({ method: 'catalog', args: [id] });
      return { state: 'ready', choices: [] };
    },
    createChat: async (options: object) => {
      calls.push({ method: 'create', args: [options] });
      await createWait;
      const created = { ...chat('created'), ...options };
      messages.set('created', created);
      return created;
    },
    sendChat: async (...args: unknown[]) => {
      calls.push({ method: 'send', args });
      await sendWait;
      if (refuseSend) throw Error('Selected sources unavailable before runner');
    },
  };
  const element = (type: unknown, props: Record<string, unknown>): Node => ({ type, props });
  const hooks: { useChatJobSources?: unknown } = {};
  const load = (path: URL) => {
    const code = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    const stubs: Record<string, unknown> = {
      '../lib/api': { bridge: { core }, cleanErr: (error: Error) => error.message },
      '../lib/store': {
        useStore: () => ({
          state: { settings: { agents: { executor: 'codex' }, enabledAgents: ['codex'] } },
          go: (route: { chatId?: string }) => {
            calls.push({ method: 'go', args: [route] });
            props = { ...props, chatId: route.chatId };
          },
        }),
        onCoreEvent: () => () => {},
      },
      '../lib/useChatJobSources': hooks,
      './ChatJobSources': {
        ChatJobSources: 'ChatJobSources',
        jobChatReadSelectionCurrent: (catalog: { state: string } | null, value: unknown) => !value || catalog?.state === 'ready',
      },
      './ChatSide': { useChatChanged: () => null, useSideWidth: () => ({}), useSideExit: () => [null, false] },
      '../lib/tools': { enabledList: () => ['codex'] },
      '../lib/effort': { EFFORT_LEVELS: { codex: [] }, effortOptions: () => [], effortOf: () => '' },
      '../lib/chatAccess': { accessOf: () => 'edits', ACCESS_OPTIONS: [] },
      '../lib/pickElement': { expandPicks: (value: string) => value },
      '../lib/mentions': { mentionSegments: () => [] },
      '../lib/format': { shortPath: (value: string) => value },
      '../lib/useModelOptions': { useModelOptions: () => [] },
      './ChatMentions': { useMentions: () => ({ onInput() {}, skillNames: [], menu: null }) },
      '../lib/chatWeb': { useChatWeb: () => ({ agentOpened: 0 }) },
      '../components/ChatTitle': { useTypedTitle: (value: string) => value },
    };
    vm.runInNewContext(code, {
      exports,
      structuredClone,
      Uint8Array,
      URL,
      window: { addEventListener() {}, removeEventListener() {} },
      localStorage: { getItem: () => null },
      require: (id: string) => {
        if (id === 'react') return react;
        if (id === 'react/jsx-runtime') return { jsx: element, jsxs: element };
        return stubs[id] ?? {};
      },
    });
    return exports;
  };
  hooks.useChatJobSources = load(new URL('../lib/useChatJobSources.ts', import.meta.url)).useChatJobSources;
  const screen = load(new URL('./Chat.tsx', import.meta.url)).ChatScreen as (props: object) => Node;
  const render = () => {
    cursor = 0;
    const result = screen(props);
    while (effects.length) effects.shift()!();
    return result;
  };
  const find = (type: string) => nodes(render(), (node) => node.type === type)[0]?.node;
  const settle = async () => {
    await new Promise<void>((done) => setImmediate(done));
    return render();
  };
  return {
    render,
    settle,
    find,
    calls,
    refuseSend() {
      refuseSend = true;
    },
    holdSend() {
      let release!: () => void;
      sendWait = new Promise<void>((done) => (release = done));
      return release;
    },
    holdCreate() {
      let release!: () => void;
      createWait = new Promise<void>((done) => (release = done));
      return release;
    },
    unmount() {
      cleanups.forEach((cleanup) => cleanup());
    },
    route(id: string) {
      props = { ...props, chatId: id };
      render();
    },
    async select() {
      (find('ChatJobSources').props.onRefresh as () => void)();
      await settle();
      (find('ChatJobSources').props.onChange as (value: unknown) => void)(selection);
      render();
    },
    submit() {
      (find('form').props.onSubmit as (event: unknown) => void)({ preventDefault() {} });
    },
  };
}
test('actual ChatScreen mounts source form outside composer and sends one selected request then ordinary chat', async () => {
  const view = mount();
  view.render();
  await view.settle();
  assert.equal(view.calls.length, 0);
  const picker = nodes(view.render(), (node) => node.type === 'ChatJobSources')[0];
  assert.ok(picker);
  assert.equal(
    picker.parents.some((parent) => parent.type === 'form'),
    false,
  );
  await view.select();
  assert.equal(view.calls.filter((call) => call.method === 'catalog').length, 1);
  view.submit();
  await view.settle();
  const sent = view.calls.find((call) => call.method === 'send');
  assert.ok(sent);
  assert.equal(sent.args[0], 'A');
  assert.deepEqual(sent.args[3], selection);
  assert.equal(view.find('ChatJobSources').props.value, undefined);
  (view.find('textarea').props.onChange as (event: unknown) => void)({ target: { value: 'ordinary next request' } });
  view.submit();
  await view.settle();
  assert.equal(view.calls.filter((call) => call.method === 'send').at(-1)?.args[3], undefined);
});
test('actual ChatScreen refuses selected send after navigation during attachment preparation, including A → B → A', async () => {
  const view = mount();
  view.render();
  await view.settle();
  await view.select();
  let finish!: (value: ArrayBuffer) => void;
  const file = { name: 'local.txt', size: 1, type: 'text/plain', arrayBuffer: () => new Promise<ArrayBuffer>((done) => (finish = done)) };
  const input = nodes(view.render(), (node) => node.type === 'input' && node.props.type === 'file')[0].node;
  (input.props.onChange as (event: unknown) => void)({ target: { files: [file], value: 'local.txt' } });
  view.submit();
  view.route('B');
  await view.settle();
  view.route('A');
  await view.settle();
  finish(new ArrayBuffer(1));
  await view.settle();
  assert.equal(view.calls.filter((call) => call.method === 'send').length, 0);
  assert.equal(view.find('ChatJobSources').props.value, undefined);
  assert.equal(view.find('textarea').props.value, 'owner draft');
});
test('new draft explicitly creates an empty chat without sending or selecting and preserves typed message', async () => {
  const view = mount(null);
  view.render();
  await view.settle();
  const create = nodes(view.render(), (node) => node.props.children === 'Создать чат для выбора источников')[0].node;
  (create.props.onClick as () => void)();
  await view.settle();
  await view.settle();
  assert.equal(view.calls.filter((call) => call.method === 'create').length, 1);
  assert.equal(view.calls.filter((call) => call.method === 'send' || call.method === 'catalog').length, 0);
  assert.equal(view.find('textarea').props.value, 'owner draft');
  assert.equal(view.find('ChatJobSources').props.value, undefined);
});
test('a successful selected send consumes the choice while preserving newly typed text and newly attached files', async () => {
  const view = mount();
  view.render();
  await view.settle();
  await view.select();
  const release = view.holdSend();
  view.submit();
  await view.settle();
  (view.find('textarea').props.onChange as (event: unknown) => void)({ target: { value: 'new unsent draft' } });
  const input = nodes(view.render(), (node) => node.type === 'input' && node.props.type === 'file')[0].node;
  (input.props.onChange as (event: unknown) => void)({
    target: { files: [{ name: 'new-unsent.txt', size: 1, type: 'text/plain' }], value: 'new-unsent.txt' },
  });
  release();
  await view.settle();
  assert.equal(view.find('textarea').props.value, 'new unsent draft');
  assert.equal(view.find('ChatJobSources').props.value, undefined);
  assert.equal(nodes(view.render(), (node) => node.type === 'span' && node.props.children === 'new-unsent.txt').length, 1);
});
test('an empty-chat creation that finishes after unmount never navigates the owner away from the new screen', async () => {
  const view = mount(null);
  view.render();
  await view.settle();
  const release = view.holdCreate();
  const create = nodes(view.render(), (node) => node.props.children === 'Создать чат для выбора источников')[0].node;
  (create.props.onClick as () => void)();
  view.unmount();
  release();
  await view.settle();
  assert.equal(view.calls.filter((call) => call.method === 'create').length, 1);
  assert.equal(view.calls.filter((call) => call.method === 'go' || call.method === 'send' || call.method === 'catalog').length, 0);
});
test('the actual composer independently refuses an oversized selection even if its child validator accepts it', async () => {
  const view = mount();
  view.render();
  await view.settle();
  await view.select();
  (view.find('ChatJobSources').props.onChange as (value: unknown) => void)({
    ...selection,
    sources: Array.from({ length: 9 }, (_, index) => ({ ...selection.sources[0], source: { id: `source-${index}`, version: 1 } })),
  });
  const button = nodes(view.render(), (node) => node.props.className === 'chat-send')[0].node;
  assert.equal(button.props.disabled, true);
  view.submit();
  await view.settle();
  assert.equal(view.calls.filter((call) => call.method === 'send').length, 0);
});
test('a rejected selected send retains the real composer text, files and filters for owner correction', async () => {
  const view = mount();
  view.render();
  await view.settle();
  await view.select();
  const input = nodes(view.render(), (node) => node.type === 'input' && node.props.type === 'file')[0].node;
  (input.props.onChange as (event: unknown) => void)({
    target: {
      files: [{ name: 'facts.txt', size: 1, type: 'text/plain', arrayBuffer: async () => new ArrayBuffer(1) }],
      value: 'facts.txt',
    },
  });
  view.refuseSend();
  view.submit();
  await view.settle();
  assert.equal(view.find('textarea').props.value, 'owner draft');
  assert.equal(view.find('ChatJobSources').props.value, selection);
  assert.equal(nodes(view.render(), (node) => node.type === 'span' && node.props.children === 'facts.txt').length, 1);
  assert.equal(view.find('ChatJobSources').props.disabled, false);
});
