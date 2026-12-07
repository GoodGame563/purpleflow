import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import ts from 'typescript';

const mainFile = fs.existsSync(path.resolve('src/main/index.ts'))
  ? path.resolve('src/main/index.ts')
  : path.resolve('app/src/main/index.ts');
const text = fs.readFileSync(mainFile, 'utf8');
const source = ts.createSourceFile(mainFile, text, ts.ScriptTarget.Latest, true);
const stop = source.statements.find(
  (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'stopHost',
);
let beforeQuit: ts.Expression | undefined;
for (const node of source.statements) {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) continue;
  const call = node.expression;
  if (call.expression.getText(source) === 'app.on' && call.arguments[0]?.getText(source) === "'before-quit'")
    beforeQuit = call.arguments[1];
}
assert.ok(stop && beforeQuit);

function fixture() {
  const events = new EventEmitter();
  let kills = 0,
    quits = 0,
    focuses = 0,
    flushes = 0;
  const errors: string[] = [];
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const host: {
    process: EventEmitter & { postMessage(message: unknown): void; kill(): void };
    ready: Promise<void>;
    pending: typeof pending;
    background: boolean;
    stopping?: Promise<void>;
  } = {
    process: Object.assign(events, {
      postMessage() {},
      kill() {
        kills++;
      },
    }),
    ready: Promise.resolve(),
    pending,
    background: true,
  };
  const context = vm.createContext({
    host,
    seq: 0,
    quitting: false,
    quitConfirmed: false,
    backgroundError: null,
    setTimeout() {
      throw new Error('Owned background close must not use a kill timeout');
    },
    clearTimeout() {},
    flushDesigns() {
      flushes++;
    },
    focusWindow() {
      focuses++;
    },
    app: {
      quit() {
        quits++;
      },
    },
    dialog: {
      showErrorBox(_title: string, message: string) {
        errors.push(message);
      },
    },
    console,
  });
  const code = `${stop!.getText(source)}\nglobalThis.testStop=stopHost;\nglobalThis.testBeforeQuit=${beforeQuit!.getText(source)};`;
  vm.runInContext(
    ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
    context,
  );
  return {
    host,
    context,
    pending,
    stop: context.testStop as () => Promise<void>,
    beforeQuit: context.testBeforeQuit as (event: { preventDefault(): void }) => void,
    counts: () => ({ kills, quits, focuses, flushes }),
    errors,
  };
}
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

test('actual main stop waits for shutdown acknowledgement AND utility exit with no background kill timeout', async () => {
  const f = fixture();
  let done = false;
  const stopping = f.stop().then(() => {
    done = true;
  });
  assert.equal(f.pending.size, 1);
  assert.equal(f.counts().kills, 0);
  f.pending.values().next().value!.resolve(null);
  await settle();
  assert.equal(f.counts().kills, 1);
  assert.equal(done, false);
  f.host.process.emit('exit', 0);
  await stopping;
  assert.equal(done, true);
  assert.equal(f.pending.size, 0);
});

test('actual before-quit preserves the live utility and accessible window when owned close is refused', async () => {
  const f = fixture();
  let prevented = false;
  f.beforeQuit({
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(f.context.quitting, true);
  f.pending.values().next().value!.reject(new Error('owned close failed'));
  await settle();
  assert.deepEqual(f.counts(), { kills: 0, quits: 0, focuses: 1, flushes: 1 });
  assert.equal(f.context.quitting, false);
  assert.match(f.errors[0], /owned close failed/);
  assert.equal(f.pending.size, 0);
});

test('actual repeated quit stays fenced until owned drain and permits only the confirmed final quit', async () => {
  const f = fixture();
  let prevented = 0;
  const event = {
    preventDefault() {
      prevented++;
    },
  };
  f.beforeQuit(event);
  f.beforeQuit(event);
  assert.equal(prevented, 2);
  assert.equal(f.counts().quits, 0);
  f.pending.values().next().value!.resolve(null);
  f.host.process.emit('exit', 0);
  await settle();
  assert.equal(f.counts().quits, 1);
  assert.equal(f.context.quitConfirmed, true);
  f.beforeQuit(event);
  assert.equal(prevented, 2);
});

test('an update drain already marked quitting still vetoes external quit before confirmation', () => {
  const f = fixture();
  f.context.quitting = true;
  let prevented = 0;
  const event = {
    preventDefault() {
      prevented++;
    },
  };
  f.beforeQuit(event);
  assert.equal(prevented, 1);
  assert.equal(f.pending.size, 0);
  f.context.quitConfirmed = true;
  f.beforeQuit(event);
  assert.equal(prevented, 1);
});

test('actual synchronous shutdown send failure clears only its rejected attempt and an explicit retry posts again', async () => {
  const f = fixture();
  let posts = 0;
  f.host.process.postMessage = () => {
    posts++;
    if (posts === 1) throw new Error('post refused');
  };
  await assert.rejects(f.stop(), /post refused/);
  await settle();
  const second = f.stop();
  void second.catch(() => {});
  assert.equal(posts, 2);
  assert.equal(f.counts().kills, 0);
  assert.equal(f.pending.size, 1);
  f.pending.values().next().value!.resolve(null);
  f.host.process.emit('exit', 0);
  await second;
  assert.equal(f.counts().kills, 1);
});
