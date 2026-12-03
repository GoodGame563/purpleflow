// Сервисы, которым не нужен прогон конвейера: хранилище данных, вложения, чистка места.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyUsage } from './agents/common.js';
import { checkCommand, detectProjectCommands } from './detect.js';
import { decide } from './gates.js';
import { makeTitle } from './ids.js';
import { Kernel } from './kernel.js';
import { agentModel } from './services/agents.js';
import { applyPending } from './services/control.js';
import { cleanStorage, getStorage } from './services/disk.js';
import { attachmentsBlock, saveAttachments } from './services/attachments.js';
import { testConnection } from './services/connection.js';
import {
  detectCommandsAI,
  getKnowledge,
  knowledgeBlock,
  learn,
  removeKnowledgeLesson,
  saveKnowledgeProfile,
  updateKnowledge,
} from './services/projects.js';
import { getPreview, startPreview, stopPreview } from './services/preview.js';
import { RunStore } from './store.js';
import type { CoreSettings, RunFile } from './types.js';

const kernel = (t: { after: (fn: () => void) => void }) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-svc-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const settings = { toolPaths: {} } as unknown as CoreSettings;
  return new Kernel({ dataDir, promptsDir: dataDir, env: process.env, getSettings: () => settings });
};

test('Knowledge: saving a profile preserves lessons learned after the tab loaded', (t) => {
  const k = kernel(t);
  const repo = '/tmp/pf-knowledge-profile';
  const old = { text: 'Old', at: '2026-01-01' };
  const learned = { text: 'New', at: '2026-01-02' };
  updateKnowledge(k, repo, () => ({ profile: 'Old profile', profileAt: '2026-01-01', lessons: [old] }));
  updateKnowledge(k, repo, (kn) => ({ ...kn, lessons: [...(kn.lessons ?? []), learned] }));

  assert.deepEqual(saveKnowledgeProfile(k, repo, ' New profile ', 'Old profile'), {
    profile: 'New profile',
    profileAt: '2026-01-01',
    lessons: [old, learned],
  });
  assert.throws(() => saveKnowledgeProfile(k, repo, 'Stale profile', 'Old profile'), /Профиль изменился/);
  assert.equal(getKnowledge(k, repo).profile, 'New profile');
});

test('Knowledge: removing a selected lesson preserves a refreshed profile and reordered lessons', (t) => {
  const k = kernel(t);
  const repo = '/tmp/pf-knowledge-lessons';
  const target = { text: 'Target', at: '2026-01-01', runId: 'r1' };
  const other = { text: 'Other', at: '2026-01-02', runId: 'r2' };
  const latest = { text: 'Latest', at: '2026-01-03', runId: 'r3' };
  updateKnowledge(k, repo, () => ({ profile: 'Old profile', lessons: [target, other] }));
  updateKnowledge(k, repo, () => ({ profile: 'Refreshed profile', profileAt: '2026-01-04', lessons: [latest, other, target] }));

  assert.deepEqual(removeKnowledgeLesson(k, repo, target), {
    profile: 'Refreshed profile',
    profileAt: '2026-01-04',
    lessons: [latest, other],
  });
  assert.deepEqual(removeKnowledgeLesson(k, repo, target).lessons, [latest, other]);
});

test('Knowledge: learn retains history and bounds both prompts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-lesson-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'project');
  const settings = { toolPaths: {}, models: {}, proxy: { baseUrl: '', apiKey: '' } } as unknown as CoreSettings;
  const prompts: string[] = [];
  let duringReply = () => {};
  let reply: string[] = [];
  const open = () =>
    new Kernel({
      dataDir: root,
      promptsDir: path.dirname(fileURLToPath(new URL('../prompts/lessons.md', import.meta.url))),
      env: {},
      getSettings: () => settings,
      runners: {
        claude: async ({ prompt }) => {
          prompts.push(prompt);
          duringReply();
          return { ok: true, text: JSON.stringify({ lessons: reply }), usage: emptyUsage() };
        },
      },
    });
  const k = open();
  t.mock.method(k, 'hasTool', async (name: string) => name === 'claude');
  t.mock.method(k, 'tools', async () => ({ git: '', claude: 'fixture-only', codex: '', opencode: '', agy: '', openspec: '' }));
  const run = {
    id: 'lesson-run',
    changeId: 'c',
    projectPath: repo,
    worktreePath: repo,
    worktreeRemoved: true,
    createdAt: '2026-01-01',
    attempts: [],
    reviews: [],
    tests: [],
    gates: [{ at: '2026-01-02', decision: 'reject', gate: 'gate1', comment: 'fixture feedback' }],
  } as unknown as RunFile;
  k.store.save(run);
  assert.equal(k.backgroundCurrent(run.id, k.backgroundToken(run.id)), true);
  const old = Array.from({ length: 41 }, (_, i) => ({
    text: 'fixture-rule-' + String(i).padStart(3, '0'),
    at: '2026-01-01',
    runId: 'source-' + i,
  }));
  updateKnowledge(k, repo, () => ({ profile: 'fixture profile', profileAt: '2026-01-03', lessons: old }));
  const projected = (text: string) => text.split(/\r?\n/).filter((line) => line.startsWith('- fixture-rule-'));
  const expected = old.slice(-40).map((row) => '- ' + row.text);
  const initialBlock = knowledgeBlock(k, run);
  reply = [old[0].text.toUpperCase(), 'fixture-rule-fresh'];
  duringReply = () => {
    removeKnowledgeLesson(k, repo, old[3]);
  };
  await learn(k, run);
  assert.equal(prompts.length, 1);
  const saved = getKnowledge(open(), repo);
  const retained = old.filter((_, i) => i !== 3);
  assert.equal(saved.lessons?.length, 41);
  assert.deepEqual(saved.lessons?.slice(0, -1), retained);
  const last = saved.lessons!.at(-1)!;
  assert.equal(last.text, 'fixture-rule-fresh');
  assert.equal(last.runId, run.id);
  assert.equal(new Date(last.at).toISOString(), last.at);
  assert.deepEqual(saved, { profile: 'fixture profile', profileAt: '2026-01-03', lessons: [...retained, last] });
  assert.deepEqual(projected(initialBlock), expected);
  assert.deepEqual(projected(prompts[0]), expected);
  assert.ok(prompts[0].includes('fixture feedback'));
  assert.ok(initialBlock.includes('fixture profile'));

  duringReply = () => {
    k.cancelBackground(run.id);
  };
  reply = ['fixture-rule-stale'];
  await learn(k, run);
  assert.equal(prompts.length, 2);
  assert.deepEqual(getKnowledge(open(), repo), saved);
});

test('saveAttachments: выход из каталога и странные имена не проходят, порядок сохраняется', (t) => {
  const k = kernel(t);
  const data = new Uint8Array([1]);
  const files = saveAttachments(k, 'r1', [
    { name: '../../evil.PNG', data },
    { name: '..\\..\\win.txt', data },
    { name: 'скрин экрана (1).png', data },
    { name: '', data },
    { name: 'x.p/ng', data },
  ]);
  const dir = path.join(k.opts.dataDir, 'attachments', 'r1');
  for (const f of files) assert.equal(path.dirname(f), dir, f);
  assert.equal(new Set(files).size, 5);
  assert.equal(path.basename(files[0]), '01-evil.png');
  assert.match(path.basename(files[2]), /^03-скрин-экрана-1-?\.png$/);
  assert.match(path.basename(files[3]), /^04-file/);
  assert.deepEqual(saveAttachments(k, 'r2', []), []);
});

test('attachmentsBlock: картинки — путём, текст — содержимым', (t) => {
  const k = kernel(t);
  const [img, txt] = saveAttachments(k, 'r', [
    { name: 'a.png', data: new Uint8Array([1]) },
    { name: 'b.txt', data: new TextEncoder().encode('содержимое лога') },
  ]);
  const block = attachmentsBlock(k, { id: 'r', attachments: [img, txt] } as RunFile);
  assert.ok(block.includes(img));
  assert.ok(block.includes('содержимое лога'));
  assert.equal(attachmentsBlock(k, { id: 'r' } as RunFile), '');
});

test('хранилище: чистка браузера, снимков и брошенных копий не трогает чужое', async (t) => {
  const k = kernel(t);
  const attempt = path.join(k.opts.dataDir, 'visual', 'r1', '1');
  fs.mkdirSync(path.join(attempt, 'chrome-profile'), { recursive: true });
  fs.writeFileSync(path.join(attempt, 'chrome-profile', 'state'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(attempt, 'shot.png'), Buffer.alloc(4096));
  const root = k.store.worktreesDir();
  fs.mkdirSync(path.join(root, 'orphan'), { recursive: true });
  fs.writeFileSync(path.join(root, 'orphan', 'f'), Buffer.alloc(4096));
  fs.mkdirSync(path.join(root, 'merge-keep'), { recursive: true });

  const items = await getStorage(k);
  const bytes = (id: string) => items.find((i) => i.id === id)?.bytes ?? 0;
  assert.ok(bytes('browser') > 0);
  assert.ok(bytes('shots') > 0);
  assert.ok(bytes('worktrees-orphan') > 0);

  assert.ok((await cleanStorage(k, 'browser')) > 0);
  assert.ok(!fs.existsSync(path.join(attempt, 'chrome-profile')));
  assert.ok(fs.existsSync(path.join(attempt, 'shot.png')));

  assert.ok((await cleanStorage(k, 'shots')) > 0);
  assert.ok(!fs.existsSync(path.join(attempt, 'shot.png')));

  await cleanStorage(k, 'worktrees-orphan');
  assert.ok(!fs.existsSync(path.join(root, 'orphan')));
  assert.ok(fs.existsSync(path.join(root, 'merge-keep')), 'копии слияния занимает идущая операция');
});

test('чистка готовых копий: вне каталога worktrees не удаляет, в похожем по имени — тоже', async (t) => {
  const k = kernel(t);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-svc-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const outside = `${k.store.worktreesDir()}-x`;
  fs.mkdirSync(outside, { recursive: true });
  const r = {
    id: 'r',
    changeId: 'c',
    createdAt: '2026-01-01',
    status: 'finished',
    workspace: 'worktree',
    projectPath: repo,
    worktreePath: outside,
    worktreeRemoved: true,
    attempts: [],
  } as unknown as RunFile;
  k.store.save(r);
  k.store.save({ ...r, worktreeRemoved: undefined });
  await cleanStorage(k, 'worktrees-done');
  assert.ok(fs.existsSync(outside));
});

test('RunStore.inProject: где живёт run.json', () => {
  const r = (p: Partial<RunFile>) => ({ workspace: 'worktree', mode: 'task', ...p }) as RunFile;
  assert.equal(RunStore.inProject(r({})), true);
  assert.equal(RunStore.inProject(r({ worktreeRemoved: true })), false);
  assert.equal(RunStore.inProject(r({ workspacePending: true })), false);
  assert.equal(RunStore.inProject(r({ workspace: 'branch', mode: 'quick' })), false);
  assert.equal(RunStore.inProject(r({ workspace: 'branch' })), true);
});

test('applyPending: заметка ждёт стадию агента, пауза — срабатывает сразу', (t) => {
  const k = kernel(t);
  const base = {
    id: 'r',
    changeId: 'c',
    createdAt: '2026-01-01',
    status: 'running',
    workspace: 'worktree',
    worktreeRemoved: true,
    attempts: [],
  };
  const note = { kind: 'note', text: 'учти', at: '1' };
  const pause = { kind: 'pause', at: '2' };
  const run = (p: object) =>
    ({
      ...base,
      interventions: [
        { at: '1', kind: 'note' },
        { at: '2', kind: 'pause' },
      ],
      ...p,
    }) as unknown as RunFile;

  assert.equal(applyPending(k, run({ next: 'implement' })), false);

  const onTests = run({ next: 'tests', pending: [note] });
  assert.equal(applyPending(k, onTests), false);
  assert.equal(onTests.pending?.length, 1);
  assert.equal(onTests.feedback, undefined);

  const onImpl = run({ next: 'implement', pending: [note], feedback: { source: 'tests', text: 'упало' } });
  assert.equal(applyPending(k, onImpl), false);
  assert.equal(onImpl.pending, undefined);
  assert.equal(onImpl.feedback?.source, 'tests');
  assert.match(onImpl.feedback?.text ?? '', /упало[\s\S]*учти/);
  assert.ok(onImpl.interventions?.[0].appliedAt);

  const paused = run({ next: 'tests', pending: [note, pause] });
  assert.equal(applyPending(k, paused), true);
  assert.equal(paused.status, 'stopped');
  assert.equal(paused.pending?.length, 1, 'заметка ждёт исполнителя и после паузы');
  assert.match(paused.message ?? '', /Пауза/);
});

test('makeTitle: первая строка, длинная — с многоточием', () => {
  assert.equal(makeTitle('  Сделай\nподробности'), 'Сделай');
  const long = makeTitle('я'.repeat(100));
  assert.equal(long.length, 78);
  assert.ok(long.endsWith('…'));
});

test('detectProjectCommands: менеджеры пакетов и языки, битый package.json не роняет', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-detect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inDir = (name: string, files: Record<string, string>) => {
    const d = path.join(dir, name);
    fs.mkdirSync(d);
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c);
    return detectProjectCommands(d);
  };
  const pkg = JSON.stringify({ scripts: { test: 'x', lint: 'y' }, dependencies: { a: '1' } });
  assert.deepEqual(inDir('npm', { 'package.json': pkg, 'package-lock.json': '{}' }), {
    testCommand: 'npm test',
    setupCommand: 'npm ci',
    lintCommand: 'npm run lint',
    detectedFrom: 'package.json',
  });
  assert.equal(inDir('pnpm', { 'package.json': pkg, 'pnpm-lock.yaml': '' }).setupCommand, 'pnpm install');
  assert.equal(inDir('nodeps', { 'package.json': '{"scripts":{}}' }).setupCommand, '');
  assert.equal(inDir('go', { 'go.mod': '' }).testCommand, 'go test ./...');
  assert.equal(inDir('poetry', { 'pyproject.toml': '[tool.poetry]\n[tool.ruff]\n' }).lintCommand, 'poetry run ruff check .');
  assert.equal(inDir('uv', { 'pyproject.toml': '', 'uv.lock': '' }).testCommand, 'uv run pytest');
  assert.equal(inDir('py', { 'pyproject.toml': '' }).testCommand, 'python -m pytest');
  assert.equal(inDir('rust', { 'Cargo.toml': '' }).testCommand, 'cargo test');
  assert.equal(inDir('empty', {}).detectedFrom, null);
  assert.doesNotThrow(() => inDir('broken', { 'package.json': '{ битый' }));
});

test('checkCommand: нет скрипта — подсказка; флаг и workspace — без ложной тревоги', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  assert.deepEqual(checkCommand(dir, 'npm run test'), []);
  assert.equal(checkCommand(dir, 'npm run build').length, 1);
  // Какой пакет — не понять, предупреждать не о чем.
  for (const cmd of ['pnpm --filter web dev', 'pnpm -r test', 'npm run -w web build', 'yarn workspace web build'])
    assert.deepEqual(checkCommand(dir, cmd), [], cmd);
});

test('битый runs.json: копии прогонов из резервных файлов не считаются брошенными', async (t) => {
  const k = kernel(t);
  const wt = path.join(k.store.worktreesDir(), 'live');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'f'), Buffer.alloc(4096));
  k.store.save({
    id: 'r',
    changeId: 'c',
    createdAt: '2026-01-01',
    status: 'running',
    worktreeRemoved: true,
    worktreePath: wt,
    attempts: [],
  } as unknown as RunFile);
  fs.writeFileSync(path.join(k.opts.dataDir, 'runs.json'), '{ битый');
  assert.equal((await getStorage(k)).find((i) => i.id === 'worktrees-orphan')?.bytes ?? 0, 0);
  await cleanStorage(k, 'worktrees-orphan');
  assert.ok(fs.existsSync(wt), 'идущий прогон не лишился копии');
});

test('testConnection: отвечают найденные агенты, у каждого своя модель; никого нет — понятная ошибка', async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-conn-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  for (const n of ['claude', 'codex']) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "${n} 1.0.0"\n`, { mode: 0o755 });
  const settings = {
    toolPaths: { claude: path.join(bin, 'claude'), codex: path.join(bin, 'codex') },
    proxy: { baseUrl: '', apiKey: '' },
    models: { planner: 'opus', executor: '', reviewer: 'gpt' },
    agents: { planner: 'claude', executor: 'claude', reviewer: 'codex' },
  } as unknown as CoreSettings;
  const k = new Kernel({
    dataDir: bin,
    promptsDir: bin,
    env: process.env,
    getSettings: () => settings,
    runners: {
      claude: (async () => ({ ok: true, text: 'готово\n', usage: emptyUsage() })) as never,
      codex: (async () => ({ ok: false, text: '', error: 'нет ключа', usage: emptyUsage() })) as never,
    },
  });
  const checks = await testConnection(k);
  const of = (a: string) => checks.find((c) => c.agent === a)!;
  assert.deepEqual([of('claude').ok, of('claude').model, of('claude').reply], [true, 'opus', 'готово']);
  assert.deepEqual([of('codex').ok, of('codex').model, of('codex').error], [false, 'gpt', 'нет ключа']);

  const none = new Kernel({
    dataDir: bin,
    promptsDir: bin,
    env: { PATH: '/нет' },
    getSettings: () => ({ ...settings, toolPaths: {} }),
  });
  await assert.rejects(testConnection(none), /Не найдены/);
});

test('решение, которое отклонено, не гасит сервер ручной проверки', async (t) => {
  const k = kernel(t);
  const r = {
    id: 'r',
    changeId: 'c',
    createdAt: '2026-01-01',
    status: 'waiting',
    next: 'gate2',
    worktreeRemoved: true,
    attempts: [],
  } as unknown as RunFile;
  k.store.save(r);
  const state = { status: 'ready', url: 'http://x', command: 'x' } as const;
  k.previews.set('r', state);
  await assert.rejects(decide(k, 'r', 'fix'), /Опишите/);
  await assert.rejects(decide(k, 'r', 'accept'), /только после исчерпания/);
  assert.equal(getPreview(k, 'r'), state);
  k.store.save({ ...r, next: 'gate1' });
  await assert.rejects(decide(k, 'r', 'fix', 'поправь'), /на приёмке/);
  assert.equal(getPreview(k, 'r'), state);
});

const previewRun = (t: { after: (fn: () => void) => void }, runCommand: string) => {
  const k = kernel(t);
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-prev-')));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const r = {
    id: 'r',
    changeId: 'c',
    createdAt: '2026-01-01',
    status: 'waiting',
    next: 'gate2',
    workspace: 'worktree',
    projectPath: wt,
    worktreePath: wt,
    runCommand,
    appUrl: 'http://127.0.0.1:{port}/',
    attempts: [],
  } as unknown as RunFile;
  k.store.save(r);
  return k;
};

test(
  'ручная проверка: сервер на свободном порту, повторный запуск — тот же, «Остановить» его гасит',
  { skip: process.platform === 'win32' },
  async (t) => {
    const k = previewRun(t, `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT,'127.0.0.1')"`);
    const events: string[] = [];
    k.on((e) => {
      if (e.type === 'preview.state') events.push(e.state.status);
    });
    t.after(() => stopPreview(k, 'r'));
    const state = await startPreview(k, 'r');
    assert.equal(state.status, 'ready');
    assert.equal(await (await fetch(state.url!)).text(), 'ok');
    assert.equal(await startPreview(k, 'r'), state);
    await stopPreview(k, 'r');
    assert.deepEqual(events, ['starting', 'ready', 'idle']);
    assert.equal(getPreview(k, 'r').status, 'idle');
    await assert.rejects(fetch(state.url!));
  },
);

test('ручная проверка: вывод работающего сервера виден и обновляется', { skip: process.platform === 'win32' }, async (t) => {
  const k = previewRun(
    t,
    `node -e "console.log('слушаю');require('http').createServer((q,s)=>{console.log('запрос '+q.url);s.end('ok')}).listen(process.env.PORT,'127.0.0.1')"`,
  );
  t.after(() => stopPreview(k, 'r'));
  const state = await startPreview(k, 'r');
  assert.equal(state.status, 'ready');
  await fetch(new URL('/hello', state.url!));
  for (let i = 0; i < 40 && !/запрос \/hello/.test(getPreview(k, 'r').output ?? ''); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(getPreview(k, 'r').output ?? '', /слушаю[\s\S]*запрос \/hello/);
  assert.equal(getPreview(k, 'r').status, 'ready');
});

test('ручная проверка: одновременные запросы запускают один сервер', { skip: process.platform === 'win32' }, async (t) => {
  const k = previewRun(t, `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT,'127.0.0.1')"`);
  t.after(() => stopPreview(k, 'r'));
  const starts: (string | undefined)[] = [];
  k.on((e) => {
    if (e.type === 'preview.state' && e.state.status === 'starting') starts.push(e.state.url);
  });
  const [first, second] = await Promise.all([startPreview(k, 'r'), startPreview(k, 'r')]);
  assert.equal(first.status, 'ready');
  assert.equal(second, first);
  assert.deepEqual(starts, [first.url]);
});

test(
  'ручная проверка: Stop отменяет запуск до выбора порта и позволяет начать заново',
  { skip: process.platform === 'win32' },
  async (t) => {
    const k = previewRun(t, `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT,'127.0.0.1')"`);
    t.after(() => stopPreview(k, 'r'));
    const cancelled = startPreview(k, 'r');
    await stopPreview(k, 'r');
    assert.equal((await cancelled).status, 'idle');
    const fresh = await startPreview(k, 'r');
    assert.equal(fresh.status, 'ready');
    assert.equal(await (await fetch(fresh.url!)).text(), 'ok');
  },
);

test(
  'ручная проверка: приложение упало — причина и вывод видны; нет команд — ошибка',
  { skip: process.platform === 'win32' },
  async (t) => {
    const k = previewRun(t, 'echo сломалось; exit 3');
    const state = await startPreview(k, 'r');
    assert.equal(state.status, 'failed');
    assert.match(state.error ?? '', /кодом 3/);
    assert.match(state.output ?? '', /сломалось/);
    k.store.save({ ...k.mustLoad('r'), runCommand: undefined });
    k.previews.clear();
    await assert.rejects(startPreview(k, 'r'), /Запуск приложения/);
  },
);

test('сканирование: на выбранном агенте с его моделью; не настроен — повтор на другом, таймаут — без повтора', async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scan-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  for (const n of ['claude', 'codex']) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "${n} 1.0.0"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'detect-commands.md'), 'найди команды');
  const settings = {
    toolPaths: { claude: path.join(bin, 'claude'), codex: path.join(bin, 'codex') },
    proxy: { baseUrl: '', apiKey: '' },
    models: { planner: 'opus', executor: 'sonnet', reviewer: 'gpt', scan: 'gpt-mini' },
    agents: { planner: 'claude', executor: 'claude', reviewer: 'codex', scan: 'codex' },
  } as unknown as CoreSettings;
  const calls: { agent: string; model?: string }[] = [];
  const reply = JSON.stringify({ setup: 'npm ci', lint: '', test: 'npm test', run: '', url: '', notes: {} });
  let codex: { ok: boolean; error?: string; timedOut?: boolean } = { ok: false, error: 'codex: агент не авторизован' };
  const k = new Kernel({
    dataDir: bin,
    promptsDir: bin,
    env: process.env,
    getSettings: () => settings,
    runners: {
      claude: (async (o: { model?: string }) => {
        calls.push({ agent: 'claude', model: o.model });
        return { ok: true, text: reply, usage: emptyUsage() };
      }) as never,
      codex: (async (o: { model?: string }) => {
        calls.push({ agent: 'codex', model: o.model });
        return { ...codex, text: codex.ok ? reply : '', usage: emptyUsage() };
      }) as never,
    },
  });
  // codex не вошёл — повторяет claude со своей моделью, а не с моделью codex.
  const r = await detectCommandsAI(k, bin);
  assert.equal(r.testCommand, 'npm test');
  assert.deepEqual(calls, [
    { agent: 'codex', model: 'gpt-mini' },
    { agent: 'claude', model: 'sonnet' },
  ]);

  calls.length = 0;
  codex = { ok: true };
  await detectCommandsAI(k, bin);
  assert.deepEqual(calls, [{ agent: 'codex', model: 'gpt-mini' }]);

  calls.length = 0;
  codex = { ok: false, error: 'codex: превышен предельный таймаут', timedOut: true };
  await assert.rejects(detectCommandsAI(k, bin), /таймаут/);
  assert.deepEqual(calls, [{ agent: 'codex', model: 'gpt-mini' }]);
});

test('agentModel: роль без своей модели не прячет модель другой роли на том же агенте', () => {
  const k = {} as Kernel;
  const agents = { planner: 'claude', executor: 'opencode', reviewer: 'opencode' } as const;
  assert.equal(agentModel(k, 'opencode', agents, { planner: 'opus', executor: '', reviewer: 'openrouter/x' }), 'openrouter/x');
  assert.equal(agentModel(k, 'opencode', agents, { planner: 'opus', executor: 'deepseek/v4', reviewer: 'openrouter/x' }), 'deepseek/v4');
  assert.equal(agentModel(k, 'opencode', agents, { planner: 'opus', executor: ' ', reviewer: '' }), '');
});
