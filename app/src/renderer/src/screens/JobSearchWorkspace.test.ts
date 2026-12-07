import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DOMImplementation } from '@xmldom/xmldom';
import { act, createElement, type ComponentType } from 'react';
import type { createRoot as createReactRoot } from 'react-dom/client';

const require = createRequire(import.meta.url);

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
function labelled(root: Document | Element, label: string) {
  const element = elements(root, '*').find((item) => item.getAttribute('aria-label') === label);
  assert.ok(element, `missing ${label}`);
  return element;
}
function props(element: Element): Record<string, unknown> {
  const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith('__reactProps'));
  assert.ok(key, `not a committed React element: ${element.tagName}`);
  return (element as unknown as Record<string, Record<string, unknown>>)[key];
}
function button(root: Document | Element, text: string) {
  const element = elements(root, 'button').find((item) => item.textContent?.trim() === text);
  assert.ok(element, `missing button ${text}`);
  return element;
}
async function event(element: Element, handler: string, target: object = {}) {
  const callback = props(element)[handler];
  assert.equal(typeof callback, 'function');
  await act(async () => (callback as (event: object) => unknown)({ target, preventDefault() {} }));
}

async function loadWorkspace() {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./JobSearchWorkspace.tsx', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'cjs',
    packages: 'external',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    plugins: [
      {
        name: 'workspace-component-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /lib\/api$/ }, () => ({ path: 'api', namespace: 'workspace-fixture' }));
          builder.onResolve({ filter: /job-search\/JobSearchScreen$/ }, () => ({ path: 'search', namespace: 'workspace-fixture' }));
          builder.onResolve({ filter: /harness\/JobSourceReadPanel$/ }, () => ({ path: 'read-panel', namespace: 'workspace-fixture' }));
          builder.onResolve({ filter: /\/Run$/ }, () => ({ path: 'run', namespace: 'workspace-fixture' }));
          builder.onResolve({ filter: /job-search\/open-source-task$/ }, () => ({ path: 'task', namespace: 'workspace-fixture' }));
          builder.onLoad({ filter: /.*/, namespace: 'workspace-fixture' }, (args) => {
            const sources: Record<string, string> = {
              api: `export const bridge=new Proxy({}, {get(_target,key){return globalThis.__openConnectionsFixture.bridge[key]}}); export const cleanErr=(e)=>String(e);`,
              search: `import {useState} from 'react'; export function JobSearchScreen({onOpenConnections}) { const [draft,setDraft]=useState(''); return <section aria-label="Поиск работы fixture"><input aria-label="Черновик поиска" value={draft} onChange={event=>setDraft(event.target.value)} /><button onClick={()=>onOpenConnections('connection-own')}>Открыть своё подключение</button><button onClick={()=>onOpenConnections(null)}>Открыть список подключений</button><button onClick={()=>onOpenConnections('connection-missing')}>Открыть отсутствующее подключение</button><button onClick={()=>onOpenConnections('connection-foreign')}>Открыть чужое подключение</button></section>; }`,
              'read-panel': `export function JobSourceReadPanel(){return null;}`,
              run: `export function RunScreen(){return null;}`,
              task: `export async function resolveJobSourceTask(){return {state:'unavailable',message:'fixture'};}`,
            };
            return { contents: sources[args.path], loader: 'tsx', resolveDir: process.cwd() };
          });
        },
      },
    ],
  });
  assert.equal(bundled.outputFiles[0].text.includes('node:'), false);
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, module, module.exports);
  return (module.exports as { JobSearchWorkspaceScreen: ComponentType<{ initialProjectId: string }> }).JobSearchWorkspaceScreen;
}

test('workspace opens only the selected project connection and keeps search draft without owner mutations', async () => {
  const SearchWorkspace = await loadWorkspace();
  const dom = memoryDom();
  const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
  const root = createRoot(dom.doc.body);
  const reads: Array<[string, string]> = [];
  const writes: string[] = [];
  const connection = {
    record: {
      connectionId: 'connection-own',
      revision: 'r1',
      trusted: true,
      revoked: false,
      destination: 'control-site',
      accountId: 'control-public',
      epoch: 1,
      config: {},
      rights: {},
      digest: 'digest-1',
    },
    manifest: { title: 'Control adapter', version: '1.0.0', operations: [] },
  };
  let currentConnections = [connection];
  const core = {
    listProjectMembers: async () => [{ projectId: 'project-1', version: 1, members: [{ root: 'D:/workspace/project-1' }] }],
    listProgramAdapters: async (projectPath: string) => {
      reads.push(['connections', projectPath]);
      return currentConnections;
    },
    listProgramAdapterOperations: async (projectPath: string) => {
      reads.push(['history', projectPath]);
      return [];
    },
    registerProgramAdapter: async () => writes.push('register'),
    preflightProgramAdapter: async () => writes.push('preflight'),
    submitProgramAdapter: async () => writes.push('submit'),
    actProgramAdapter: async () => writes.push('act'),
    revokeProgramAdapter: async () => writes.push('adapter-revoke'),
  };
  const bridge = {
    core,
    adapterSecrets: {
      list: async (projectPath: string) => {
        reads.push(['secret-metadata', projectPath]);
        return { epoch: 1, bindings: [] };
      },
      save: async () => writes.push('secret-save'),
      revoke: async () => writes.push('secret-revoke'),
    },
    pickFolder: async () => null,
  };
  (globalThis as typeof globalThis & { __openConnectionsFixture?: unknown }).__openConnectionsFixture = { bridge };
  try {
    await act(async () => root.render(createElement(SearchWorkspace, { initialProjectId: 'project-1' })));
    const draft = labelled(dom.doc, 'Черновик поиска');
    await event(draft, 'onChange', { value: 'несохранённый фильтр' });
    await event(button(dom.doc, 'Открыть своё подключение'), 'onClick');
    const adapterSelect = labelled(dom.doc, 'Подключение адаптера');
    assert.match(adapterSelect.textContent ?? '', /Control adapter/);
    assert.ok(reads.some(([kind, projectPath]) => kind === 'connections' && projectPath === 'D:/workspace/project-1'));
    assert.ok(elements(dom.doc, 'h3').some((item) => item.textContent === 'Control adapter · 1.0.0'));

    await event(button(dom.doc, 'Вернуться к поиску работы'), 'onClick');
    assert.equal(props(labelled(dom.doc, 'Черновик поиска')).value, 'несохранённый фильтр');
    currentConnections = [];
    await event(button(dom.doc, 'Открыть своё подключение'), 'onClick');
    assert.match(labelled(dom.doc, 'Подключение адаптера').textContent ?? '', /Выберите подключение/);
    assert.equal(reads.filter(([kind]) => kind === 'connections').length, 2);
    assert.equal(reads.filter(([kind]) => kind === 'secret-metadata').length, 1);
    assert.equal(
      elements(dom.doc, 'h3').some((item) => item.textContent === 'Control adapter · 1.0.0'),
      false,
    );

    await event(button(dom.doc, 'Вернуться к поиску работы'), 'onClick');
    await event(button(dom.doc, 'Открыть список подключений'), 'onClick');
    assert.match(labelled(dom.doc, 'Подключение адаптера').textContent ?? '', /Выберите подключение/);
    await event(button(dom.doc, 'Вернуться к поиску работы'), 'onClick');
    await event(button(dom.doc, 'Открыть отсутствующее подключение'), 'onClick');
    assert.match(labelled(dom.doc, 'Подключение адаптера').textContent ?? '', /Выберите подключение/);
    await event(button(dom.doc, 'Вернуться к поиску работы'), 'onClick');
    await event(button(dom.doc, 'Открыть чужое подключение'), 'onClick');
    assert.match(labelled(dom.doc, 'Подключение адаптера').textContent ?? '', /Выберите подключение/);
    assert.equal(writes.length, 0);
  } finally {
    await act(async () => root.unmount());
    dom.restore();
    delete (globalThis as typeof globalThis & { __openConnectionsFixture?: unknown }).__openConnectionsFixture;
  }
});
