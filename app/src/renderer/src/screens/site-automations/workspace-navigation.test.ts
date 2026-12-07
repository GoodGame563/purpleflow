import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DOMImplementation } from '@xmldom/xmldom';
import { act, createElement, type ComponentType } from 'react';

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
function props(element: Element): Record<string, unknown> {
  assert.ok(element);
  const key = Object.getOwnPropertyNames(element).find((key) => key.startsWith('__reactProps'));
  assert.ok(key);
  return (element as unknown as Record<string, Record<string, unknown>>)[key];
}
test('real workspace React lifecycle revalidates every Open and project reactivation while preserving the wizard draft', async () => {
  const dom = memoryDom();
  let available = true,
    missing = false,
    lookups = 0,
    reads = 0;
  const api = {
    listProjectMembers: async () => ['A', 'B'].map((projectId) => ({ projectId, members: [{ root: `/project-${projectId}` }] })),
    lookupSiteAutomationTask: async (projectId: string, ref: object) => {
      lookups++;
      return available
        ? { state: 'linked', ref, task: { requestKey: 'request', runId: `run-${projectId}`, state: 'running' }, candidate: null }
        : { state: 'unknown', reason: 'Missing retained link' };
    },
    getRun: async (id: string) => {
      reads++;
      return missing
        ? null
        : {
            id,
            sourcePackage: {
              version: 2,
              kind: 'site-automation',
              projectId: id.slice(4),
              automationId: 'site',
              briefRevision: 1,
              requestKey: 'request',
            },
          };
    },
  };
  Object.defineProperty(globalThis, '__SITE_OWNER_TEST_API__', { value: api, configurable: true });
  const source = await build({
    entryPoints: [fileURLToPath(new URL('../SiteAutomationWorkspace.tsx', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [
      {
        name: 'bounded-owner-ports',
        setup(builder) {
          builder.onResolve({ filter: /lib\/api$/ }, () => ({ path: 'api', namespace: 'control' }));
          builder.onResolve({ filter: /components\/ui$/ }, () => ({ path: 'ui', namespace: 'control' }));
          builder.onResolve({ filter: /SiteAutomationWizard$/ }, () => ({ path: 'wizard', namespace: 'control' }));
          builder.onResolve({ filter: /\/Run$/ }, () => ({ path: 'run', namespace: 'control' }));
          builder.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'icons', namespace: 'control' }));
          builder.onLoad({ filter: /.*/, namespace: 'control' }, (args) => ({
            loader: 'jsx',
            contents: {
              api: 'export const bridge={core:globalThis.__SITE_OWNER_TEST_API__};export const cleanErr=()=>"Unavailable";',
              ui: 'import React from "react";export const Button=p=><button {...p}/>;export const Empty=p=><section>{p.children}</section>;export const Topbar=p=><header>{p.children}</header>;',
              wizard:
                'import React,{useState}from"react";export function SiteAutomationWizard(p){const[value,setValue]=useState("");return <section><input aria-label={"Draft "+p.projectId} value={value} onChange={e=>setValue(e.target.value)}/><button onClick={()=>p.onOpenTask({automationId:"site",briefRevision:1,requestKey:"request"})}>Open task</button></section>}',
              run: 'import React from"react";export const RunScreen=p=><div data-run={p.runId}>Existing run</div>;',
              icons: 'export const Globe=()=>null;',
            }[args.path]!,
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', source.outputFiles[0].text)(module, module.exports, require);
  const Screen = (module.exports as { SiteAutomationWorkspaceScreen: ComponentType<{ initialProjectId: string }> })
    .SiteAutomationWorkspaceScreen;
  const { createRoot } = await import('react-dom/client');
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const elements = (tag: string) => Array.from(container.getElementsByTagName(tag));
  const button = (text: string) => elements('button').find((element) => element.textContent === text)!;
  const click = async (label: string) => {
    await act(async () => {
      (props(button(label)).onClick as () => void)();
    });
  };
  const project = async (value: string) => {
    await act(async () => {
      (props(elements('select')[0]).onChange as (event: unknown) => void)({ target: { value } });
    });
  };
  const draft = () => elements('input').find((element) => element.getAttribute('aria-label') === 'Draft A')!;
  try {
    await act(async () => {
      root.render(createElement(Screen, { initialProjectId: 'A' }));
    });
    assert.equal(lookups, 0, 'Opening/listing does not inspect a task or prepare one');
    await act(async () => {
      (props(draft()).onChange as (event: unknown) => void)({ target: { value: 'Keep my draft' } });
    });
    await click('Open task');
    assert.equal(elements('div').filter((element) => element.hasAttribute('data-run')).length, 1);
    assert.equal(lookups, 2);
    assert.equal(reads, 1);
    await click('Вернуться к автоматизации сайта');
    available = false;
    await click('Open task');
    assert.equal(elements('div').filter((element) => element.hasAttribute('data-run')).length, 0);
    assert.equal(lookups, 3);
    assert.equal(props(draft()).value, 'Keep my draft');
    await click('Вернуться к автоматизации сайта');
    available = true;
    missing = true;
    await click('Open task');
    assert.equal(elements('div').filter((element) => element.hasAttribute('data-run')).length, 0);
    await click('Вернуться к автоматизации сайта');
    missing = false;
    await click('Open task');
    assert.equal(elements('div').filter((element) => element.hasAttribute('data-run')).length, 1);
    await project('B');
    available = false;
    await project('A');
    assert.equal(elements('div').filter((element) => element.hasAttribute('data-run')).length, 0);
    assert.equal(props(draft()).value, 'Keep my draft');
    await click('Вернуться к автоматизации сайта');
    available = true;
    const originalRead = api.getRun;
    let releaseRead!: () => void;
    const gate = new Promise<void>((done) => (releaseRead = done));
    api.getRun = async (id: string) => {
      await gate;
      return originalRead(id);
    };
    await click('Open task');
    await project('B');
    available = false;
    await project('A');
    assert.equal(elements('div').filter((element) => element.hasAttribute('data-run')).length, 0);
    available = true;
    await act(async () => {
      releaseRead();
    });
    assert.equal(
      elements('div').filter((element) => element.hasAttribute('data-run')).length,
      0,
      'Late success from the unmounted A attempt cannot overwrite the new denial',
    );
    assert.equal(props(draft()).value, 'Keep my draft');
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(globalThis, '__SITE_OWNER_TEST_API__');
    dom.restore();
  }
});
