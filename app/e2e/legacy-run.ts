import fs from 'node:fs';
import path from 'node:path';
import type { RunFile } from '@purpleflow/core';
import type { Sandbox } from './harness';

/** Full pre-Harness RunFile v1 fixture in the existing RunStore index/backup format.
 * No engine or agent is involved in restoring an already completed run.
 */
export function installLegacyRun(box: Sandbox): RunFile {
  const at = (seconds: number) => new Date(Date.UTC(2026, 10, 29, 12, 0, seconds)).toISOString();
  const sha = box.git('rev-parse', 'HEAD');
  const branch = 'purpleflow/legacy-sample';
  box.git('branch', branch, sha);
  const run: RunFile = {
    version: 2,
    id: 'legacy-run-before-harness',
    changeId: 'legacy-sample',
    title: 'Старый прогон PurpleFlow',
    task: 'Сохранённый результат старого режима с планом, проверками и приёмкой',
    projectPath: box.repo,
    worktreePath: box.repo,
    branch,
    baseBranch: 'main',
    baseCommit: sha,
    commit: sha,
    mode: 'task',
    workspace: 'worktree',
    testCommand: 'node --version',
    models: { planner: 'claude-sonnet-4-6', executor: 'claude-sonnet-4-6', reviewer: 'claude-opus-4-6' },
    agents: { planner: 'claude', executor: 'claude', reviewer: 'codex' },
    status: 'finished',
    next: 'finish',
    attempts: [
      {
        stage: 'plan',
        attempt: 1,
        startedAt: at(0),
        endedAt: at(4),
        status: 'done',
        summary: 'План сохранён',
        output: 'Проверить существующий проект и его историю',
      },
      { stage: 'gate1', attempt: 1, startedAt: at(4), endedAt: at(5), status: 'done', summary: 'План принят' },
      {
        stage: 'implement',
        attempt: 1,
        startedAt: at(5),
        endedAt: at(8),
        status: 'done',
        summary: 'Результат сохранён',
        output: 'Существующие данные проекта доступны',
      },
      { stage: 'tests', attempt: 1, startedAt: at(8), endedAt: at(9), status: 'done', summary: 'Проверки пройдены' },
      { stage: 'review', attempt: 1, startedAt: at(9), endedAt: at(11), status: 'done', summary: 'Замечаний нет' },
      { stage: 'gate2', attempt: 1, startedAt: at(11), endedAt: at(12), status: 'done', summary: 'Результат принят' },
      { stage: 'finish', attempt: 1, startedAt: at(12), endedAt: at(13), status: 'done', summary: 'Завершено' },
    ],
    planRetries: 0,
    implAttemptsUsed: 1,
    implAttemptsLimit: 3,
    tests: [{ at: at(9), command: 'node --version', passed: true, exitCode: 0, durationMs: 1000, output: 'legacy-check-ok' }],
    reviews: [{ at: at(11), blocking: [], notes: [], passed: ['История сохранена'] }],
    gates: [
      { gate: 'gate1', at: at(5), decision: 'approve' },
      { gate: 'gate2', at: at(12), decision: 'accept' },
    ],
    totals: { input: 1200, output: 600, cacheRead: 300, cacheWrite: 0 },
    createdAt: at(0),
    updatedAt: at(13),
    finishedAt: at(13),
  };
  // These three fields first became mandatory in v2; migration must restore them.
  const { mode: _mode, workspace: _workspace, agents: _agents, ...stored } = run;
  const data = path.join(box.profile, 'data');
  const backup = path.join(data, 'runs', `${run.id}.json`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.writeFileSync(backup, JSON.stringify({ ...stored, version: 1 }, null, 2));
  fs.writeFileSync(path.join(data, 'runs.json'), JSON.stringify([{ id: run.id, runJsonPath: backup, createdAt: run.createdAt }]));
  return run;
}
