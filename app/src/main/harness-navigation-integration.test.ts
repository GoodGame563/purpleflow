import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { HarnessNavigation } from './harness-navigation';

const main = ts.createSourceFile('index.ts', fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const preload = ts.createSourceFile(
  'preload.ts',
  fs.readFileSync(new URL('../preload/index.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
function find(source: ts.SourceFile, predicate: (node: ts.Node) => boolean): ts.Node {
  let result: ts.Node | undefined;
  function visit(node: ts.Node) {
    if (predicate(node)) result = node;
    else node.forEachChild(visit);
  }
  visit(source);
  assert.ok(result);
  return result;
}
function declaration(name: string) {
  return find(main, (node) => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(main);
}
const navigation = find(
  main,
  (node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(main) === 'harnessNavigation'),
).getText(main);
const ipcHandle = find(
  main,
  (node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(main) === 'handle'),
).getText(main);
const handlers = main.statements
  .filter(
    (node) =>
      ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) &&
      node.expression.expression.getText(main) === 'handle' &&
      /^'harness:(navigation-state|ready|unready|consumed)'$/.test(node.expression.arguments[0].getText(main)),
  )
  .map((node) => node.getText(main))
  .join('\n');
const click = find(
  main,
  (node) =>
    ts.isPropertyAssignment(node) &&
    node.name.getText(main) === 'onClick' &&
    node.initializer.getText(main).includes('harnessNavigation.enqueue'),
) as ts.PropertyAssignment;
const subscribe = find(preload, (node) => ts.isMethodDeclaration(node) && node.name.getText(preload) === 'onHarnessGo').getText(preload);
function navigationCallback(event: string) {
  const call = find(
    main,
    (node) =>
      ts.isCallExpression(node) && node.expression.getText(main) === 'webContents.on' && node.arguments[0]?.getText(main) === `'${event}'`,
  ) as ts.CallExpression;
  return call.arguments[1].getText(main);
}
const turn = async () => {
  for (let n = 0; n < 8; n++) await new Promise((resolve) => setImmediate(resolve));
};

function fixture() {
  const registered = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const deliveries: unknown[] = [],
    failures: unknown[] = [];
  let reads = 0,
    windows = 0,
    ignoredAcks = 0;
  const context: Record<string, unknown> = {
    HarnessNavigation,
    quitting: false,
    HIDDEN: false,
    host: {},
    win: null,
    harnessRendererEpoch: 1,
    isWebUrl: () => false,
    console: { error: (...args: unknown[]) => failures.push(args) },
    ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => registered.set(channel, fn) },
    callHarnessOwner: async (command: unknown, captured: unknown) => {
      assert.equal(captured, context.host);
      reads++;
      return { projectPath: 'fixture', request: command };
    },
    createWindow: () => {
      windows++;
      context.win = {
        isDestroyed: () => false,
        isMinimized: () => false,
        restore() {},
        show() {},
        focus() {},
        webContents: {
          isDestroyed: () => false,
          getURL: () => 'app-fixture',
          mainFrame: {},
          send: (channel: string, ...args: unknown[]) => {
            for (const listener of [...(listeners.get(channel) ?? [])]) listener({}, ...args);
          },
        },
      };
    },
  };
  const mainVm = vm.createContext(context);
  const run = (source: string) =>
    vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, mainVm);
  run(
    [
      declaration('currentHarnessRenderer'),
      navigation,
      declaration('advertiseHarnessNavigation'),
      declaration('focusWindow'),
      ipcHandle,
      handlers,
      `const click=${click.initializer.getText(main)};`,
    ].join('\n'),
  );
  const ipcRenderer = {
    on: (channel: string, fn: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(fn);
      listeners.set(channel, set);
    },
    removeListener: (channel: string, fn: (...args: unknown[]) => void) => listeners.get(channel)?.delete(fn),
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === 'harness:consumed' && ignoredAcks) {
        ignoredAcks--;
        return;
      }
      const win = context.win as { webContents: { mainFrame: object } };
      return registered.get(channel)!({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args);
    },
  };
  const preloadVm = vm.createContext({ ipcRenderer });
  vm.runInContext(
    ts.transpileModule(`let harnessSubscription=0;let handledHarnessNonce=0; const subscribe=({${subscribe}}).onHarnessGo;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    preloadVm,
  );
  return {
    context,
    registered,
    failures,
    reads: () => reads,
    windows: () => windows,
    deliveries,
    loseNextAck: () => {
      ignoredAcks++;
    },
    click: () => {
      context.current = context.host;
      return run("click('opaque-request',1);");
    },
    subscribe: () => {
      preloadVm.callback = (target: unknown) => deliveries.push(target);
      return vm.runInContext('subscribe(callback)', preloadVm) as () => void;
    },
    advertise: () => run('advertiseHarnessNavigation();'),
    cancelNavigation: () => {
      let prevented = false;
      context.webContents = (context.win as { webContents: object }).webContents;
      context.navigationEvent = {
        url: 'file:///neutral-document',
        preventDefault: () => {
          prevented = true;
        },
      };
      run(`(${navigationCallback('will-navigate')})(navigationEvent);`);
      assert.equal(prevented, true);
    },
    commitNavigation: () => run(`(${navigationCallback('did-navigate')})();`),
    queue: () => vm.runInContext('harnessNavigation', mainVm),
  };
}

test('actual cold-click and preload handshake retain the request until subscription and consume its nonce once', async () => {
  const f = fixture();
  f.click();
  assert.equal(f.windows(), 1);
  assert.equal(f.reads(), 0);
  assert.equal(f.deliveries.length, 0);
  const off = f.subscribe();
  await turn();
  assert.equal(f.reads(), 1);
  assert.equal(f.deliveries.length, 1);
  f.advertise();
  await turn();
  assert.equal(f.reads(), 1);
  assert.equal(f.deliveries.length, 1);
  off();
});

test('actual ready-before-host and Core restart re-advertise the live listener without reviving retired subscriptions', async () => {
  const f = fixture();
  f.click();
  f.context.host = null;
  const off = f.subscribe();
  await turn();
  assert.equal(f.reads(), 0);
  f.context.host = {};
  f.advertise();
  await turn();
  f.click();
  await turn();
  assert.equal(f.reads(), 1);
  assert.equal(f.deliveries.length, 1);
  f.context.host = {};
  f.advertise();
  await turn();
  f.click();
  await turn();
  assert.equal(f.reads(), 2);
  assert.equal(f.deliveries.length, 2);
  off();
  f.advertise();
  f.click();
  await turn();
  assert.equal(f.reads(), 2);
  assert.equal(f.deliveries.length, 2);
  const next = f.subscribe();
  await turn();
  assert.equal(f.reads(), 3);
  assert.equal(f.deliveries.length, 3);
  next();
});

test('actual handlers refuse old epochs and foreign frames while new subscriptions preserve current delivery', async () => {
  const f = fixture();
  f.click();
  const old = f.subscribe();
  await turn();
  f.context.harnessRendererEpoch = 2;
  const current = f.subscribe();
  old();
  await turn();
  f.click();
  await turn();
  assert.equal(f.deliveries.length, 2);
  const win = f.context.win as { webContents: { mainFrame: object } },
    event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  f.registered.get('harness:unready')!(event, 1, 2);
  assert.throws(() => f.registered.get('harness:ready')!({ sender: { mainFrame: {} }, senderFrame: {} }, 2, 20), /Запрос не из окна/);
  assert.throws(() => f.registered.get('harness:ready')!({ sender: win.webContents, senderFrame: {} }, 2, 20), /Запрос не из окна/);
  f.click();
  await turn();
  assert.equal(f.deliveries.length, 3);
  current();
});

test('a lost ACK is recovered by the next live subscription without repeating its renderer navigation', async () => {
  const f = fixture();
  f.loseNextAck();
  f.click();
  const old = f.subscribe();
  await turn();
  assert.equal(f.reads(), 1);
  assert.equal(f.deliveries.length, 1);
  old();
  const next = f.subscribe();
  await turn();
  assert.equal(f.reads(), 2);
  assert.equal(f.deliveries.length, 1);
  f.advertise();
  await turn();
  assert.equal(f.reads(), 2);
  next();
});

test('a prevented navigation preserves the listener; a committed main-document change rotates its epoch', async () => {
  const f = fixture();
  f.click();
  const off = f.subscribe();
  await turn();
  assert.equal(f.deliveries.length, 1);
  const epoch = f.context.harnessRendererEpoch;
  f.cancelNavigation();
  assert.equal(f.context.harnessRendererEpoch, epoch);
  f.click();
  await turn();
  assert.equal(f.deliveries.length, 2);
  off();
  f.commitNavigation();
  assert.ok(Number(f.context.harnessRendererEpoch) > Number(epoch));
  f.click();
  await turn();
  assert.equal(f.deliveries.length, 2);
  const next = f.subscribe();
  await turn();
  assert.equal(f.deliveries.length, 3);
  next();
});
