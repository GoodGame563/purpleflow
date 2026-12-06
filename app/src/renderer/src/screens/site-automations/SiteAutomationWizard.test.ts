import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import type { SiteBrief, SiteAutomationApi } from '../../../../../../core/src/model/site-automation.js';

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
type Props = { projectId: string; api: SiteAutomationApi; onPrepare?: (brief: SiteBrief) => Promise<SiteBrief> };
type EventHandler = (event: { target: { value: string } }) => void;
function harness(props: Props) {
  const slots: unknown[] = [];
  let cursor = 0;
  const effects: (() => void)[] = [];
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
    useCallback(callback: unknown) {
      const index = cursor++;
      return (slots[index] ??= callback);
    },
    useEffect(effect: () => void) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = true;
        effects.push(effect);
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
  const render = () => {
    cursor = 0;
    const root = exports.SiteAutomationWizard!(props);
    tree = (root.type as (props: unknown) => Element)(root.props);
    effects.splice(0).forEach((effect) => effect());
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
  return { render, button, choose, goal, settle };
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
    return input;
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
      return brief;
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
