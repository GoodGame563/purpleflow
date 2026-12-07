import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DOMImplementation } from '@xmldom/xmldom';
import { act, createElement, type ComponentType } from 'react';
import type { createRoot as createReactRoot } from 'react-dom/client';
import type * as ReactDomServer from 'react-dom/server';
import type { ChatJobSourcesProps } from './ChatJobSources';
import type { JobChatReadCatalog, JobChatReadChoice, JobChatReadSelection } from '../../../../../core/src/model/job-agent-chat.js';

const require = createRequire(import.meta.url);
const search: JobChatReadChoice = {
  source: { id: 'source-search', version: 1 },
  optionId: 'option-search',
  receiptId: 'proof-search',
  address: 'https://jobs.example.invalid/',
  accountLabel: 'Рабочий профиль',
  operation: 'search',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
    },
  },
};
const mail: JobChatReadChoice = {
  source: { id: 'source-mail', version: 2 },
  optionId: 'option-mail',
  receiptId: 'proof-mail',
  address: 'https://mail.example.invalid/',
  accountLabel: 'Личная почта',
  operation: 'read-mail',
  schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
};
const messages: JobChatReadChoice = {
  ...mail,
  source: { id: 'source-messages', version: 3 },
  optionId: 'option-messages',
  receiptId: 'proof-messages',
  address: 'https://messages.example.invalid/',
  accountLabel: 'Рекрутеры',
  operation: 'read-recruiter-messages',
};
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
  const win = { document: doc, HTMLIFrameElement: class {}, HTMLElement: class {}, addEventListener() {}, removeEventListener() {} };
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
function props(element: Element): Record<string, unknown> {
  assert.ok(element);
  const key = Object.getOwnPropertyNames(element).find((key) => key.startsWith('__reactProps'));
  assert.ok(key, `not a committed React element: ${element.tagName}`);
  return (element as unknown as Record<string, Record<string, unknown>>)[key];
}
function labelled(root: Document | Element, label: string) {
  const element = elements(root, '*').find((item) => item.getAttribute('aria-label') === label);
  assert.ok(element, `missing ${label}`);
  return element;
}
function checkbox(root: Document | Element, label: string) {
  const container = elements(root, 'label').find((item) => item.textContent?.trim() === label);
  assert.ok(container, `missing checkbox ${label}`);
  const input = elements(container, 'input')[0];
  assert.ok(input);
  return input;
}
function button(root: Document | Element, label: string) {
  const element = elements(root, 'button').find((item) => item.textContent?.trim() === label);
  assert.ok(element, `missing button ${label}`);
  return element;
}
async function event(element: Element, handler: string, target: object = {}) {
  const callback = props(element)[handler];
  assert.equal(typeof callback, 'function');
  await act(async () => {
    (callback as (event: object) => unknown)({ target, preventDefault() {} });
  });
}

async function loadUi() {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./ChatJobSources.tsx', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'cjs',
    packages: 'external',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    metafile: true,
  });
  assert.ok(Object.keys(bundled.metafile!.inputs).some((name) => name.endsWith('/harness/SchemaForm.tsx')));
  assert.equal(
    Object.keys(bundled.metafile!.inputs).some((name) => name.includes('/lib/api') || name.includes('/services/')),
    false,
  );
  assert.equal(bundled.outputFiles[0].text.includes('node:'), false);
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, module, module.exports);
  return module.exports as {
    ChatJobSources: ComponentType<ChatJobSourcesProps>;
    jobChatReadSelectionCurrent(catalog: JobChatReadCatalog | null, value: JobChatReadSelection | undefined): boolean;
  };
}

test('real controlled chat source UI preserves exact pins, explicit permissions and drafts without implicit calls', async () => {
  const { ChatJobSources, jobChatReadSelectionCurrent: current } = await loadUi();
  const dom = memoryDom();
  const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
  const root = createRoot(dom.doc.body);
  let catalog: JobChatReadCatalog | null = null,
    value: JobChatReadSelection | undefined,
    loading = false,
    disabled = false,
    refreshes = 0;
  const changes: (JobChatReadSelection | undefined)[] = [];
  const selected = (): JobChatReadSelection => {
    assert.ok(value);
    return value;
  };
  const render = () =>
    root.render(
      createElement(ChatJobSources, {
        catalog,
        loading,
        value,
        disabled,
        onChange(next) {
          changes.push(structuredClone(next));
          value = next;
          render();
        },
        onRefresh() {
          refreshes++;
        },
      }),
    );
  const update = (change: () => void) =>
    act(async () => {
      change();
      render();
    });
  const source = (address: string) => {
    const element = elements(dom.doc, 'input').find((item) => item.getAttribute('aria-label')?.startsWith(`Источник ${address} ·`));
    assert.ok(element);
    return element;
  };
  const queryLabel = 'Фильтры source-search · Рабочий профиль · search.query';
  const tagsLabel = 'Фильтры source-search · Рабочий профиль · search.tags';
  try {
    await act(async () => render());
    assert.equal(changes.length, 0);
    assert.equal(refreshes, 0);
    assert.equal(current(catalog, undefined), true);
    assert.match(dom.doc.body.textContent!, /для этого запроса не выбраны/);
    assert.match(dom.doc.body.textContent!, /Полученные данные останутся в переписке после отзыва доступа/);
    assert.equal(elements(dom.doc, 'form').length, 0, 'common Chat must mount the panel outside its composer form');
    await event(button(dom.doc, 'Обновить источники'), 'onClick');
    assert.equal(refreshes, 1);
    await update(() => {
      catalog = { state: 'ready', choices: [search, mail, messages] };
    });
    assert.equal(changes.length, 0);
    assert.equal(refreshes, 1);
    assert.equal(props(source(search.address)).checked, false);
    assert.equal(props(checkbox(dom.doc, 'Почта')).disabled, true);
    assert.equal(props(checkbox(dom.doc, 'Очередь поиска работы')).checked, false);
    await event(source(search.address), 'onChange', { checked: true });
    assert.deepEqual(value, {
      sources: [{ source: search.source, optionId: search.optionId, receiptId: search.receiptId, input: {} }],
      collections: [],
      includeText: false,
    });
    assert.equal(current(catalog, value), false);
    assert.equal(props(checkbox(dom.doc, 'Почта')).disabled, true);
    assert.equal(props(checkbox(dom.doc, 'Правила отбора')).disabled, false);
    assert.equal(props(checkbox(dom.doc, 'Правила отбора')).checked, false);
    await event(labelled(dom.doc, `Задать ${queryLabel}`), 'onChange', { checked: true });
    await event(labelled(dom.doc, queryLabel), 'onChange', { value: 'backend' });
    await event(labelled(dom.doc, `Задать ${tagsLabel}`), 'onChange', { checked: true });
    await event(button(dom.doc, `Добавить элемент в ${tagsLabel}`), 'onClick');
    await event(labelled(dom.doc, `${tagsLabel}[0]`), 'onChange', { value: 'TypeScript' });
    await event(checkbox(dom.doc, 'Вакансии'), 'onChange', { checked: true });
    assert.equal(current(catalog, value), true);
    assert.deepEqual(value!.sources[0].input, { query: 'backend', tags: ['TypeScript'] });
    await event(checkbox(dom.doc, 'Разрешить тексты записей'), 'onChange', { checked: true });
    await event(checkbox(dom.doc, 'Очередь поиска работы'), 'onChange', { checked: true });
    await event(checkbox(dom.doc, 'Правила отбора'), 'onChange', { checked: true });
    await event(source(mail.address), 'onChange', { checked: true });
    assert.equal(props(checkbox(dom.doc, 'Почта')).disabled, false);
    assert.equal(props(checkbox(dom.doc, 'Почта')).checked, false);
    await event(checkbox(dom.doc, 'Почта'), 'onChange', { checked: true });
    await event(source(messages.address), 'onChange', { checked: true });
    await event(checkbox(dom.doc, 'Сообщения рекрутера'), 'onChange', { checked: true });
    assert.equal(current(catalog, value), true);
    const preserved = structuredClone(value),
      beforeRefresh = changes.length;
    await update(() => {
      catalog = { state: 'ready', choices: [structuredClone(messages), structuredClone(search), structuredClone(mail)] };
    });
    assert.equal(changes.length, beforeRefresh);
    assert.deepEqual(value, preserved);
    assert.equal(props(labelled(dom.doc, queryLabel)).value, 'backend');
    assert.equal(props(labelled(dom.doc, `${tagsLabel}[0]`)).value, 'TypeScript');
    for (const changed of [
      { ...search, receiptId: 'proof-new' },
      { ...search, optionId: 'option-new' },
      { ...search, source: { ...search.source, version: 2 } },
      { ...search, source: { id: 'other-source', version: 1 } },
    ]) {
      await update(() => {
        catalog = { state: 'ready', choices: [changed, mail, messages] };
      });
      assert.equal(current(catalog, value), false);
      assert.deepEqual(value, preserved);
      assert.equal(changes.length, beforeRefresh);
      assert.match(labelled(dom.doc, 'Устаревший выбор источника').textContent!, /proof-search/);
      await event(source(changed.address), 'onChange', { checked: true });
      assert.equal(changes.length, beforeRefresh, 'stale selection cannot silently rebind');
    }
    await update(() => {
      catalog = { state: 'ready', choices: [search, mail, messages] };
    });
    assert.equal(current(catalog, value), true);
    assert.equal(props(labelled(dom.doc, queryLabel)).value, 'backend');
    for (const busyKind of ['loading', 'disabled']) {
      await update(() => {
        loading = busyKind === 'loading';
        disabled = busyKind === 'disabled';
      });
      const callbacks: number = changes.length,
        refreshCount: number = refreshes;
      assert.equal(props(button(dom.doc, 'Обновить источники')).disabled, true);
      await event(button(dom.doc, 'Обновить источники'), 'onClick');
      await event(button(dom.doc, 'Не использовать данные поиска в этом запросе'), 'onClick');
      await event(source(search.address), 'onChange', { checked: false });
      await event(checkbox(dom.doc, 'Вакансии'), 'onChange', { checked: false });
      await event(labelled(dom.doc, queryLabel), 'onChange', { value: 'must not apply' });
      assert.equal(changes.length, callbacks);
      assert.equal(refreshes, refreshCount);
      assert.deepEqual(value, preserved);
    }
    await update(() => {
      loading = false;
      disabled = false;
      catalog = { state: 'unavailable', reason: 'Проверка подключения недоступна.' };
    });
    assert.equal(current(catalog, value), false);
    assert.deepEqual(value, preserved);
    assert.equal(changes.length, beforeRefresh);
    assert.match(dom.doc.body.textContent!, /Проверка подключения недоступна/);
    await update(() => {
      catalog = { state: 'ready', choices: [{ ...search, receiptId: 'proof-new' }, mail, messages] };
    });
    await event(button(dom.doc, 'Снять устаревший источник'), 'onClick');
    assert.equal(
      value!.sources.some((pin) => pin.source.id === search.source.id),
      false,
    );
    assert.equal(selected().collections.includes('vacancy'), false);
    await event(source(search.address), 'onChange', { checked: true });
    const newlySelected = value!.sources.find((pin) => pin.source.id === search.source.id)!;
    assert.equal(newlySelected.receiptId, 'proof-new');
    assert.deepEqual(newlySelected.input, {});
    await event(source(mail.address), 'onChange', { checked: false });
    assert.equal(selected().collections.includes('mail'), false);
    await event(button(dom.doc, 'Не использовать данные поиска в этом запросе'), 'onClick');
    assert.equal(value, undefined);
    assert.equal(current(catalog, value), true);
    assert.equal(props(checkbox(dom.doc, 'Разрешить тексты записей')).checked, false);
    await update(() => {
      catalog = { state: 'ready', choices: [] };
    });
    assert.match(dom.doc.body.textContent!, /Подтверждённых источников пока нет/);
    const valid: JobChatReadSelection = {
      sources: [{ source: search.source, optionId: search.optionId, receiptId: search.receiptId, input: { query: 'q' } }],
      collections: ['vacancy'],
      includeText: false,
    };
    const ready: JobChatReadCatalog = { state: 'ready', choices: [search] };
    assert.equal(current(ready, valid), true);
    for (const invalid of [
      { ...valid, collections: [] },
      { ...valid, sources: [] },
      { ...valid, sources: [valid.sources[0], valid.sources[0]] },
      { ...valid, collections: ['mail'] as const },
      { ...valid, collections: ['vacancy', 'vacancy'] as const },
      { ...valid, sources: [{ ...valid.sources[0], input: {} }] },
      { ...valid, sources: [{ ...valid.sources[0], input: { query: 'q', privateField: true } }] },
    ])
      assert.equal(current(ready, invalid), false);
    assert.equal(current(null, valid), false);
    assert.equal(current({ state: 'ready', choices: [search, search] }, valid), false);
    let capReads = 0;
    const capChoices: JobChatReadChoice[] = Array.from({ length: 9 }, (_, i) => ({
      ...mail,
      source: {
        get id() {
          capReads++;
          return `cap-${i}`;
        },
        version: 1,
      },
      address: `https://cap-${i}.invalid/`,
      optionId: `option-${i}`,
      receiptId: `receipt-${i}`,
    }));
    await update(() => {
      catalog = { state: 'ready', choices: capChoices };
    });
    for (const choice of capChoices.slice(0, 8)) await event(source(choice.address), 'onChange', { checked: true });
    await event(checkbox(dom.doc, 'Почта'), 'onChange', { checked: true });
    assert.equal(selected().sources.length, 8);
    assert.equal(current(catalog, value), true);
    assert.match(dom.doc.body.textContent!, /не больше 8 источников/);
    assert.equal(props(source(capChoices[8].address)).disabled, true);
    assert.equal(props(source(capChoices[0].address)).disabled, false, 'selected sources stay removable');
    capReads = 0;
    await update(() => {
      loading = true;
    });
    assert.ok(capReads <= capChoices.length * 2, 'same-catalog rerender reuses its index');
    await update(() => {
      loading = false;
    });
    const atCap = structuredClone(selected()),
      callbacksAtCap: number = changes.length;
    await event(source(capChoices[8].address), 'onChange', { checked: true });
    assert.equal(changes.length, callbacksAtCap, 'ninth source is rejected even through a direct handler');
    assert.deepEqual(value, atCap);
    const overCap: JobChatReadSelection = {
      ...atCap,
      sources: capChoices.map((choice) => ({
        source: choice.source,
        optionId: choice.optionId,
        receiptId: choice.receiptId,
        input: {},
      })),
    };
    assert.equal(current(catalog, overCap), false);
    await update(() => {
      value = overCap;
    });
    assert.equal(changes.length, callbacksAtCap, 'an existing over-limit draft is preserved, not silently truncated');
    assert.equal(selected().sources.length, 9);
    assert.match(dom.doc.body.textContent!, /не больше 8 источников/);
    await event(source(capChoices[0].address), 'onChange', { checked: false });
    assert.equal(selected().sources.length, 8);
    assert.equal(current(catalog, value), true);
    await event(source(capChoices[1].address), 'onChange', { checked: false });
    assert.equal(props(source(capChoices[0].address)).disabled, false);
    await event(source(capChoices[0].address), 'onChange', { checked: true });
    assert.equal(selected().sources.length, 8);
    assert.equal(current(catalog, value), true);
    console.log(
      JSON.stringify({
        actualReact: true,
        schemaForm: true,
        explicitChanges: changes.length,
        refreshes,
        implicitCallbacks: 0,
        browserSafe: true,
        outsideComposerForm: true,
      }),
    );
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
});

test('catalog rendering and validation stay linear while every choice and ambiguous pin remains visible', async () => {
  const { ChatJobSources, jobChatReadSelectionCurrent: current } = await loadUi();
  const { renderToStaticMarkup } = require('react-dom/server') as typeof ReactDomServer;
  for (const count of [256, 512]) {
    let reads = 0;
    const choices: JobChatReadChoice[] = Array.from({ length: count }, (_, i) => ({
      ...mail,
      source: {
        get id() {
          reads++;
          return `large-${i}`;
        },
        version: 1,
      },
      optionId: `option-${i}`,
      receiptId: `receipt-${i}`,
    }));
    const catalog: JobChatReadCatalog = { state: 'ready', choices };
    const markup = renderToStaticMarkup(
      createElement(ChatJobSources, { catalog, loading: false, value: undefined, onChange() {}, onRefresh() {} }),
    );
    const renderReads = reads;
    assert.equal((markup.match(/aria-label="Источник /g) ?? []).length, count, 'the catalog is not truncated');
    assert.ok(renderReads <= count * 4, `${count} choices took ${renderReads} source ID reads`);
    const value: JobChatReadSelection = {
      sources: [{ source: { id: 'large-0', version: 1 }, optionId: 'option-0', receiptId: 'receipt-0', input: {} }],
      collections: ['mail'],
      includeText: false,
    };
    reads = 0;
    assert.equal(current(catalog, value), true);
    assert.ok(reads <= count * 2, 'the Send predicate indexes once rather than scanning per selected pin');
    const ambiguous: JobChatReadCatalog = { state: 'ready', choices: [...choices, choices[0]] };
    assert.equal(current(ambiguous, value), false);
    const ambiguousMarkup = renderToStaticMarkup(
      createElement(ChatJobSources, { catalog: ambiguous, loading: false, value, onChange() {}, onRefresh() {} }),
    );
    assert.match(ambiguousMarkup, /Устаревший выбор источника/);
    assert.equal((ambiguousMarkup.match(/aria-label="Источник /g) ?? []).length, count + 1);
    console.log(JSON.stringify({ catalogChoices: count, renderSourceIdReads: renderReads, ambiguousDenied: true }));
  }
});
