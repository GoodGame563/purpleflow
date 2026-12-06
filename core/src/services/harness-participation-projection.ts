import { createHash } from 'node:crypto';
import { canonical } from '../adapters/schema.js';
import type { HarnessRun } from '../model/harness.js';
import type { ParticipationBlocker, ParticipationStore } from '../model/background.js';
import type { HarnessNotificationStore } from '../background/notification-delivery.js';
import { harnessExecutionRef } from './harness-execution-ref.js';

/** Host-only after-save projection. It never grants rights, answers questions, dispatches or resumes a run. */
export function synchronizeHarnessParticipation(
  run: HarnessRun,
  requests: Pick<ParticipationStore, 'observe'>,
  notifications: Pick<HarnessNotificationStore, 'projectionSequence'>,
  now: number,
): void {
  for (const attempt of run.attempts) {
    for (let index = 0; index < attempt.stages.length; index++) {
      const row = attempt.stages[index];
      const executionId = harnessExecutionRef(run, attempt.cycle, index);
      if (!executionId) continue;
      const source = { project: run.projectPath, kind: 'graph' as const, id: `${run.id}:${executionId}` };
      let blocker: ParticipationBlocker | null = null;
      if (attempt.cycle === run.cycle && (row.status === 'waiting' || row.status === 'blocked')) {
        const reason: ParticipationBlocker['reason'] =
          row.instructionGate?.state === 'waiting'
            ? 'ask'
            : row.instructionGate?.state === 'unavailable'
              ? 'conflict'
              : row.unknown
                ? 'unknown'
                : run.status === 'interrupted'
                  ? 'interrupted'
                  : row.status === 'waiting'
                    ? 'evidence'
                    : row.instructionGate?.state === 'denied'
                      ? 'access'
                      : 'unknown';
        const bindingDigest = createHash('sha256')
          .update(
            canonical({
              runId: run.id,
              cycle: attempt.cycle,
              stageId: row.stageId,
              executionId,
              snapshot: attempt.instructionSnapshot ?? null,
              question: row.instructionGate?.question ?? null,
              gate: row.instructionGate?.state ?? null,
              sha: row.sha ?? null,
              adapterOperationKey: row.adapterOperationKey ?? null,
              unknown: row.unknown ?? false,
              reason,
              page: row.backgroundProgram?.nextPage ?? null,
              cursor: row.backgroundProgram?.cursor ?? null,
            }),
          )
          .digest('hex');
        blocker = {
          link: {
            runId: run.id,
            cycle: attempt.cycle,
            stageId: row.stageId,
            executionId,
            attempt: attempt.stages.slice(0, index + 1).filter((candidate) => candidate.stageId === row.stageId).length,
          },
          scheduleId: run.background?.claim.scheduleId ?? null,
          reason,
          bindingDigest,
          policyHash: null,
          expiresAt: null,
        };
      }
      const sequence = notifications.projectionSequence(source, blocker);
      if (sequence !== null) requests.observe(source, sequence, blocker, now);
    }
  }
}
