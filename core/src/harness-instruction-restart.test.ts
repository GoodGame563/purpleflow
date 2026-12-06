import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { Orchestrator } from './orchestrator.js';
import { ProjectMembersService } from './services/project-members.js';
import type { HarnessRun, CoreSettings } from './types.js';

const repository = fileURLToPath(new URL('../../', import.meta.url));
async function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hir-'));
  const project = path.join(dir, 'p'),
    data = path.join(dir, 'd');
  fs.mkdirSync(project);
  const config = path.join(dir, 'gitconfig');
  fs.writeFileSync(config, '[user]\nname = Restart Test\nemail = test@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env, windowsHide: true });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'base.txt'), 'base');
  git('add', '.');
  git('commit', '-qm', 'base');
  const script = path.join(dir, 'hold.mts');
  fs.writeFileSync(
    script,
    `
import fs from 'node:fs';
import { Orchestrator } from ${JSON.stringify(new URL('./orchestrator.ts', import.meta.url).href)};
const core = new Orchestrator({ dataDir:${JSON.stringify(data)}, promptsDir:${JSON.stringify(path.join(repository, 'core/prompts'))}, env:process.env,
  getSettings:()=>({toolPaths:{git:'git'}}), runners:{codex:async()=>{throw Error('No model');}} });
const p=${JSON.stringify(project)};
await core.attachProject(p);
await core.saveHarnessInstructionDocument(p,0,{id:'rule',level:'global',text:'Use another command.',
  rules:[{key:'command',scope:'route',value:'another-command',quote:'Use another command.'}]});
const program=id=>({id,title:id,role:'checks',kind:'program',command:process.execPath,
  args:['-e',"require('fs').appendFileSync('.harness/"+id+"','x')"],timeoutMs:10000,isolation:'trusted-host'});
const graph={version:2,name:'Pending restart',stages:[program('route'),program('join')],edges:[{from:'route',to:'join',on:'pass'}]};
await core.saveHarnessWorkflow(p,graph);
const run=await core.harness.start(p,'Write each marker once',graph);
if(run.status!=='waiting')throw Error('Expected owner question');
// Hold the actual existing inspection/transition lock, then let the parent kill
// this process. No synthetic PID or fake command/native receipt is used.
await core.harness['graphLocked'](run.id,async()=>{
  console.log(JSON.stringify(run));
  setInterval(()=>{},1000);
  await new Promise(()=>{});
});
`,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: repository,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '',
    stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    stderr += text;
  });
  const ready = new Promise<HarnessRun>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      output += text;
      if (output.includes('\n')) {
        try {
          resolve(JSON.parse(output.trim()) as HarnessRun);
        } catch (error) {
          reject(error);
        }
      }
    });
    child.on('error', reject);
    child.on('exit', () => {
      if (!output) reject(new Error('Child exited before locked wait: ' + stderr));
    });
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
  let core: Orchestrator | undefined;
  t.after(() => {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    core?.kernel.closeMemoryServices();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const run = await ready;
  const file = path.join(data, 'harness', 'runs', run.id + '.json'),
    lock = file + '.lock';
  assert.equal(fs.readFileSync(lock, 'utf8'), child.pid + '\nHARNESS_GRAPH_V2');
  const ended = once(child, 'close');
  child.kill('SIGKILL');
  await ended;
  clearTimeout(timeout);
  const open = () => {
    core?.kernel.closeMemoryServices();
    core = new Orchestrator({
      dataDir: data,
      promptsDir: path.join(repository, 'core/prompts'),
      env,
      getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
      runners: {
        codex: async () => {
          throw Error('No model');
        },
      },
    });
    return core;
  };
  return {
    dir,
    project,
    data,
    file,
    lock,
    run,
    open,
    registry: path.join(data, 'instructions', 'v1.json'),
    marker: (stage: string) => path.join(project, '.harness', stage),
  };
}

test('killed pending inspection reopens its exact question without effects and owner allow issues each marker once', async (t) => {
  const f = await fixture(t),
    runBytes = fs.readFileSync(f.file),
    registry = fs.readFileSync(f.registry);
  const index = path.join(f.project, '.git', 'index'),
    indexBytes = fs.readFileSync(index),
    indexMtime = fs.statSync(index).mtimeMs;
  const tracked = path.join(f.project, 'base.txt'),
    trackedStat = fs.statSync(tracked);
  fs.utimesSync(tracked, trackedStat.atime, new Date(trackedStat.mtimeMs + 2000));
  const core = f.open();
  const waiting = await core.getHarnessRun(f.run.id);
  assert.equal(waiting?.status, 'waiting');
  assert.equal(waiting.quarantineReason, undefined);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readFileSync(f.file), runBytes);
  assert.deepEqual(fs.readFileSync(f.registry), registry);
  assert.deepEqual(fs.readFileSync(index), indexBytes);
  assert.equal(fs.statSync(index).mtimeMs, indexMtime);
  // Repeated stable reads must not write even a transient polling lock.
  Object.defineProperty(core.harness, 'writeLockHeader', {
    value: () => {
      throw Error('readonly polling acquired a write lock');
    },
    configurable: true,
  });
  const mkdir = fs.mkdirSync,
    open = fs.openSync,
    write = fs.writeFileSync;
  const protectedWrite = (p: unknown) =>
    typeof p === 'string' && (p.includes('project-members.json') || p.startsWith(f.registry) || p.startsWith(f.file));
  t.mock.method(fs, 'mkdirSync', (...args: unknown[]) => {
    assert.ok(typeof args[0] !== 'string' || !args[0].endsWith('.lock'), 'GUI polling must not create a directory lock');
    return Reflect.apply(mkdir, fs, args);
  });
  t.mock.method(fs, 'openSync', (...args: unknown[]) => {
    assert.ok(!protectedWrite(args[0]) || !/[wa+]/.test(String(args[1])), 'GUI polling must not open a run/registry writer');
    return Reflect.apply(open, fs, args);
  });
  t.mock.method(fs, 'writeFileSync', (...args: unknown[]) => {
    assert.ok(!protectedWrite(args[0]), 'GUI polling must not write run or registry state');
    return Reflect.apply(write, fs, args);
  });
  assert.equal((await core.getHarnessRun(f.run.id))?.quarantineReason, undefined);
  assert.equal((await core.listHarnessRuns(f.project))[0]?.quarantineReason, undefined);
  assert.equal((await core.getHarnessInstructionQuestions(f.project, f.run.id, 1)).questions[0]?.status, 'pending');
  t.mock.restoreAll();
  assert.deepEqual(fs.readFileSync(f.file), runBytes);
  assert.deepEqual(fs.readFileSync(f.registry), registry);
  assert.deepEqual(fs.readFileSync(index), indexBytes);
  assert.equal(fs.statSync(index).mtimeMs, indexMtime);
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(fs.existsSync(f.marker('route')), false);
  assert.equal(fs.existsSync(f.marker('join')), false);
  const next = f.open();
  const questions = await next.getHarnessInstructionQuestions(f.project, f.run.id, 1),
    question = questions.questions[0]!;
  assert.equal(question.status, 'pending');
  await next.answerHarnessInstructionQuestion(
    f.project,
    f.run.id,
    1,
    f.run.attempts[0]!.stages[0]!.executionId!,
    question.id,
    questions.revision,
    true,
  );
  let done = await next.getHarnessRun(f.run.id);
  const deadline = Date.now() + 15000;
  while (done?.status === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    done = await next.getHarnessRun(f.run.id);
  }
  assert.equal(done?.status, 'passed');
  assert.equal(fs.readFileSync(f.marker('route'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(f.marker('join'), 'utf8'), 'x');
  await assert.rejects(() =>
    next.answerHarnessInstructionQuestion(
      f.project,
      f.run.id,
      1,
      f.run.attempts[0]!.stages[0]!.executionId!,
      question.id,
      questions.revision,
      true,
    ),
  );
});

test('pending lock recovery rejects ambiguous headers, issued or unknown state, stale action and non-open proof without changing registry', async (t) => {
  const f = await fixture(t),
    raw = fs.readFileSync(f.file),
    header = fs.readFileSync(f.lock),
    registry = fs.readFileSync(f.registry);
  const mutations: [string, (run: HarnessRun) => void][] = [
    [
      'adapter-stage',
      (run) => {
        Object.assign(run.workflow.stages[0]!, { adapterCall: {} });
      },
    ],
    [
      'adapter-operation',
      (run) => {
        Object.assign(run.attempts[0]!.stages[0]!, { adapterOperationKey: 'operation' });
      },
    ],
    [
      'issued',
      (run) => {
        run.attempts[0]!.stages[0]!.launchState = 'issued';
      },
    ],
    [
      'unknown',
      (run) => {
        run.attempts[0]!.stages[0]!.unknown = true;
      },
    ],
    [
      'agent-record',
      (run) => {
        Object.assign(run.attempts[0]!.stages[0]!, { agentExecution: { backend: 'unknown' } });
      },
    ],
    [
      'changed-action',
      (run) => {
        run.workflow.stages[0]!.timeoutMs++;
      },
    ],
    [
      'changed-question',
      (run) => {
        run.attempts[0]!.stages[0]!.instructionGate!.question = 'missing-question';
      },
    ],
    [
      'stale-owner',
      (run) => {
        run.ownerPid = 123;
      },
    ],
    [
      'external',
      (run) => {
        const stage = run.workflow.stages[0]!;
        run.workflow.stages[0] = {
          id: stage.id,
          title: stage.title,
          role: 'checks',
          kind: 'external',
          timeoutMs: stage.timeoutMs,
          profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
        };
      },
    ],
  ];
  for (const [name, mutate] of mutations)
    await t.test(name, async () => {
      const run = JSON.parse(raw.toString()) as HarnessRun;
      mutate(run);
      fs.writeFileSync(f.file, JSON.stringify(run));
      fs.writeFileSync(f.lock, header);
      const before = fs.readFileSync(f.file),
        core = f.open();
      if (name === 'adapter-stage') {
        // The integrated 05 validator rejects this malformed binding before recovery can read it.
        await assert.rejects(core.getHarnessRun(run.id), /Adapter operations require|Invalid adapter operation binding/);
      } else {
        const got = await core.getHarnessRun(run.id);
        assert.ok(got?.quarantineReason);
      }
      assert.deepEqual(fs.readFileSync(f.lock), header);
      assert.deepEqual(fs.readFileSync(f.file), before);
      assert.deepEqual(fs.readFileSync(f.registry), registry);
      assert.equal(fs.existsSync(f.marker('route')), false);
    });
  fs.writeFileSync(f.file, raw);
  for (const suffix of ['', '\nGRAPH_WRITE_PENDING', '\nHARNESS_GRAPH_V2\nextra']) {
    const bad = header.toString().split('\n')[0] + suffix;
    fs.writeFileSync(f.lock, bad);
    assert.ok((await f.open().getHarnessRun(f.run.id))?.quarantineReason);
    assert.equal(fs.readFileSync(f.lock, 'utf8'), bad);
    assert.deepEqual(fs.readFileSync(f.registry), registry);
  }
  fs.writeFileSync(f.lock, header);
  fs.writeFileSync(f.file + '.dirty', 'unresolved write');
  assert.ok((await f.open().getHarnessRun(f.run.id))?.quarantineReason);
  assert.deepEqual(fs.readFileSync(f.lock), header);
  fs.unlinkSync(f.file + '.dirty');
  for (const status of ['allowed-once', 'follow-rule', 'forged-id', 'consumed', 'empty-conflicts', 'quote', 'reason'] as const)
    await t.test(status, async () => {
      const core = f.open();
      core.kernel.closeMemoryServices();
      const state = JSON.parse(registry.toString());
      if (status === 'forged-id') {
        state.questions[0].id = 'altered-question-id';
        const run = JSON.parse(raw.toString());
        run.attempts[0].stages[0].instructionGate.question = 'altered-question-id';
        fs.writeFileSync(f.file, JSON.stringify(run));
      } else if (status === 'consumed') {
        // Preserve pending question while simulating the crash window after consumption.
        const q = state.questions[0];
        const fields = {
          attempt: q.attempt,
          snapshot: q.snapshot,
          orderHash: q.orderHash,
          planHash: q.planHash,
          stage: q.stage,
          actionId: q.actionId,
          scope: q.scope,
          effectHash: q.effectHash,
        };
        const canonical = JSON.stringify(Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))));
        const { createHash } = await import('node:crypto');
        state.consumed.push(createHash('sha256').update(canonical).digest('hex'));
      } else if (status === 'empty-conflicts') state.questions[0].conflicts = [];
      else if (status === 'quote') state.questions[0].conflicts[0].quote = 'Use';
      else if (status === 'reason') state.questions[0].conflicts[0].reason = 'A different persisted explanation.';
      else state.questions[0].status = status;
      fs.writeFileSync(f.registry, JSON.stringify(state));
      fs.writeFileSync(f.lock, header);
      const before = fs.readFileSync(f.registry),
        reopened = f.open(),
        got = await reopened.getHarnessRun(f.run.id);
      assert.ok(got?.quarantineReason);
      assert.deepEqual(fs.readFileSync(f.registry), before);
      assert.equal(reopened.kernel.getMemoryServices().instructions.revision, JSON.parse(before.toString()).rev);
      assert.deepEqual(fs.readFileSync(f.lock), header);
      assert.equal(fs.existsSync(f.marker('route')), false);
      f.open().kernel.closeMemoryServices();
      fs.writeFileSync(f.registry, registry);
      fs.writeFileSync(f.file, raw);
    });
});

test('recovery election refuses an owner or run change without deleting the changed lock or executing', async (t) => {
  const f = await fixture(t),
    raw = fs.readFileSync(f.file),
    header = fs.readFileSync(f.lock),
    registry = fs.readFileSync(f.registry);
  for (const mode of ['owner', 'run'] as const)
    await t.test(mode, async (sub) => {
      fs.writeFileSync(f.file, raw);
      fs.writeFileSync(f.lock, header);
      const core = f.open();
      let changed = false;
      if (mode === 'owner') {
        const read = fs.readFileSync;
        sub.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
          if (args[0] === f.lock && fs.existsSync(f.lock + '.recovery') && !changed) {
            changed = true;
            fs.writeFileSync(f.lock, process.pid + '\nHARNESS_GRAPH_V2');
          }
          return Reflect.apply(read, fs, args);
        });
      } else {
        const revision = Reflect.get(core.harness, 'revision').bind(core.harness) as (
          p: string,
        ) => Promise<{ sha: string; clean: boolean }>;
        Object.defineProperty(core.harness, 'revision', {
          value: async (p: string) => {
            if (fs.existsSync(f.lock + '.recovery') && !changed) {
              changed = true;
              const run = JSON.parse(raw.toString());
              run.attempts[0].stages[0].unknown = true;
              fs.writeFileSync(f.file, JSON.stringify(run));
            }
            return revision(p);
          },
        });
      }
      const got = await core.getHarnessRun(f.run.id);
      assert.ok(changed);
      assert.ok(got?.quarantineReason);
      sub.mock.restoreAll();
      assert.equal(fs.existsSync(f.lock + '.recovery'), false);
      assert.equal(fs.readFileSync(f.lock, 'utf8'), mode === 'owner' ? process.pid + '\nHARNESS_GRAPH_V2' : header.toString());
      assert.deepEqual(fs.readFileSync(f.registry), registry);
      assert.equal(fs.existsSync(f.marker('route')), false);
    });
});

test('negative PID cannot recover a pending graph through get or the owner mutation', async (t) => {
  const f = await fixture(t),
    runBytes = fs.readFileSync(f.file),
    registry = fs.readFileSync(f.registry);
  const malformed = '-7\nHARNESS_GRAPH_V2';
  fs.writeFileSync(f.lock, malformed);
  const core = f.open(),
    state = JSON.parse(registry.toString()),
    q = state.questions[0];
  assert.ok((await core.getHarnessRun(f.run.id))?.quarantineReason);
  await assert.rejects(
    () => core.answerHarnessInstructionQuestion(f.project, f.run.id, 1, f.run.attempts[0]!.stages[0]!.executionId!, q.id, state.rev, true),
    /quarantined|manual verification/,
  );
  assert.equal(fs.readFileSync(f.lock, 'utf8'), malformed);
  assert.deepEqual(fs.readFileSync(f.file), runBytes);
  assert.deepEqual(fs.readFileSync(f.registry), registry);
  assert.equal(fs.existsSync(f.marker('route')), false);
});

test('missing initialized instruction data is not recreated by get list or questions', async (t) => {
  const f = await fixture(t),
    registry = fs.readFileSync(f.registry),
    header = fs.readFileSync(f.lock);
  const instructions = path.dirname(f.registry),
    backup = path.join(f.dir, 'saved-instructions');
  for (const mode of ['directory', 'marker', 'snapshot'] as const)
    await t.test(mode, async () => {
      const core = f.open();
      core.kernel.closeMemoryServices();
      const marker = path.join(instructions, '.initialized'),
        markerBytes = fs.readFileSync(marker);
      if (mode === 'directory') fs.renameSync(instructions, backup);
      else if (mode === 'marker') fs.unlinkSync(marker);
      else {
        const state = JSON.parse(registry.toString());
        state.snapshots = [];
        fs.writeFileSync(f.registry, JSON.stringify(state));
      }
      let factoryCalls = 0;
      Object.defineProperty(core.kernel, 'getMemoryServices', {
        value: () => {
          factoryCalls++;
          throw Error('Missing data invoked lazy writer');
        },
      });
      assert.ok((await core.getHarnessRun(f.run.id))?.quarantineReason);
      assert.ok((await core.listHarnessRuns(f.project))[0]?.quarantineReason);
      await assert.rejects(() => core.getHarnessInstructionQuestions(f.project, f.run.id, 1), /Existing instruction registry/);
      assert.equal(factoryCalls, 0);
      assert.deepEqual(fs.readFileSync(f.lock), header);
      assert.equal(fs.existsSync(f.marker('route')), false);
      if (mode === 'directory') {
        assert.equal(fs.existsSync(instructions), false);
        fs.renameSync(backup, instructions);
      } else if (mode === 'marker') {
        assert.equal(fs.existsSync(marker), false);
        fs.writeFileSync(marker, markerBytes);
      } else fs.writeFileSync(f.registry, registry);
    });
});

test('readonly polling rejects concurrent member changes ambiguity and physical identity rewrite', async (t) => {
  const f = await fixture(t),
    registry = fs.readFileSync(f.registry),
    header = fs.readFileSync(f.lock);
  const memberFile = path.join(f.data, 'project-members.json'),
    original = fs.readFileSync(memberFile);
  for (const mode of ['during-read', 'ambiguous', 'identity'] as const)
    await t.test(mode, async (sub) => {
      fs.writeFileSync(memberFile, original);
      fs.writeFileSync(f.lock, header);
      const core = f.open();
      if (mode === 'during-read') {
        const verify = ProjectMembersService.prototype.verifyMember;
        let changed = false;
        sub.mock.method(
          ProjectMembersService.prototype,
          'verifyMember',
          function (this: ProjectMembersService, ...args: Parameters<typeof verify>) {
            const result = Reflect.apply(verify, this, args);
            if (!changed) {
              changed = true;
              const state = JSON.parse(original.toString());
              state.projects[0].version++;
              fs.writeFileSync(memberFile, JSON.stringify(state));
            }
            return result;
          },
        );
        assert.ok((await core.getHarnessRun(f.run.id))?.quarantineReason);
        assert.ok(changed);
        sub.mock.restoreAll();
        fs.writeFileSync(memberFile, original);
        // Isolate the questions read from recovery: its public facade first
        // performs a stable get (two verifies), then reads the question itself.
        fs.unlinkSync(f.lock);
        let secondChanged = false,
          verifies = 0;
        sub.mock.method(
          ProjectMembersService.prototype,
          'verifyMember',
          function (this: ProjectMembersService, ...args: Parameters<typeof verify>) {
            const result = Reflect.apply(verify, this, args);
            if (++verifies === 3) {
              secondChanged = true;
              const state = JSON.parse(original.toString());
              state.projects[0].version++;
              fs.writeFileSync(memberFile, JSON.stringify(state));
            }
            return result;
          },
        );
        await assert.rejects(() => core.getHarnessInstructionQuestions(f.project, f.run.id, 1), /changed/);
        assert.ok(secondChanged);
        assert.equal(fs.existsSync(f.lock), false);
        sub.mock.restoreAll();
        fs.writeFileSync(f.lock, header);
      } else {
        const state = JSON.parse(original.toString());
        if (mode === 'identity') state.projects[0].members[0].identity = '0'.repeat(64);
        else {
          const duplicate = structuredClone(state.projects[0]);
          const { randomUUID } = await import('node:crypto');
          duplicate.projectId = randomUUID();
          state.projects.push(duplicate);
        }
        fs.writeFileSync(memberFile, JSON.stringify(state));
        assert.ok((await core.getHarnessRun(f.run.id))?.quarantineReason);
        await assert.rejects(() => core.getHarnessInstructionQuestions(f.project, f.run.id, 1));
      }
      assert.deepEqual(fs.readFileSync(f.registry), registry);
      assert.deepEqual(fs.readFileSync(f.lock), header);
      assert.equal(fs.existsSync(f.marker('route')), false);
    });
  fs.writeFileSync(memberFile, original);
});
