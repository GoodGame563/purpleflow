import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import type { SiteBrief, SiteAutomationApi } from '../../../../../../core/src/model/site-automation.js';
import type { SiteAutomationTaskView } from '../../../../../../core/src/model/site-automation-owner.js';
import type { SiteTaskRef } from '../../../../../../core/src/model/site-automation-tasks.js';
import { SiteAutomationWizard as SiteAutomationStore } from '../../../../../../core/src/sites/automation-wizard.js';

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
type Props = {
  projectId: string;
  active?: boolean;
  api: SiteAutomationApi;
  onPrepare?: (brief: SiteBrief) => Promise<SiteAutomationTaskView>;
  onLookup?: (ref: SiteTaskRef) => Promise<SiteAutomationTaskView>;
  onOpenTask?: (ref: SiteTaskRef) => void;
};
type EventHandler = (event: { target: { value: string } }) => void;
function harness(props: Props) {
  const slots: unknown[] = [];
  let cursor = 0;
  const effects: (() => void | (() => void))[] = [];
  const effectSlots = new Set<number>();
  const equalDependencies = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[index],
        (value: unknown) => {
          slots[index] = typeof value === 'function' ? value(slots[index]) : value;
        },
      ];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      return (slots[index] ??= { current: initial });
    },
    useCallback(callback: unknown, dependencies: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { callback: unknown; dependencies: unknown[] } | undefined;
      if (!previous || !equalDependencies(previous.dependencies, dependencies)) slots[index] = { callback, dependencies };
      return (slots[index] as { callback: unknown }).callback;
    },
    useEffect(effect: () => void | (() => void), dependencies: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { dependencies: unknown[]; cleanup?: () => void } | undefined;
      if (!previous || !equalDependencies(previous.dependencies, dependencies)) {
        effects.push(() => {
          previous?.cleanup?.();
          const cleanup = effect();
          slots[index] = { dependencies, cleanup };
        });
        effectSlots.add(index);
      }
    },
  };
  const element = (type: unknown, elementProps: Element['props']) => ({ type, props: elementProps });
  const exports: { SiteAutomationWizard?: (props: Props) => Element } = {};
  const file = new URL('./SiteAutomationWizard.tsx', import.meta.url);
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(source, {
    exports,
    require: (id: string) =>
      id === 'react'
        ? react
        : id === 'react/jsx-runtime'
          ? { jsx: element, jsxs: element }
          : { Button: 'Button', Field: 'Field', Input: 'Input' },
    JSON,
  });
  let tree: Element;
  const render = (flushEffects = true) => {
    cursor = 0;
    const root = exports.SiteAutomationWizard!(props);
    tree = (root.type as (props: unknown) => Element)(root.props);
    if (flushEffects)
      effects.splice(0).forEach((effect) => {
        const cleanup = effect();
        if (cleanup) throw new Error('effect cleanup must belong to its dependency slot');
      });
  };
  const findAll = (value: unknown, predicate: (node: Element) => boolean): Element[] => {
    if (Array.isArray(value)) return value.flatMap((item) => findAll(item, predicate));
    if (!value || typeof value !== 'object' || !('props' in value)) return [];
    const node = value as Element;
    return [...(predicate(node) ? [node] : []), ...findAll(node.props.children, predicate)];
  };
  const button = (label: string) => findAll(tree, (node) => node.type === 'Button' && node.props.children === label)[0].props;
  const choose = (id: string) =>
    (findAll(tree, (node) => node.type === 'select')[0].props.onChange as EventHandler)({ target: { value: id } });
  const goal = () => findAll(tree, (node) => node.type === 'textarea')[0].props;
  const settle = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    render();
  };
  const text = (value: unknown): string =>
    Array.isArray(value)
      ? value.map(text).join(' ')
      : value && typeof value === 'object' && 'props' in value
        ? text((value as Element).props.children)
        : typeof value === 'string' || typeof value === 'number'
          ? String(value)
          : '';
  return {
    render,
    button,
    choose,
    goal,
    url: () => findAll(tree, (node) => node.type === 'Input')[0].props,
    settle,
    text: () => text(tree),
    dispose: () => effectSlots.forEach((index) => (slots[index] as { cleanup?: () => void }).cleanup?.()),
  };
}
const row = (): SiteBrief => ({
  id: 'brief-1',
  projectId: 'project-a',
  revision: 1,
  url: 'https://example.org/news',
  goal: 'Собрать новости',
  operations: [{ id: 'collect', title: 'Сбор', access: 'read' }],
  task: null,
  package: null,
  connectionId: null,
  incidentId: null,
  createdAt: '2026-12-06T00:00:00Z',
});

test('a committed new brief with a lost reply stays held across refresh until the owner explicitly selects it or starts a separate brief', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-form-save-'));
  const store = new SiteAutomationStore(dir, { assertProject() {} });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let lost = true,
    saves = 0;
  const props: Props = {
    projectId: 'project-a',
    api: {
      listSiteAutomations: (project) => store.listSiteAutomations(project),
      saveSiteAutomation: async (project, value, revision) => {
        saves++;
        const saved = await store.saveSiteAutomation(project, value, revision);
        if (lost) {
          lost = false;
          throw Error('response lost after commit');
        }
        return saved;
      },
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  (view.url().onChange as EventHandler)({ target: { value: 'https://example.org/news' } });
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Read public news' } });
  view.render();
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  const first = (await store.listSiteAutomations('project-a'))[0];
  assert.equal(first.revision, 1);
  assert.equal(saves, 1);
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.button('Сохранить заявку').disabled, true);
  assert.match(view.text(), /Создание новой заявки ещё не подтверждено/);
  (view.goal().onChange as EventHandler)({ target: { value: 'Keep my unconfirmed draft' } });
  view.render();
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Keep my unconfirmed draft');
  assert.equal(saves, 1);
  assert.equal((await store.listSiteAutomations('project-a')).length, 1);
  view.choose(first.id);
  view.render();
  assert.equal(view.goal().value, first.goal);
  (view.goal().onChange as EventHandler)({ target: { value: 'Explicit edit of the retained brief' } });
  view.render();
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  assert.equal(saves, 2);
  assert.equal((await store.listSiteAutomations('project-a'))[0].revision, 2);
  (view.button('Новая заявка').onClick as () => void)();
  view.render();
  assert.equal(view.url().value, '');
  assert.equal(view.goal().value, '');
  (view.url().onChange as EventHandler)({ target: { value: 'https://example.org/other' } });
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Explicit new brief' } });
  view.render();
  assert.equal(view.button('Сохранить заявку').disabled, false);
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  assert.equal((await store.listSiteAutomations('project-a')).length, 2);
});

test('current installed-package metadata replaces the selected snapshot and disappears on clear or unavailable refresh without changing dirty input', async () => {
  let brief: SiteBrief = { ...row(), package: { gitSha: 'a'.repeat(40), digest: '1'.repeat(64), directory: 'integrations/site' } },
    denied = false;
  const view = harness({
    projectId: brief.projectId,
    api: {
      listSiteAutomations: async () => {
        if (denied) throw Error('ACCESS');
        return [brief];
      },
      saveSiteAutomation: async () => brief,
    },
  });
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  assert.match(view.text(), new RegExp(`Пакет: Git ${'a'.repeat(40)}`));
  (view.goal().onChange as EventHandler)({ target: { value: 'Keep this draft' } });
  view.render();
  brief = { ...brief, package: { ...brief.package!, gitSha: 'b'.repeat(40) } };
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Keep this draft');
  assert.doesNotMatch(view.text(), new RegExp('a'.repeat(40)));
  assert.match(view.text(), new RegExp(`Пакет: Git ${'b'.repeat(40)}`));
  brief = { ...brief, package: null };
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Keep this draft');
  assert.doesNotMatch(view.text(), new RegExp('b'.repeat(40)));
  brief = { ...brief, package: { gitSha: 'c'.repeat(40), digest: '1'.repeat(64), directory: 'integrations/site' } };
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.match(view.text(), new RegExp(`Пакет: Git ${'c'.repeat(40)}`));
  denied = true;
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Keep this draft');
  assert.doesNotMatch(view.text(), new RegExp('c'.repeat(40)));
  assert.match(view.text(), /Сведения о пакете не подтверждены/);
});

test('a fixed INVALID new-save rejection permits correcting input without an uncertain-create hold', async () => {
  let saves = 0;
  const view = harness({
    projectId: 'project-a',
    api: {
      listSiteAutomations: async () => [],
      saveSiteAutomation: async () => {
        saves++;
        throw Error('INVALID');
      },
    },
  });
  view.render();
  await view.settle();
  (view.url().onChange as EventHandler)({ target: { value: 'https://example.org/news' } });
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Read public news' } });
  view.render();
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  assert.equal(saves, 1);
  assert.equal(view.button('Сохранить заявку').disabled, false);
  assert.doesNotMatch(view.text(), /Создание новой заявки ещё не подтверждено/);
});

test('fixed INVALID and CONFLICT survive only the exact known Electron core:call envelopes', async () => {
  for (const code of ['INVALID', 'CONFLICT'])
    for (const prefix of ["Error invoking remote method 'core:call': Error: ", "Error invoking remote method 'core:call': "]) {
      const brief = row();
      let saves = 0;
      const view = harness({
        projectId: brief.projectId,
        api: {
          listSiteAutomations: async () => (code === 'CONFLICT' ? [brief] : []),
          saveSiteAutomation: async () => {
            saves++;
            throw Error(prefix + code);
          },
        },
      });
      view.render();
      await view.settle();
      if (code === 'CONFLICT') {
        view.choose(brief.id);
        view.render();
      }
      (view.goal().onChange as EventHandler)({ target: { value: 'My retained draft' } });
      view.render();
      (view.button('Сохранить заявку').onClick as () => void)();
      await view.settle();
      assert.equal(saves, 1);
      assert.equal(view.goal().value, 'My retained draft');
      assert.match(view.text(), code === 'INVALID' ? /Проверьте публичный HTTPS-адрес/ : /Заявка изменилась/);
      assert.doesNotMatch(view.text(), /Error invoking remote method|Создание новой заявки ещё не подтверждено/);
      if (code === 'INVALID') {
        assert.equal(view.button('Сохранить заявку').disabled, false);
        (view.button('Сохранить заявку').onClick as () => void)();
        await view.settle();
        assert.equal(saves, 2);
      } else assert.equal(view.button('Сохранить заявку').disabled, true);
    }
});

test('near-matching wrapped diagnostics after an actual SQLite commit remain unknown and cannot release the new-create hold', async (t) => {
  for (const message of [
    'Unexpected failure INVALID',
    "Error invoking remote method 'core:call': Error: INVALID after commit",
    "Error invoking remote method 'core:call': Error: INVALID\n",
    "Error invoking remote method 'other:call': Error: INVALID",
    "Error invoking remote method 'core:call': Error: CONFLICT while publishing",
    "Error invoking remote method 'core:call': Error: Error: INVALID",
    "Error invoking remote method 'core:call': Error: ACCESS",
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-form-ipc-'));
    const store = new SiteAutomationStore(dir, { assertProject() {} });
    t.after(() => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let saves = 0;
    const view = harness({
      projectId: 'project-a',
      api: {
        listSiteAutomations: (project) => store.listSiteAutomations(project),
        saveSiteAutomation: async (project, value, revision) => {
          saves++;
          await store.saveSiteAutomation(project, value, revision);
          throw Error(message);
        },
      },
    });
    view.render();
    await view.settle();
    (view.url().onChange as EventHandler)({ target: { value: 'https://example.org/news' } });
    view.render();
    (view.goal().onChange as EventHandler)({ target: { value: 'Read public news' } });
    view.render();
    (view.button('Сохранить заявку').onClick as () => void)();
    await view.settle();
    assert.match(view.text(), /Сохранение не подтверждено/);
    assert.doesNotMatch(view.text(), /Error invoking remote method|Unexpected failure|while publishing|after commit/);
    (view.button('Обновить список').onClick as () => void)();
    await view.settle();
    assert.equal(view.button('Сохранить заявку').disabled, true, message);
    (view.button('Сохранить заявку').onClick as () => void)();
    await view.settle();
    assert.equal(saves, 1, message);
    assert.equal((await store.listSiteAutomations('project-a')).length, 1, message);
    assert.equal(view.goal().value, 'Read public news');
  }
});
const linked = (
  brief: SiteBrief,
  state: NonNullable<SiteBrief['task']>['state'] = 'running',
): Extract<SiteAutomationTaskView, { state: 'linked' }> => ({
  state: 'linked',
  ref: { automationId: brief.id, briefRevision: brief.revision, requestKey: 'request-1' },
  task: { requestKey: 'request-1', runId: 'run-1', state },
  candidate: null,
});
const candidate = () => ({
  gitSha: 'a'.repeat(40),
  evidenceHash: 'b'.repeat(64),
  directory: 'integrations/site',
  bundleHash: 'c'.repeat(64),
});

test('opening and saving a brief do not prepare a task; missing host preparation stays disabled', async () => {
  let saves = 0,
    prepares = 0;
  const brief = row();
  const props: Props = {
    projectId: 'project-a',
    api: {
      listSiteAutomations: async () => [brief],
      saveSiteAutomation: async (_project, input) => {
        saves++;
        return { ...brief, ...input };
      },
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  assert.equal(view.button('Создать адаптер').disabled, true);
  props.onPrepare = async (input) => {
    prepares++;
    return linked(input);
  };
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Сохранить новый текст' } });
  view.render();
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  assert.equal(saves, 1);
  assert.equal(prepares, 0);
});
test('refresh with a newer unknown task or failed read invalidates creation while retaining dirty text', async () => {
  let current = row(),
    denied = false,
    prepares = 0;
  const props: Props = {
    projectId: 'project-a',
    api: {
      listSiteAutomations: async () => {
        if (denied) throw new Error('ACCESS');
        return [current];
      },
      saveSiteAutomation: async () => current,
    },
    onPrepare: async (brief) => {
      prepares++;
      return linked(brief);
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(current.id);
  view.render();
  assert.equal(view.button('Создать адаптер').disabled, false);
  (view.goal().onChange as EventHandler)({ target: { value: 'Несохранённая правка' } });
  view.render();
  current = { ...row(), revision: 2, task: { requestKey: 'request-1', runId: 'run-1', state: 'unknown' } };
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Несохранённая правка');
  assert.equal(view.button('Создать адаптер').disabled, true);
  (view.button('Создать адаптер').onClick as () => void)();
  await view.settle();
  assert.equal(prepares, 0);
  view.choose(current.id);
  view.render();
  assert.equal(view.button('Создать адаптер').disabled, true);
  current = { ...row(), revision: 3 };
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.button('Создать адаптер').disabled, true, 'explicitly choosing the fresh version is required');
  view.choose(current.id);
  view.render();
  assert.equal(view.button('Создать адаптер').disabled, false);
  denied = true;
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.button('Создать адаптер').disabled, true);
  (view.button('Создать адаптер').onClick as () => void)();
  await view.settle();
  assert.equal(prepares, 0);
});

test('preparation and explicit lookup keep checked code separate from dirty editable input and pass exact task refs', async () => {
  const brief = row();
  let prepares = 0,
    lookups = 0;
  const opened: SiteTaskRef[] = [];
  const props: Props = {
    projectId: brief.projectId,
    api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
    onPrepare: async (value) => {
      prepares++;
      assert.deepEqual(JSON.parse(JSON.stringify(value)), brief);
      return linked(brief);
    },
    onLookup: async (ref) => {
      lookups++;
      assert.deepEqual(JSON.parse(JSON.stringify(ref)), linked(brief).ref);
      return { ...linked(brief, 'ready'), candidate: candidate() };
    },
    onOpenTask: (ref) => opened.push(ref),
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  assert.equal(prepares, 0);
  assert.equal(lookups, 0);
  (view.button('Создать адаптер').onClick as () => void)();
  await view.settle();
  assert.equal(prepares, 1);
  assert.equal(view.button('Создать адаптер').disabled, true);
  (view.goal().onChange as EventHandler)({ target: { value: 'Несохранённая новая задача' } });
  view.render();
  (view.button('Обновить задачу').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Несохранённая новая задача');
  assert.equal(lookups, 1);
  assert.equal(prepares, 1);
  assert.match(view.text(), /Проверенный код: Git/);
  assert.match(view.text(), /не установленный пакет/);
  assert.match(view.text(), /Проверенного пакета пока нет/);
  (view.button('Открыть задачу').onClick as () => void)();
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [linked(brief).ref]);
});

test('restart and missing-run lookup retain the assignment and never prepare on refresh', async () => {
  const brief = { ...row(), task: linked(row(), 'unknown').task };
  let prepares = 0,
    lookups = 0;
  const refs: SiteTaskRef[] = [];
  const props: Props = {
    projectId: brief.projectId,
    api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
    onPrepare: async () => {
      prepares++;
      return linked(brief);
    },
    onLookup: async (ref) => {
      lookups++;
      refs.push(ref);
      return { state: 'unknown', reason: 'retained run unavailable' };
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  assert.equal(lookups, 0);
  assert.equal(view.button('Создать адаптер').disabled, true);
  (view.button('Обновить задачу').onClick as () => void)();
  await view.settle();
  (view.button('Обновить задачу').onClick as () => void)();
  await view.settle();
  (view.button('Создать адаптер').onClick as () => void)();
  await view.settle();
  assert.equal(prepares, 0);
  assert.equal(lookups, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(refs)), [linked(brief).ref, linked(brief).ref]);
  assert.match(view.text(), /Назначение request-1/);
  const reopened = harness(props);
  reopened.render();
  await reopened.settle();
  reopened.choose(brief.id);
  reopened.render();
  assert.equal(reopened.button('Создать адаптер').disabled, true);
  assert.equal(lookups, 2);
});

test('a late A response after A to B to A cannot publish its candidate', async () => {
  const a = { ...row(), task: linked(row()).task },
    b = { ...row(), id: 'brief-2' };
  let finish!: (value: SiteAutomationTaskView) => void;
  const props: Props = {
    projectId: a.projectId,
    api: { listSiteAutomations: async () => [a, b], saveSiteAutomation: async () => a },
    onLookup: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(a.id);
  view.render();
  (view.button('Обновить задачу').onClick as () => void)();
  view.render();
  view.choose(b.id);
  view.render();
  view.choose(a.id);
  view.render();
  finish({ ...linked(a, 'ready'), candidate: candidate() });
  await view.settle();
  assert.doesNotMatch(view.text(), /Проверенный код: Git/);
  assert.equal(view.goal().value, a.goal);
});

test('wrong revision or request responses cannot replace a retained task; unavailable callbacks stay explicit', async () => {
  for (const change of [{ briefRevision: 2 }, { requestKey: 'other-request' }]) {
    const brief = { ...row(), task: linked(row()).task };
    const props: Props = {
      projectId: brief.projectId,
      api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
      onLookup: async () => ({ ...linked(brief, 'ready'), ref: { ...linked(brief).ref, ...change }, candidate: candidate() }),
    };
    const view = harness(props);
    view.render();
    await view.settle();
    view.choose(brief.id);
    view.render();
    (view.button('Обновить задачу').onClick as () => void)();
    await view.settle();
    assert.doesNotMatch(view.text(), /Проверенный код: Git/);
    assert.match(view.text(), /другой заявке или назначению/);
    assert.match(view.text(), /Назначение request-1/);
    props.onLookup = undefined;
    view.render();
    assert.equal(view.button('Обновить задачу').disabled, true);
    assert.match(view.text(), /Сверка задачи в этом окне пока не подключена/);
    assert.equal(view.button('Открыть задачу').disabled, true);
    assert.match(view.text(), /Открытие сохранённой задачи в этом окне пока не подключено/);
  }
});

test('list refresh preserves dirty input, accepts task overlay without invalidating the saved input, and recovers lost acknowledgement', async () => {
  let brief = row(),
    prepares = 0;
  const props: Props = {
    projectId: brief.projectId,
    api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
    onPrepare: async () => {
      prepares++;
      throw Error('private path');
    },
    onLookup: async () => linked(brief),
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  (view.button('Создать адаптер').onClick as () => void)();
  await view.settle();
  assert.equal(view.button('Создать адаптер').disabled, true);
  brief = { ...brief, task: linked(brief, 'unknown').task };
  (view.goal().onChange as EventHandler)({ target: { value: 'Оставить мой ввод' } });
  view.render();
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Оставить мой ввод');
  assert.equal(view.button('Обновить задачу').disabled, false);
  (view.button('Обновить задачу').onClick as () => void)();
  await view.settle();
  assert.equal(prepares, 1);
  assert.match(view.text(), /Назначение request-1/);
  assert.doesNotMatch(view.text(), /Выбранная версия не подтверждена/);
});

test('safe IPC CONFLICT and unknown postcommit failure preserve dirty input and require a refreshed version', async () => {
  for (const failure of [Error('CONFLICT'), Error('private filesystem path')]) {
    const brief = row();
    const props: Props = {
      projectId: brief.projectId,
      api: {
        listSiteAutomations: async () => [brief],
        saveSiteAutomation: async () => {
          throw failure;
        },
      },
    };
    const view = harness(props);
    view.render();
    await view.settle();
    view.choose(brief.id);
    view.render();
    (view.goal().onChange as EventHandler)({ target: { value: 'Сохранить текст' } });
    view.render();
    (view.button('Сохранить заявку').onClick as () => void)();
    await view.settle();
    assert.equal(view.goal().value, 'Сохранить текст');
    assert.equal(view.button('Сохранить заявку').disabled, true);
    assert.match(view.text(), failure.message === 'CONFLICT' ? /Заявка изменилась/ : /Сохранение не подтверждено/);
    assert.doesNotMatch(view.text(), /private filesystem path|Заявка не сохранена/);
  }
});

test('preparation uses the saved input and a delayed task result cannot overwrite edits typed while it was pending', async () => {
  const brief = row();
  let finish!: (value: SiteAutomationTaskView) => void;
  let submitted: SiteBrief | undefined;
  const props: Props = {
    projectId: brief.projectId,
    api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
    onPrepare: (value) => {
      submitted = value;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  (view.button('Создать адаптер').onClick as () => void)();
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Мой новый черновик' } });
  view.render();
  finish(linked(brief));
  await view.settle();
  assert.equal(submitted?.goal, brief.goal);
  assert.equal(view.goal().value, 'Мой новый черновик');
  assert.match(view.text(), /Назначение request-1/);
  assert.equal(view.button('Создать адаптер').disabled, true);
});

test('old action closures, changed project and an unmounted request cannot prepare or publish under a new selection', async () => {
  const a = row(),
    b = { ...row(), id: 'brief-2' };
  let prepares = 0;
  const props: Props = {
    projectId: a.projectId,
    api: { listSiteAutomations: async () => [a, b], saveSiteAutomation: async () => a },
    onPrepare: async () => {
      prepares++;
      return linked(a);
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(a.id);
  view.render();
  const stale = view.button('Создать адаптер').onClick as () => void;
  view.choose(b.id);
  view.render();
  view.choose(a.id);
  view.render();
  stale();
  await view.settle();
  assert.equal(prepares, 0);
  let finish!: (value: SiteAutomationTaskView) => void;
  props.onPrepare = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  view.render();
  (view.button('Создать адаптер').onClick as () => void)();
  view.render();
  view.dispose();
  finish({ ...linked(a, 'ready'), candidate: candidate() });
  await view.settle();
  assert.doesNotMatch(view.text(), /Проверенный код: Git/);
  const foreign = harness({ ...props, projectId: 'project-b' });
  foreign.render();
  await foreign.settle();
  assert.match(foreign.text(), /Не удалось открыть заявки сайта/);
  foreign.choose(a.id);
  foreign.render();
  assert.equal(foreign.button('Создать адаптер').disabled, true);
});

test('read refresh during a pending task invalidates its old result while preserving both selection and dirty text', async () => {
  const brief = { ...row(), task: linked(row()).task };
  let finish!: (value: SiteAutomationTaskView) => void;
  const props: Props = {
    projectId: brief.projectId,
    api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
    onLookup: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  (view.button('Обновить задачу').onClick as () => void)();
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Не стирать' } });
  view.render();
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  finish({ ...linked(brief, 'ready'), candidate: candidate() });
  await view.settle();
  assert.equal(view.goal().value, 'Не стирать');
  assert.doesNotMatch(view.text(), /Проверенный код: Git/);
  assert.equal(view.button('Создать адаптер').disabled, true);
});

test('active false to true invalidates a pending task result while preserving the dirty draft and exact retained ref', async () => {
  const brief = { ...row(), task: linked(row()).task };
  let finish!: (value: SiteAutomationTaskView) => void;
  let lists = 0,
    lookups = 0,
    prepares = 0;
  const props: Props = {
    projectId: brief.projectId,
    active: true,
    api: {
      listSiteAutomations: async () => {
        lists++;
        return [brief];
      },
      saveSiteAutomation: async () => brief,
    },
    onLookup: () => {
      lookups++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    onPrepare: async () => {
      prepares++;
      return linked(brief);
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Retained project draft' } });
  view.render();
  (view.button('Обновить задачу').onClick as () => void)();
  view.render();
  props.active = false;
  view.render();
  const hiddenLists = lists;
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(lists, hiddenLists);
  props.active = true;
  view.render();
  await view.settle();
  finish({ ...linked(brief, 'ready'), candidate: candidate() });
  await view.settle();
  assert.equal(view.goal().value, 'Retained project draft');
  assert.doesNotMatch(view.text(), /Проверенный код: Git/);
  assert.match(view.text(), /Назначение request-1/);
  assert.equal(prepares, 0);
  assert.equal(lookups, 1);
  assert.equal(view.button('Обновить задачу').disabled, false);
  props.onLookup = async (ref) => {
    lookups++;
    assert.deepEqual(JSON.parse(JSON.stringify(ref)), linked(brief).ref);
    return { ...linked(brief, 'ready'), candidate: candidate() };
  };
  view.render();
  (view.button('Обновить задачу').onClick as () => void)();
  await view.settle();
  assert.equal(lookups, 2);
  assert.match(view.text(), /Проверенный код: Git/);
});

test('inactive forms never read or prepare automatically and a read from an older activation cannot supersede the new read', async () => {
  let lists = 0,
    prepares = 0,
    late!: (value: SiteBrief[]) => void;
  const brief = row();
  const props: Props = {
    projectId: brief.projectId,
    active: false,
    api: {
      listSiteAutomations: () => {
        lists++;
        return lists === 1
          ? new Promise((resolve) => {
              late = resolve;
            })
          : Promise.resolve([brief]);
      },
      saveSiteAutomation: async () => brief,
    },
    onPrepare: async () => {
      prepares++;
      return linked(brief);
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  assert.equal(lists, 0);
  (view.button('Создать адаптер').onClick as () => void)();
  await view.settle();
  assert.equal(prepares, 0);
  props.active = true;
  view.render();
  assert.equal(lists, 1);
  props.active = false;
  view.render();
  props.active = true;
  view.render();
  await view.settle();
  assert.equal(lists, 2);
  view.choose(brief.id);
  view.render();
  assert.equal(view.button('Создать адаптер').disabled, false);
  late([{ ...brief, revision: 99 }]);
  await view.settle();
  assert.equal(view.button('Создать адаптер').disabled, false);
  assert.equal(prepares, 0);
});

test('a late successful new save after deactivation keeps its unconfirmed-create hold instead of silently adopting the reply', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-form-inactive-save-'));
  const store = new SiteAutomationStore(dir, { assertProject() {} });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let finish!: (value: SiteBrief) => void,
    committed!: SiteBrief,
    saves = 0;
  const props: Props = {
    projectId: 'project-a',
    active: true,
    api: {
      listSiteAutomations: (project) => store.listSiteAutomations(project),
      saveSiteAutomation: async (project, value, revision) => {
        saves++;
        committed = await store.saveSiteAutomation(project, value, revision);
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
  };
  const view = harness(props);
  view.render();
  await view.settle();
  (view.url().onChange as EventHandler)({ target: { value: 'https://example.org/news' } });
  view.render();
  (view.goal().onChange as EventHandler)({ target: { value: 'Keep new draft' } });
  view.render();
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  props.active = false;
  view.render();
  props.active = true;
  view.render();
  await view.settle();
  finish(committed);
  await view.settle();
  assert.equal(view.goal().value, 'Keep new draft');
  assert.equal(view.button('Сохранить заявку').disabled, true);
  assert.equal(view.button('Обновить список').disabled, false, 'the stale action has released its own busy lock');
  assert.match(view.text(), /Создание новой заявки ещё не подтверждено/);
  (view.button('Сохранить заявку').onClick as () => void)();
  await view.settle();
  assert.equal(saves, 1);
  assert.equal((await store.listSiteAutomations('project-a')).length, 1);
  (view.button('Обновить список').onClick as () => void)();
  await view.settle();
  assert.equal(view.goal().value, 'Keep new draft');
  view.choose(committed.id);
  view.render();
  assert.doesNotMatch(view.text(), /Создание новой заявки ещё не подтверждено/);
});

test('deactivation fences task publication during render before passive-effect cleanup runs', async () => {
  const brief = { ...row(), task: linked(row()).task };
  let finish!: (value: SiteAutomationTaskView) => void;
  const props: Props = {
    projectId: brief.projectId,
    active: true,
    api: { listSiteAutomations: async () => [brief], saveSiteAutomation: async () => brief },
    onLookup: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  const view = harness(props);
  view.render();
  await view.settle();
  view.choose(brief.id);
  view.render();
  (view.button('Обновить задачу').onClick as () => void)();
  view.render();
  props.active = false;
  view.render(false);
  finish({ ...linked(brief, 'ready'), candidate: candidate() });
  await new Promise((resolve) => setImmediate(resolve));
  view.render();
  props.active = true;
  view.render();
  await view.settle();
  assert.doesNotMatch(view.text(), /Проверенный код: Git/);
  assert.match(view.text(), /Назначение request-1/);
});
