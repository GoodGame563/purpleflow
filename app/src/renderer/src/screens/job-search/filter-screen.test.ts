import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DOMImplementation } from '@xmldom/xmldom';
import { act, createElement, type ComponentType } from 'react';
import type { createRoot as createReactRoot } from 'react-dom/client';
import type { JobProfile, JobSearchApi, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import type { JobAnalysisVacancy } from '../../../../../../core/src/model/job-search-vacancy.js';

const require = createRequire(import.meta.url);
const savedProfile: JobProfile = {
  id: 'p',
  version: 1,
  createdAt: '2026-12-07',
  name: 'Инженер',
  directions: [],
  constraints: [{ field: 'title', operator: 'contains', value: 'backend' }],
  notes: 'Отсеять все вакансии',
  preferences: ['Только море'],
};
const vacancy = (id: string, title: string, version = 'v1', accountId = 'owner'): JobAnalysisVacancy => ({
  reference: { sourceId: 'site', accountId, id, version },
  title,
  text: `Текст ${id}/${version}/${accountId}`,
  company: 'Компания',
  location: 'Удалённо',
  employment: 'Полный день',
});
function fixture(): JobWorkspaceView {
  return {
    projectId: 'project',
    revision: 1,
    profiles: [structuredClone(savedProfile)],
    facts: [],
    documents: [],
    templates: [],
    history: [],
    analyses: [],
    preparedApplications: [],
    previews: [],
    sourceWorkspace: { sources: [], links: [] },
    sourceWorkspaceView: { sources: [] },
    connections: { state: 'available', reason: '' },
    model: { state: 'available', reason: '' },
    applications: { state: 'available', reason: '', options: [], items: [] },
    vacancies: [vacancy('a', 'Backend'), vacancy('b', 'Accountant'), vacancy('c', '')],
  };
}

// Real ReactDOM/fibers and real screen/editor, with a small XML DOM in place of a layout engine.
// Event handlers are invoked from React's committed DOM props; hooks/components are never simulated.
function memoryDom() {
  const doc = new DOMImplementation().createDocument('http://www.w3.org/1999/xhtml', 'html', null);
  doc.documentElement.appendChild(doc.createElement('body'));
  Object.defineProperty(doc, 'body', { value: doc.documentElement.lastChild });
  const proto = Object.getPrototypeOf(doc.documentElement);
  proto.addEventListener = proto.removeEventListener = doc.addEventListener = doc.removeEventListener = () => {};
  proto.focus = () => {};
  Object.defineProperty(proto, 'options', {
    get() {
      return this.getElementsByTagName('option');
    },
  });
  Object.defineProperty(proto, 'style', {
    get() {
      return (this.__style ??= {});
    },
  });
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: class {},
    addEventListener() {},
    removeEventListener() {},
    confirm: () => false,
  };
  Object.defineProperty(doc, 'defaultView', { value: win });
  const originals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries({ window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true }))
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  return {
    doc,
    restore() {
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}
function elements(root: Document | Element, tag: string) {
  return Array.from(root.getElementsByTagName(tag));
}
function labelled(root: Document | Element, label: string) {
  const element = elements(root, '*').find((item) => item.getAttribute('aria-label') === label);
  assert.ok(element, `missing ${label}`);
  return element;
}
function props(element: Element): Record<string, unknown> {
  const key = Object.getOwnPropertyNames(element).find((key) => key.startsWith('__reactProps'));
  assert.ok(key, `not a committed React element: ${element.tagName}`);
  return (element as unknown as Record<string, Record<string, unknown>>)[key];
}
async function event(element: Element, handler: string, target: object = {}) {
  const callback = props(element)[handler];
  assert.equal(typeof callback, 'function');
  await act(async () => {
    (callback as (event: object) => unknown)({ target, preventDefault() {} });
  });
}
function button(root: Document | Element, text: string) {
  const element = elements(root, 'button').find((item) => item.textContent?.trim() === text);
  assert.ok(element, `missing button ${text}`);
  return element;
}
function field(root: Document | Element, label: string, tag: string) {
  const container = elements(root, 'label').find((item) => item.textContent?.includes(label));
  assert.ok(container, `missing field ${label}`);
  const input = elements(container, tag)[0];
  assert.ok(input);
  return input;
}

test('real screen filters retained versions independently of drafts, with no model or mutation calls', async () => {
  // Browser platform resolves the entire real screen, not a helper-only or stubbed component entry.
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./JobSearchScreen.tsx', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'cjs',
    packages: 'external',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    metafile: true,
  });
  assert.ok(Object.keys(bundled.metafile!.inputs).some((name) => name.endsWith('/jobs/vacancy-filter.ts')));
  assert.equal(
    Object.keys(bundled.metafile!.inputs).some((name) => name.includes('job-search-modelbridge')),
    false,
  );
  assert.equal(bundled.outputFiles[0].text.includes('node:'), false);
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, module, module.exports);
  const Screen = (module.exports as { JobSearchScreen: ComponentType<{ projectId: string; api: JobSearchApi }> }).JobSearchScreen;
  const dom = memoryDom();
  const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
  const root = createRoot(dom.doc.body);
  const view = fixture();
  let reads = 0,
    mutations = 0;
  const api: JobSearchApi = {
    getJobSearchWorkspace: async (projectId) => {
      reads++;
      return structuredClone({ ...view, projectId });
    },
    applyJobSearchCommand: async () => {
      mutations++;
      throw new Error('Filtering has no write/model capability');
    },
  };
  const panel = () => labelled(dom.doc, 'Формальный отбор вакансий');
  const selector = () => field(panel(), 'Сохранённый профиль для отбора', 'select');
  const summary = () => labelled(panel(), 'Результат формального отбора').textContent;
  const rows = () => elements(labelled(panel(), 'Вакансии после формального отбора'), 'button');
  const detail = () => labelled(panel(), 'Выбранная сохранённая вакансия').textContent;
  const selectProfile = (id: string, version: number) => event(selector(), 'onChange', { value: JSON.stringify([id, version]) });
  const refresh = () => event(button(dom.doc, 'Обновить'), 'onClick');
  try {
    await act(async () => root.render(createElement(Screen, { projectId: 'project', api })));
    assert.equal(props(selector()).value, '');
    assert.equal(panel().textContent?.includes('Подходят:'), false);
    await selectProfile('p', 1);
    assert.equal(summary(), 'Подходят: 1 · Отсеяны: 1 · Неизвестно: 1');
    assert.equal(rows().length, 2);
    assert.match(rows()[1].textContent!, /Неизвестно.*Нет поля title/);
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: true });
    assert.equal(rows().length, 3);
    await event(rows()[1], 'onClick');
    assert.match(detail()!, /b \/ v1/);
    assert.match(detail()!, /Не выполнено ограничение title contains backend/);

    // Real ProfileEditor draft must not participate, including structured rules not yet saved.
    await event(button(dom.doc, 'ИнженерВерсия 1'), 'onClick');
    await event(labelled(dom.doc, 'Значение ограничения 1'), 'onChange', { value: 'Accountant' });
    await event(field(dom.doc, 'Мысли и заметки', 'textarea'), 'onChange', { value: 'Только бухгалтер' });
    await event(field(dom.doc, 'Предпочтения, каждое с новой строки', 'textarea'), 'onChange', { value: 'Исключить Backend' });
    assert.equal(summary(), 'Подходят: 1 · Отсеяны: 1 · Неизвестно: 1');
    assert.match(panel().textContent!, /«backend»/);
    assert.equal(mutations, 0);

    // Hide only the selected rejection, without suggesting its retained version disappeared.
    // Repeated visibility changes preserve pass/unknown selection and the real dirty editor.
    await event(rows()[1], 'onClick');
    assert.match(detail()!, /Текст b\/v1\/owner/);
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: false });
    assert.equal(rows().length, 2);
    assert.match(detail()!, /Выберите вакансию/);
    assert.doesNotMatch(detail()!, /Текст b\/v1\/owner|больше не доступна/);
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: true });
    assert.doesNotMatch(detail()!, /Текст b\/v1\/owner/);
    await event(rows()[0], 'onClick');
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: false });
    assert.match(detail()!, /Подходит по правилам.*Текст a\/v1\/owner/);
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: true });
    await event(rows()[2], 'onClick');
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: false });
    assert.match(detail()!, /Неизвестно.*Текст c\/v1\/owner/);
    assert.equal(props(labelled(dom.doc, 'Значение ограничения 1')).value, 'Accountant');
    assert.equal(props(field(dom.doc, 'Мысли и заметки', 'textarea')).value, 'Только бухгалтер');
    assert.equal(props(field(dom.doc, 'Предпочтения, каждое с новой строки', 'textarea')).value, 'Исключить Backend');
    await event(field(panel(), 'Показать отсеянные', 'input'), 'onChange', { checked: true });

    // A separately saved v2 becomes selectable; old saved v1 remains selected, never silently replaced.
    view.profiles.push({
      ...structuredClone(savedProfile),
      version: 2,
      constraints: [{ field: 'title', operator: 'equals', value: 'Accountant' }],
    });
    await refresh();
    assert.equal(props(selector()).value, JSON.stringify(['p', 1]));
    assert.match(panel().textContent!, /«backend»/);
    await selectProfile('p', 2);
    assert.match(panel().textContent!, /«Accountant»/);
    await event(rows()[1], 'onClick');
    assert.match(detail()!, /Accountant/);
    // Same ID/version in another account cannot alias the selected card.
    view.vacancies.push(vacancy('b', 'Accountant', 'v1', 'other'));
    await refresh();
    assert.match(detail()!, /site \/ owner/);
    assert.doesNotMatch(detail()!, /Текст b\/v1\/other/);

    view.vacancies.push(vacancy('b', 'Accountant', 'v2'));
    await refresh();
    assert.match(detail()!, /Текст b\/v1\/owner/);
    assert.doesNotMatch(detail()!, /Текст b\/v2/);

    view.vacancies = view.vacancies.filter((item) => !(item.reference.id === 'b' && item.reference.accountId === 'owner'));
    view.vacancies.push(vacancy('b', 'Accountant', 'v2'));
    await refresh();
    assert.match(detail()!, /больше не доступна/);
    assert.doesNotMatch(detail()!, /Текст b\/v2/);
    await event(
      rows().find((row) => row.textContent?.includes('версия v2'))!,
      'onClick',
    );
    assert.match(detail()!, /b \/ v2/);
    assert.match(detail()!, /Текст b\/v2\/owner/);
    view.profiles = view.profiles.filter((item) => item.version !== 2);
    await refresh();
    assert.equal(props(selector()).value, '');
    assert.match(panel().textContent!, /Ранее выбранная версия профиля недоступна/);
    assert.equal(panel().textContent?.includes('Подходят:'), false);
    await selectProfile('p', 1);
    view.profiles.push({ ...structuredClone(savedProfile), id: 'soft-only', constraints: [] });
    await refresh();
    await selectProfile('soft-only', 1);
    assert.equal(summary(), 'Подходят: 4 · Отсеяны: 0 · Неизвестно: 0');
    assert.match(panel().textContent!, /нет обязательных ограничений/);
    view.connections = { state: 'unavailable', reason: 'Источник временно недоступен.' };
    view.vacancies = [];
    await refresh();
    assert.match(panel().textContent!, /Список сохранённых вакансий недоступен/);
    assert.equal(panel().textContent?.includes('Подходят:'), false);
    view.connections = { state: 'available', reason: '' };
    await act(async () => root.render(createElement(Screen, { projectId: 'other-project', api })));
    assert.equal(props(selector()).value, '');
    assert.equal(mutations, 0);
    assert.equal(view.analyses.length, 0);
    assert.equal(view.history.length, 0);
    view.profiles = [];
    await refresh();
    assert.match(panel().textContent!, /Сначала сохраните профиль поиска/);
    assert.equal(panel().textContent?.includes('Подходят:'), false);
    assert.equal(reads, 10);
    console.log(JSON.stringify({ actualReactScreen: true, browserBundle: true, reads, mutations, modelCommands: 0, exactVersions: true }));
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
});
