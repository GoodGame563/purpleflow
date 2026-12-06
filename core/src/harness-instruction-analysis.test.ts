import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Kernel } from './kernel.js';
import { emptyUsage } from './agents/common.js';
import { harnessInstructionAnalysis } from './services/harness-instruction-analysis.js';
import { createInstructionService } from './services/instructions.js';
import type { HarnessStage, CoreSettings } from './types.js';

test('existing checker callback receives only selected-stage DTO and requires verified terminal/session and valid citations', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-check-dto-'));
  const store = createInstructionService({ dataDir: dir });
  let calls = 0,
    authorized = 0,
    allow = true;
  let mode: 'valid' | 'missing-terminal' | 'bad-json' | 'failed-turn' | 'bad-citation' = 'valid';
  const kernel = new Kernel({
    dataDir: dir,
    promptsDir: path.resolve('core/prompts'),
    env: process.env,
    getSettings: () => ({ toolPaths: {}, enabledAgents: ['codex'] }) as CoreSettings,
    runners: {
      codex: async (options) => {
        calls++;
        assert.equal(options.sandbox, 'read-only');
        assert.equal(options.userConfig, false);
        assert.doesNotMatch(options.prompt, /OTHER-STAGE-PRIVATE|DISABLED-PRIVATE|WHOLE-PLAN-PRIVATE/);
        const dto = JSON.parse(options.prompt) as Record<string, unknown>;
        assert.equal(dto.snapshot, undefined);
        assert.equal(dto.plan, undefined);
        assert.ok(Array.isArray(dto.documents));
        options.onSession?.('synthetic-check-session');
        if (mode !== 'missing-terminal')
          options.onTerminal?.({
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 1,
            code: 0,
            signal: null,
            timedOut: false,
            killed: false,
            turnCompleted: true,
            turnFailed: mode === 'failed-turn',
          });
        const doc = (dto.documents as { id: string; version: number; hash: string }[])[0]!;
        return {
          ok: true,
          usage: emptyUsage(),
          text:
            mode === 'bad-json'
              ? 'not JSON'
              : JSON.stringify({
                  status: 'checked',
                  conflicts: [
                    {
                      document: { id: doc.id, version: doc.version, hash: doc.hash },
                      quote: mode === 'bad-citation' ? 'invented quotation' : 'Keep reports local.',
                      reason: 'The request publishes a report.',
                      affectedActions: ['operation'],
                    },
                  ],
                }),
        };
      },
    },
  });
  kernel.tools = async () => ({ codex: 'SYNTHETIC-only', git: '', claude: '', opencode: '', agy: '', openspec: '' });
  t.after(() => {
    store.close();
    kernel.closeMemoryServices();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.saveDocument(0, { id: 'policy', level: 'global', owner: 'global', text: 'Keep reports local.', rules: [] });
  store.saveDocument(1, { id: 'disabled', level: 'global', owner: 'global', defaultEnabled: false, text: 'DISABLED-PRIVATE', rules: [] });
  const snapshot = store.createSnapshot(2, {
    attempt: 'run:1',
    project: 'project',
    order: 'Publish report',
    plan: 'WHOLE-PLAN-PRIVATE',
    stages: [
      { id: 'executor', enabled: [], disabled: [], extra: '', tools: [], skills: [] },
      { id: 'other', enabled: [], disabled: [], extra: 'OTHER-STAGE-PRIVATE', tools: [], skills: [] },
    ],
  });
  const action = {
    attempt: 'run:1',
    snapshot: snapshot.id,
    stage: 'executor',
    actionId: 'operation',
    scope: 'executor',
    effect: { request: 'Publish report' },
  };
  const input = store.analysisInput(action);
  const stage: Extract<HarnessStage, { kind: 'agent' }> = {
    id: 'executor',
    title: 'Executor',
    role: 'executor',
    kind: 'agent',
    adapter: 'codex',
    isolation: 'project-only',
    timeoutMs: 10000,
    profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
    runtime: { kind: 'purpleflow', model: 'gpt-6.1-sol', effort: 'high', instructions: '', access: 'builtin-workspace-write' },
  };
  const context = {
    dispatch: async <T>(start: () => Promise<T>) => start(),
    cwd: dir,
    authorize: async () => {
      authorized++;
      if (!allow) throw new Error('Current assignment revoked');
    },
  };
  const analyze = harnessInstructionAnalysis(kernel);
  const checked = await analyze(input, stage, context);
  assert.equal(checked.analysis.status, 'checked');
  assert.equal(calls, 1);
  assert.equal(authorized, 1);
  if (checked.analysis.status !== 'checked' || !checked.checker) throw new Error('Expected completed check');
  store.recordAnalysis(store.revision, action, checked.analysis, checked.checker);
  assert.equal(store.gate(action).state, 'waiting');
  for (const invalid of ['missing-terminal', 'bad-json', 'failed-turn'] as const) {
    mode = invalid;
    assert.equal((await analyze(input, stage, context)).analysis.status, 'unavailable');
  }
  mode = 'bad-citation';
  const stale = await analyze(input, stage, context);
  if (stale.analysis.status !== 'checked' || !stale.checker) throw new Error('JSON check expected');
  assert.throws(
    () =>
      store.recordAnalysis(
        store.revision,
        { ...action, actionId: 'different' },
        stale.analysis as Extract<typeof stale.analysis, { status: 'checked' }>,
        stale.checker!,
      ),
    /citation|scoped/,
  );
  allow = false;
  const before = calls;
  assert.equal((await analyze(input, stage, context)).analysis.status, 'unavailable');
  assert.equal(calls, before, 'revocation before dispatch prevents the synthetic model callback');
});
