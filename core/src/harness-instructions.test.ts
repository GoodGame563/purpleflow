import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings, HarnessWorkflow } from './types.js';

test('owner instruction API derives project scope, keeps preview pure, captures private history and rejects cross-project IDs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-instruction-api-'));
  const core = new Orchestrator({
    dataDir: path.join(dir, 'data'),
    promptsDir: path.resolve('core/prompts'),
    env: process.env,
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
    runners: {
      codex: async () => {
        throw new Error('preview and external stage must never call a model');
      },
    },
  });
  t.after(() => {
    core.kernel.closeMemoryServices();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const repo = (name: string) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(root, 'README.md'), 'test');
    git('add', '.');
    git('commit', '-qm', 'base');
    return fs.realpathSync.native(root);
  };
  const one = repo('one'),
    two = repo('two'),
    unknown = repo('unknown');
  const project = await core.attachProject(one);
  await core.attachProject(two);
  for (const stage of ['stage:name', 'a'.repeat(81), '_leading']) {
    await assert.rejects(
      core.saveHarnessInstructionDocument(one, 0, { id: 'bad-stage', level: 'stage', stage, text: 'Stage text', rules: [] }),
      /Invalid Harness instruction stage ID/,
    );
  }
  assert.equal((await core.getHarnessInstructionDocuments(one)).revision, 0);
  const saved = await core.saveHarnessInstructionDocument(one, 0, {
    id: 'private',
    level: 'project',
    text: 'PROJECT-PRIVATE-v1',
    rules: [],
    ...({ owner: 'forged-project' } as object),
  });
  assert.equal(saved.document.owner, project.projectId);
  assert.equal((await core.getHarnessInstructionDocuments(two)).documents.length, 0);
  await assert.rejects(
    core.saveHarnessInstructionDocument(two, saved.rev, { id: 'private', level: 'project', text: 'overwrite', rules: [] }),
    /immutable/,
  );
  await assert.rejects(core.getHarnessInstructionDocuments(unknown), /missing or ambiguous/);
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'External report',
    stages: [
      {
        id: 'check',
        title: 'Check',
        role: 'checks',
        kind: 'external',
        timeoutMs: 1000,
        profile: {
          model: 'gpt-6.1-sol',
          effort: 'high',
          instructions: 'Base executor instruction',
          skills: ['one requested skill'],
          tools: ['file.read'],
        },
        instructionChoice: { enabled: [], disabled: [], extra: 'Stage custom instruction' },
      },
    ],
  };
  const large = structuredClone(workflow);
  const largeStage = large.stages[0]!;
  if (largeStage.kind !== 'external') throw new Error('Expected external stage');
  largeStage.profile.instructions = 'B'.repeat(60000);
  largeStage.instructionChoice!.extra = 'E'.repeat(50000);
  await core.saveHarnessWorkflow(one, large);
  const largePreview = await core.previewHarnessInstructions(one, 'Large instructions', large);
  const largeRun = await core.harness.start(one, 'Large instructions', large);
  const largeSnapshot = await core.getHarnessRunInstructions(one, largeRun.id, 1);
  assert.deepEqual(largeSnapshot!.stages, largePreview.stages);
  assert.match(largePreview.stages[0]!.effectiveText, /B{60000}/);
  assert.match(largePreview.stages[0]!.effectiveText, /E{50000}/);
  const preview = await core.previewHarnessInstructions(one, 'Report', workflow);
  const revision = (await core.getHarnessInstructionDocuments(one)).revision;
  await core.previewHarnessInstructions(one, 'Second draft', workflow);
  assert.equal((await core.getHarnessInstructionDocuments(one)).revision, revision);
  await core.saveHarnessWorkflow(one, workflow);
  assert.deepEqual(await core.getHarnessWorkflow(one), workflow);
  const run = await core.harness.start(one, 'Report', workflow);
  assert.equal(run.status, 'waiting');
  const captured = await core.getHarnessRunInstructions(one, run.id, 1);
  assert.deepEqual(captured!.stages, preview.stages);
  assert.doesNotMatch(JSON.stringify(run), /PROJECT-PRIVATE/);
  await assert.rejects(core.getHarnessRunInstructions(two, run.id, 1), /another project member/);
  await core.saveHarnessInstructionDocument(one, (await core.getHarnessInstructionDocuments(one)).revision, {
    id: 'private',
    level: 'project',
    text: 'PROJECT-PRIVATE-v2',
    rules: [],
  });
  assert.deepEqual((await core.getHarnessRunInstructions(one, run.id, 1))!.stages, captured!.stages);
  await assert.rejects(core.startHarnessRun(one, 'Report', workflow, undefined, preview.digest), /изменились после предпросмотра/);
  const next = await core.previewHarnessInstructions(one, 'Report', workflow);
  assert.equal(next.stages[0]!.activeDocs.find((doc) => doc.id === 'private')!.version, 2);
  // The trusted prepared launch path also enters prepare() without the public
  // start wrapper, as an already-authorized scheduled claim does.
  const legacyRun = await core.harness.start(unknown, 'Legacy prepared route', workflow);
  const legacyProject = (await core.listProjectMembers()).find((project) => project.members.some((member) => member.root === unknown))!;
  assert.ok(legacyProject);
  assert.deepEqual((await core.getProjectAccess(legacyProject.projectId)).stages, {});
  const legacySnapshot = await core.getHarnessRunInstructions(unknown, legacyRun.id, 1);
  assert.equal(legacySnapshot!.project, legacyProject.projectId);
  assert.equal(
    legacySnapshot!.stages[0]!.activeDocs.some((doc) => doc.id === 'private'),
    false,
  );
  const validStage = await core.saveHarnessInstructionDocument(one, (await core.getHarnessInstructionDocuments(one)).revision, {
    id: 'valid-stage',
    level: 'stage',
    stage: 'check',
    text: 'Stage text',
    rules: [],
  });
  assert.equal(validStage.document.stage, 'check');
  core.kernel.closeMemoryServices();
  assert.deepEqual((await core.getHarnessRunInstructions(one, run.id, 1))!.stages, captured!.stages);
});
