import type { HarnessInstructions } from './services/harness-instructions.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Orchestrator } from './orchestrator.js';
import { emptyUsage } from './agents/common.js';
import type { CoreOptions } from './runtime.js';
import type { CoreSettings, HarnessGraph, HarnessRun, HarnessWorkflow } from './types.js';

async function fixture(t: TestContext, codex?: NonNullable<CoreOptions['runners']>['codex']) {
  // Keep the fixture prefix short: the production lease path adds three UUIDs,
  // and qualification may already supply a long Windows TEMP directory.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hig-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const config = path.join(dir, 'gitconfig');
  fs.writeFileSync(config, '[user]\nname = Instruction Test\nemail = test@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'README.md'), 'base');
  git('add', '.');
  git('commit', '-qm', 'base');
  let calls = 0;
  const opts: CoreOptions = {
    dataDir: path.join(dir, 'data'),
    promptsDir: path.resolve('core/prompts'),
    env,
    getSettings: () => ({ toolPaths: { git: 'git' }, enabledAgents: ['codex'], agentTimeoutMin: 1 }) as CoreSettings,
    runners: {
      codex:
        codex ??
        (async () => {
          calls++;
          throw new Error('Program flow must not invoke a model');
        }),
      claude: async () => {
        calls++;
        throw new Error('No Claude');
      },
      opencode: async () => {
        calls++;
        throw new Error('No OpenCode');
      },
    },
  };
  let core = new Orchestrator(opts);
  t.after(() => {
    core.kernel.closeMemoryServices();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    project: fs.realpathSync.native(project),
    git,
    get core() {
      return core;
    },
    get calls() {
      return calls;
    },
    reopen() {
      core.kernel.closeMemoryServices();
      core = new Orchestrator(opts);
      return core;
    },
    marker(name: string) {
      return path.join(project, '.harness', name);
    },
  };
}
const program = (id: string, marker: string) => ({
  id,
  title: id,
  role: 'checks' as const,
  kind: 'program' as const,
  command: process.execPath,
  args: ['-e', `require('node:fs').appendFileSync('.harness/${marker}','x')`],
  isolation: 'trusted-host' as const,
  timeoutMs: 10000,
});
const linear = (marker: string): HarnessWorkflow => ({ version: 1, name: 'Owner question marker', stages: [program('checks', marker)] });
async function settled(core: Orchestrator, id: string): Promise<HarnessRun> {
  const deadline = Date.now() + 15000;
  for (;;) {
    const run = await core.getHarnessRun(id);
    assert.ok(run);
    if (run.status !== 'running') return run;
    assert.ok(Date.now() < deadline, 'Local gate continuation must settle');
    await delay(20);
  }
}
async function rule(core: Orchestrator, project: string, expected: string, scope = 'checks') {
  const revision = (await core.getHarnessInstructionDocuments(project)).revision;
  return core.saveHarnessInstructionDocument(project, revision, {
    id: 'command-rule',
    level: 'global',
    text: `Use command ${expected}.`,
    rules: [{ key: 'command', scope, value: expected, quote: `Use command ${expected}.` }],
  });
}

test('actual local program waits through restart, owner answer runs once, and document edits affect only the next run', async (t) => {
  const f = await fixture(t);
  await f.core.attachProject(f.project);
  await rule(f.core, f.project, 'python');
  const workflow = linear('once');
  await f.core.saveHarnessWorkflow(f.project, workflow);
  const waiting = await f.core.harness.start(f.project, 'Write marker once', workflow);
  assert.equal(waiting.status, 'waiting');
  assert.equal(fs.existsSync(f.marker('once')), false);
  const execution = waiting.attempts[0]!.stages[0]!.executionId!;
  const frozen = await f.core.getHarnessRunInstructions(f.project, waiting.id, 1);
  f.reopen();
  assert.equal((await f.core.getHarnessRun(waiting.id))!.status, 'waiting');
  assert.equal(fs.existsSync(f.marker('once')), false);
  let questions = await f.core.getHarnessInstructionQuestions(f.project, waiting.id, 1);
  const question = questions.questions[0]!;
  assert.equal(question.mode, 'formal');
  assert.equal(question.status, 'pending');
  assert.equal(question.conflicts[0]!.document.version, 1);
  assert.equal(questions.order, 'Write marker once');
  await assert.rejects(
    f.core.answerHarnessInstructionQuestion(f.dir, waiting.id, 1, execution, question.id, questions.revision, true),
    /another project member/,
  );
  await assert.rejects(
    f.core.answerHarnessInstructionQuestion(f.project, waiting.id, 1, 'wrong-execution', question.id, questions.revision, true),
    /waiting/,
  );
  await f.core.saveHarnessInstructionDocument(f.project, questions.revision, {
    id: 'unused',
    level: 'project',
    defaultEnabled: false,
    text: 'Not selected.',
    rules: [],
  });
  await assert.rejects(
    f.core.answerHarnessInstructionQuestion(f.project, waiting.id, 1, execution, question.id, questions.revision, true),
    /revision conflict/,
  );
  assert.equal(fs.existsSync(f.marker('once')), false);
  questions = await f.core.getHarnessInstructionQuestions(f.project, waiting.id, 1);
  await f.core.answerHarnessInstructionQuestion(f.project, waiting.id, 1, execution, question.id, questions.revision, true);
  const done = await settled(f.core, waiting.id);
  assert.equal(done.status, 'passed');
  assert.equal(fs.readFileSync(f.marker('once'), 'utf8'), 'x');
  await assert.rejects(
    f.core.answerHarnessInstructionQuestion(f.project, waiting.id, 1, execution, question.id, questions.revision, true),
    /waiting/,
  );
  assert.equal(fs.readFileSync(f.marker('once'), 'utf8'), 'x');
  assert.deepEqual(await f.core.getHarnessRunInstructions(f.project, waiting.id, 1), frozen);
  await rule(f.core, f.project, process.execPath);
  const next = linear('next');
  await f.core.saveHarnessWorkflow(f.project, next);
  const nextRun = await f.core.harness.start(f.project, 'New run with current rules', next);
  assert.equal(nextRun.status, 'passed');
  assert.equal(fs.readFileSync(f.marker('next'), 'utf8'), 'x');
  assert.equal((await f.core.getHarnessRunInstructions(f.project, nextRun.id, 1))!.stages[0]!.activeDocs[0]!.version, 2);
  assert.deepEqual(await f.core.getHarnessRunInstructions(f.project, waiting.id, 1), frozen);
  assert.equal(f.calls, 0);
});

test('follow-rule and changed command trust prevent marker effects; owner allow cannot restore command authority', async (t) => {
  const f = await fixture(t);
  await f.core.attachProject(f.project);
  await rule(f.core, f.project, 'python');
  const workflow = linear('follow');
  await f.core.saveHarnessWorkflow(f.project, workflow);
  const run = await f.core.harness.start(f.project, 'Follow or confirm', workflow);
  const q = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  await f.core.answerHarnessInstructionQuestion(
    f.project,
    run.id,
    1,
    run.attempts[0]!.stages[0]!.executionId!,
    q.questions[0]!.id,
    q.revision,
    false,
  );
  assert.equal((await f.core.getHarnessRun(run.id))!.status, 'blocked');
  assert.equal(fs.existsSync(f.marker('follow')), false);
  f.reopen();
  assert.equal(fs.existsSync(f.marker('follow')), false);
  const pendingWorkflow = linear('revoked');
  await f.core.saveHarnessWorkflow(f.project, pendingWorkflow);
  const pending = await f.core.harness.start(f.project, 'Permission is separate', pendingWorkflow);
  const pendingQ = await f.core.getHarnessInstructionQuestions(f.project, pending.id, 1);
  await f.core.saveHarnessWorkflow(f.project, linear('different-trusted-command'));
  await f.core.answerHarnessInstructionQuestion(
    f.project,
    pending.id,
    1,
    pending.attempts[0]!.stages[0]!.executionId!,
    pendingQ.questions[0]!.id,
    pendingQ.revision,
    true,
  );
  assert.equal((await settled(f.core, pending.id)).status, 'blocked');
  assert.equal(fs.existsSync(f.marker('revoked')), false);
  assert.equal(fs.existsSync(f.marker('different-trusted-command')), false);
  assert.equal(f.calls, 0);
});

test('graph keeps an independent actual branch running while the dependent marker and join wait for an owner answer', async (t) => {
  const f = await fixture(t);
  await f.core.attachProject(f.project);
  await rule(f.core, f.project, 'python', 'dependent');
  const workflow: HarnessGraph = {
    version: 2,
    name: 'Independent allowed branch',
    stages: [program('dependent', 'dependent'), program('independent', 'independent'), program('join', 'join')],
    edges: [
      { from: 'dependent', to: 'join', on: 'pass' },
      { from: 'independent', to: 'join', on: 'pass' },
    ],
  };
  await f.core.saveHarnessWorkflow(f.project, workflow);
  const run = await f.core.harness.start(f.project, 'Keep independent work', workflow);
  assert.equal(run.status, 'waiting');
  assert.equal(fs.readFileSync(f.marker('independent'), 'utf8'), 'x');
  assert.equal(fs.existsSync(f.marker('dependent')), false);
  assert.equal(fs.existsSync(f.marker('join')), false);
  f.reopen();
  const q = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  const row = run.attempts[0]!.stages.find((row) => row.stageId === 'dependent')!;
  await f.core.answerHarnessInstructionQuestion(f.project, run.id, 1, row.executionId!, q.questions[0]!.id, q.revision, true);
  const done = await settled(f.core, run.id);
  assert.equal(done.status, 'passed');
  for (const marker of ['dependent', 'independent', 'join']) assert.equal(fs.readFileSync(f.marker(marker), 'utf8'), 'x');
  assert.equal(f.calls, 0);
});

test('disclosure holds before the existing model callback, and owner answers never override a revoked executor grant', async (t) => {
  let semantic = 0,
    executions = 0;
  const f = await fixture(t, async (options) => {
    if (!options.systemPrompt?.startsWith('Проверь только соответствие')) {
      executions++;
      throw new Error('Revoked executor must not start');
    }
    semantic++;
    const input = JSON.parse(options.prompt) as {
      action: { actionId: string };
      documents: { id: string; version: number; hash: string; text: string }[];
    };
    const doc = input.documents.find((doc) => doc.id === 'agent-rule')!;
    options.onSession?.('synthetic-check-session');
    options.onTerminal?.({
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      code: 0,
      signal: null,
      killed: false,
      timedOut: false,
      turnCompleted: true,
      turnFailed: false,
    });
    return {
      ok: true,
      usage: emptyUsage(),
      text: JSON.stringify({
        status: 'checked',
        conflicts: [
          {
            document: { id: doc.id, version: doc.version, hash: doc.hash },
            quote: doc.text,
            reason: 'The requested source change conflicts with the selected rule.',
            affectedActions: [input.action.actionId],
          },
        ],
      }),
    };
  });
  const project = await f.core.attachProject(f.project);
  const member = project.members[0]!;
  await f.core.saveProjectAccess(project.projectId, project.version, 1, { executor: { [member.repoId]: 'write' } });
  const invocation = path.join(f.dir, 'SYNTHETIC-only.cmd');
  fs.writeFileSync(invocation, 'Synthetic fixture; never executed.');
  f.core.kernel.tools = async () => ({ codex: invocation, git: 'git', claude: '', opencode: '', agy: '', openspec: '' });
  await f.core.saveHarnessInstructionDocument(f.project, 0, {
    id: 'agent-rule',
    level: 'global',
    text: 'Do not change source.',
    rules: [],
  });
  await f.core.saveHarnessInstructionDocument(f.project, 1, {
    id: 'local-only',
    level: 'global',
    text: 'Keep analysis local.',
    rules: [{ key: 'transport', scope: 'instruction-analysis', value: 'local', quote: 'Keep analysis local.' }],
  });
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'Synthetic checker, revoked executor',
    stages: [
      {
        id: 'executor',
        title: 'Executor',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        isolation: 'project-only',
        timeoutMs: 10000,
        profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
        runtime: {
          kind: 'purpleflow',
          model: 'gpt-6.1-sol',
          effort: 'high',
          instructions: 'Perform the requested code task.',
          access: 'builtin-workspace-write',
        },
      },
    ],
  };
  await f.core.saveHarnessWorkflow(f.project, workflow);
  const run = await f.core.harness.start(f.project, 'Change README', workflow);
  assert.equal(run.status, 'waiting', run.attempts[0]?.stages[0]?.message);
  assert.equal(semantic, 0);
  assert.equal(executions, 0);
  let questions = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  const transmission = questions.questions.find((q) => q.status === 'pending')!;
  assert.equal(transmission.mode, 'disclosure');
  const execution = run.attempts[0]!.stages[0]!.executionId!;
  await f.core.answerHarnessInstructionQuestion(f.project, run.id, 1, execution, transmission.id, questions.revision, true);
  assert.equal((await settled(f.core, run.id)).status, 'waiting');
  assert.equal(semantic, 1);
  assert.equal(executions, 0);
  questions = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  const conflict = questions.questions.find((q) => q.status === 'pending')!;
  assert.equal(conflict.mode, undefined);
  assert.notEqual(conflict.id, transmission.id);
  const access = await f.core.getProjectAccess(project.projectId);
  await f.core.saveProjectAccess(project.projectId, project.version, access.accessVersion, { executor: { [member.repoId]: 'read' } });
  await f.core.answerHarnessInstructionQuestion(f.project, run.id, 1, execution, conflict.id, questions.revision, true);
  assert.equal((await settled(f.core, run.id)).status, 'blocked');
  assert.equal(semantic, 1);
  assert.equal(executions, 0);
  assert.equal(fs.readFileSync(path.join(f.project, 'README.md'), 'utf8'), 'base');
  assert.equal((await f.core.getHarnessInstructionDocuments(f.project)).documents.find((doc) => doc.id === 'agent-rule')!.version, 1);
});

test('a durable answer saved before its run transition resumes after restart without answering or executing twice', async (t) => {
  const f = await fixture(t);
  await f.core.attachProject(f.project);
  await rule(f.core, f.project, 'python');
  const workflow = linear('answer-recovery');
  await f.core.saveHarnessWorkflow(f.project, workflow);
  const run = await f.core.harness.start(f.project, 'Recover committed answer', workflow);
  let questions = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  const questionId = questions.questions[0]!.id;
  // Synthetic crash boundary: the existing owner decision committed, the run
  // transition did not. No executor/marker has been issued at this point.
  f.core.kernel.getMemoryServices().instructions.answer(questions.revision, questionId, true);
  f.reopen();
  assert.equal((await f.core.getHarnessRun(run.id))!.status, 'waiting');
  assert.equal(fs.existsSync(f.marker('answer-recovery')), false);
  questions = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  assert.equal(questions.questions[0]!.status, 'allowed-once');
  const execution = run.attempts[0]!.stages[0]!.executionId!;
  await f.core.answerHarnessInstructionQuestion(f.project, run.id, 1, execution, questionId, questions.revision, true);
  assert.equal((await settled(f.core, run.id)).status, 'passed');
  assert.equal(fs.readFileSync(f.marker('answer-recovery'), 'utf8'), 'x');
  await assert.rejects(
    f.core.answerHarnessInstructionQuestion(f.project, run.id, 1, execution, questionId, questions.revision, true),
    /waiting/,
  );
  assert.equal(fs.readFileSync(f.marker('answer-recovery'), 'utf8'), 'x');
  assert.equal(f.calls, 0);
});

test('checker dispatch independently rejects a grant revoked after an upstream authorization result', async (t) => {
  let models = 0;
  const f = await fixture(t, async () => {
    models++;
    throw new Error('Revoked checker must not dispatch');
  });
  const project = await f.core.attachProject(f.project);
  const member = project.members[0]!;
  const access = await f.core.saveProjectAccess(project.projectId, project.version, 1, { executor: { [member.repoId]: 'write' } });
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'Checker ACL initiation boundary',
    stages: [
      {
        id: 'executor',
        title: 'Executor',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        isolation: 'project-only',
        timeoutMs: 10000,
        profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
        runtime: {
          kind: 'purpleflow',
          model: 'gpt-6.1-sol',
          effort: 'high',
          instructions: 'Check the requested task.',
          access: 'builtin-workspace-write',
        },
      },
    ],
  };
  // Capture a genuine private attempt without issuing its executor.
  const prepare = Reflect.get(f.core.harness, 'prepare').bind(f.core.harness) as (
    root: string,
    request: string,
    workflow: HarnessWorkflow,
  ) => Promise<HarnessRun>;
  const run = await prepare(f.project, 'Synthetic initiation probe', workflow);
  const row = run.attempts[0]!.stages[0]!;
  row.executionId = 'checker-operation';
  row.assignment = {
    projectId: project.projectId,
    memberVersion: project.version,
    accessVersion: access.accessVersion,
    pins: { [member.repoId]: f.git('rev-parse', 'HEAD') },
    grants: { [member.repoId]: 'write' },
  };
  await f.core.saveProjectAccess(project.projectId, project.version, access.accessVersion, { executor: { [member.repoId]: 'read' } });
  f.core.kernel.tools = async () => ({ codex: 'SYNTHETIC-only', git: 'git', claude: '', opencode: '', agy: '', openspec: '' });
  const port = Reflect.get(f.core, 'harnessInstructions').call(f.core) as HarnessInstructions;
  // Simulate the already-completed upstream async check. The dispatch boundary
  // must still inspect current versions under the existing authority lock.
  const gate = await port.check(run, workflow.stages[0]!, row, { cwd: f.project, authorize: async () => {} });
  assert.equal(gate.state, 'unavailable');
  if (gate.state !== 'unavailable') throw new Error('Expected revoked dispatch');
  assert.match(gate.reason, /Assignment changed before checker dispatch/);
  assert.equal(models, 0);
});

test('agent receives the exact scoped owner exception while permanent instructions and other executions keep the frozen text', async (t) => {
  let inputText = '',
    checks = 0,
    executions = 0;
  const f = await fixture(t, async (options) => {
    const semantic = options.systemPrompt?.startsWith('Проверь только соответствие');
    options.onSession?.(semantic ? 'synthetic-owner-check' : 'synthetic-owner-execution');
    options.onTerminal?.({
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      code: 0,
      signal: null,
      timedOut: false,
      killed: false,
      turnCompleted: true,
      turnFailed: false,
    });
    if (semantic) {
      checks++;
      const dto = JSON.parse(options.prompt) as {
        action: { actionId: string };
        documents: { id: string; version: number; hash: string; text: string }[];
      };
      const doc = dto.documents.find((doc) => doc.id === 'write-rule')!;
      return {
        ok: true,
        usage: emptyUsage(),
        text: JSON.stringify({
          status: 'checked',
          conflicts: [
            {
              document: { id: doc.id, version: doc.version, hash: doc.hash },
              quote: doc.text,
              reason: 'The task requests a file change.',
              affectedActions: [dto.action.actionId],
            },
          ],
        }),
      };
    }
    executions++;
    inputText = options.systemPrompt ?? '';
    fs.writeFileSync(path.join(options.cwd, 'owner-approved.txt'), 'synthetic permitted change');
    return { ok: true, usage: emptyUsage(), text: 'Synthetic scoped owner task completed.' };
  });
  const project = await f.core.attachProject(f.project);
  const member = project.members[0]!;
  await f.core.saveProjectAccess(project.projectId, project.version, 1, { executor: { [member.repoId]: 'write' } });
  const invocation = path.join(f.dir, 'SYNTHETIC-only.cmd');
  fs.writeFileSync(invocation, 'Synthetic fixture; never executed.');
  f.core.kernel.tools = async () => ({ codex: invocation, git: 'git', claude: '', opencode: '', agy: '', openspec: '' });
  await f.core.saveHarnessInstructionDocument(f.project, 0, { id: 'write-rule', level: 'global', text: 'Do not write files.', rules: [] });
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'Owner exception input capture',
    stages: [
      {
        id: 'executor',
        title: 'Executor',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        isolation: 'project-only',
        timeoutMs: 10000,
        profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
        runtime: {
          kind: 'purpleflow',
          model: 'gpt-6.1-sol',
          effort: 'high',
          instructions: 'Preserve existing tests.',
          access: 'builtin-workspace-write',
        },
      },
    ],
  };
  await f.core.saveHarnessWorkflow(f.project, workflow);
  const run = await f.core.harness.start(f.project, 'Write owner-approved.txt', workflow);
  assert.equal(run.status, 'waiting', run.attempts[0]?.stages[0]?.message);
  assert.equal(executions, 0);
  const frozen = await f.core.getHarnessRunInstructions(f.project, run.id, 1);
  const questions = await f.core.getHarnessInstructionQuestions(f.project, run.id, 1);
  const question = questions.questions.find((question) => question.status === 'pending')!;
  const execution = run.attempts[0]!.stages[0]!.executionId!;
  await f.core.answerHarnessInstructionQuestion(f.project, run.id, 1, execution, question.id, questions.revision, true);
  const done = await settled(f.core, run.id);
  assert.equal(done.status, 'passed');
  assert.equal(checks, 1);
  assert.equal(executions, 1);
  assert.ok(inputText.startsWith(frozen!.stages[0]!.effectiveText!));
  assert.match(inputText, /Разовое подтверждение владельца/);
  assert.ok(inputText.includes(question.id));
  assert.ok(inputText.includes(execution));
  assert.ok(inputText.includes(question.effectHash));
  assert.ok(inputText.includes('Do not write files.'));
  assert.ok(inputText.includes('"version": 1'));
  assert.ok(inputText.includes('"scope": "executor"'));
  assert.deepEqual(await f.core.getHarnessRunInstructions(f.project, run.id, 1), frozen);
  assert.equal((await f.core.getHarnessInstructionDocuments(f.project)).documents.find((doc) => doc.id === 'write-rule')!.version, 1);
  const port = Reflect.get(f.core, 'harnessInstructions').call(f.core) as HarnessInstructions;
  assert.equal(
    port.executionText(done, done.workflow.stages[0]!, { ...done.attempts[0]!.stages[0]!, executionId: 'another-execution' }),
    frozen!.stages[0]!.effectiveText,
  );
  assert.equal(
    fs.existsSync(path.join(f.project, 'owner-approved.txt')),
    false,
    'the ordinary runner keeps the change in its assigned lease',
  );
});

test('checker receipt tolerates an unrelated document edit but rejects authority changed during that check', async (t) => {
  for (const edit of ['unrelated-document', 'revoke-grant'] as const)
    await t.test(edit, async (sub) => {
      let checks = 0,
        actors = 0;
      let concurrentEdit = async () => {};
      const f = await fixture(sub, async (options) => {
        const semantic = options.systemPrompt?.startsWith('Проверь только соответствие');
        if (semantic) {
          checks++;
          await concurrentEdit();
        } else {
          actors++;
          fs.writeFileSync(path.join(options.cwd, 'revision-proof.txt'), 'permitted synthetic actor');
        }
        options.onSession?.(semantic ? 'synthetic-revision-check' : 'synthetic-revision-actor');
        options.onTerminal?.({
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 1,
          code: 0,
          signal: null,
          timedOut: false,
          killed: false,
          turnCompleted: true,
          turnFailed: false,
        });
        return {
          ok: true,
          usage: emptyUsage(),
          text: semantic ? JSON.stringify({ status: 'checked', conflicts: [] }) : 'Synthetic actor done.',
        };
      });
      const project = await f.core.attachProject(f.project);
      const member = project.members[0]!;
      await f.core.saveProjectAccess(project.projectId, project.version, 1, { executor: { [member.repoId]: 'write' } });
      const invocation = path.join(f.dir, 'SYNTHETIC-only.cmd');
      fs.writeFileSync(invocation, 'Synthetic fixture; never executed.');
      f.core.kernel.tools = async () => ({ codex: invocation, git: 'git', claude: '', opencode: '', agy: '', openspec: '' });
      concurrentEdit =
        edit === 'unrelated-document'
          ? async () => {
              const before = await f.core.getHarnessInstructionDocuments(f.project);
              await f.core.saveHarnessInstructionDocument(f.project, before.revision, {
                id: 'other-note',
                level: 'stage',
                stage: 'other-stage',
                text: 'Not part of this frozen attempt.',
                rules: [],
              });
            }
          : async () => {
              const access = await f.core.getProjectAccess(project.projectId);
              await f.core.saveProjectAccess(project.projectId, project.version, access.accessVersion, {
                executor: { [member.repoId]: 'read' },
              });
            };
      const workflow: HarnessWorkflow = {
        version: 1,
        name: 'Concurrent checker state',
        stages: [
          {
            id: 'executor',
            title: 'Executor',
            role: 'executor',
            kind: 'agent',
            adapter: 'codex',
            isolation: 'project-only',
            timeoutMs: 10000,
            profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
            runtime: {
              kind: 'purpleflow',
              model: 'gpt-6.1-sol',
              effort: 'high',
              instructions: 'Preserve existing tests.',
              access: 'builtin-workspace-write',
            },
          },
        ],
      };
      await f.core.saveHarnessWorkflow(f.project, workflow);
      const run = await f.core.harness.start(f.project, 'Write revision-proof.txt', workflow);
      assert.equal(checks, 1, run.attempts[0]?.stages[0]?.message);
      assert.equal(run.status, edit === 'unrelated-document' ? 'passed' : 'blocked');
      assert.equal(actors, edit === 'unrelated-document' ? 1 : 0);
      const snapshot = await f.core.getHarnessRunInstructions(f.project, run.id, 1);
      assert.equal(
        snapshot!.stages[0]!.activeDocs.some((doc) => doc.id === 'other-note'),
        false,
      );
    });
});
