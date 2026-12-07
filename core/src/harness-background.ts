import { backgroundDigest } from './background/authority.js';
import { MAX_WIRE_PAGE_BYTES, MAX_WIRE_CURSOR_BYTES, parseWirePage, pageImportStream } from './background/pages.js';
import type { BackgroundOwnedCommand } from './background/graph-port.js';
import type { BackgroundClaim, BackgroundSnapshot } from './model/background.js';
import type { HarnessRun } from './model/harness.js';
import type { RunResult } from './proc.js';
import type { LocalOwnerPort, StopRef } from './windows-receipts.js';
import { compileGraph } from './harness-graph.js';
import { jobSourcePageToWire } from './job-search-sources/page.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(','))
    throw new Error('Invalid persisted background binding');
}
export function sameBackgroundClaim(a: BackgroundClaim, b: BackgroundClaim): boolean {
  return (
    a.scheduleId === b.scheduleId && a.runId === b.runId && a.revision === b.revision && a.slot === b.slot && a.generation === b.generation
  );
}
export function sameStopRef(a: StopRef, b: StopRef): boolean {
  return a.profileId === b.profileId && a.ownerId === b.ownerId && a.attemptId === b.attemptId;
}
export function cleanOwnedOutcome(outcome: RunResult): boolean {
  return (
    outcome.localStop === 'verified' &&
    outcome.code === 0 &&
    !outcome.signal &&
    !outcome.timedOut &&
    !outcome.killed &&
    !outcome.spawnError &&
    !outcome.limitExceeded &&
    !outcome.encodingError &&
    !outcome.callbackError &&
    !outcome.stopReason
  );
}
export function failedOwnedOutcome(outcome: RunResult): boolean {
  return outcome.code !== null && outcome.code !== 0 && cleanOwnedOutcome({ ...outcome, code: 0 });
}

/** Structural validity is insufficient to authorize a terminal completion. */
export function backgroundOutcomeFault(run: HarnessRun): string | undefined {
  if (!run.background) return undefined;
  const rows = run.attempts.flatMap((attempt) => attempt.stages);
  for (const row of rows) {
    const execution = row.backgroundProgram;
    const last = execution?.commands.at(-1);
    for (const [index, command] of (execution?.commands ?? []).entries()) {
      if (
        !Object.hasOwn(command, 'previousCursor') ||
        (command.previousCursor !== null &&
          (typeof command.previousCursor !== 'string' || Buffer.byteLength(command.previousCursor) > MAX_WIRE_CURSOR_BYTES))
      )
        return 'Background command has no exact bounded input cursor';
      if (execution!.stream === null && command.previousCursor !== null) return 'Ordinary background command has an import cursor';
      const prior = execution!.commands[index - 1];
      if (prior && (!prior.wire || prior.wire.done || command.previousCursor !== prior.wire.nextCursor))
        return 'Background command input cursor contradicts its prior page';
    }
    if (execution && execution.stream !== null && last) {
      const cursor = last.state === 'committed' ? (last.wire?.nextCursor ?? last.previousCursor) : last.previousCursor;
      if (execution.cursor !== cursor || execution.nextPage !== last.pageNo + Number(last.state === 'committed'))
        return 'Background page boundary contradicts its exact command input';
    }
    if (
      row.status === 'passed' &&
      (!execution ||
        execution.phase !== 'finished' ||
        !last?.outcome ||
        !cleanOwnedOutcome(last.outcome) ||
        row.exitCode !== last.outcome.code)
    )
      return 'Passed background stage contradicts its owned outcome';
    if (
      row.status === 'failed' &&
      (!execution ||
        !['finished', 'abandoned'].includes(execution.phase) ||
        !last?.outcome ||
        !failedOwnedOutcome(last.outcome) ||
        row.exitCode !== last.outcome.code)
    )
      return 'Failed background stage contradicts its owned outcome';
    if (execution?.phase === 'finished' && !['passed', 'failed'].includes(row.status))
      return 'Finished background program contradicts its stage status';
  }
  if (
    run.status === 'passed' &&
    (run.stop ||
      run.candidateSha !== run.baseSha ||
      rows.some((row) => row.unknown || ['pending', 'running', 'waiting', 'blocked'].includes(row.status)))
  )
    return 'Passed background graph contradicts its stage outcomes';
  if (run.status === 'passed' && run.workflow.version === 2) {
    const graph = run.workflow;
    const current = run.attempts.at(-1)!.stages;
    const latest = new Map(current.map((row) => [row.stageId, row]));
    for (const row of current) {
      if (row.status !== 'failed' || row.returned) continue;
      const failures = graph.edges.filter((edge) => edge.from === row.stageId && edge.on === 'fail');
      if (!failures.length || failures.some((edge) => Object.hasOwn(edge, 'maxReturns')))
        return 'Passed background graph has an unhandled failed execution';
    }
    for (const id of compileGraph(graph).order) {
      const incoming = graph.edges.filter((edge) => edge.to === id && !Object.hasOwn(edge, 'maxReturns'));
      const selected =
        !incoming.length || incoming.some((edge) => latest.get(edge.from)?.status === (edge.on === 'pass' ? 'passed' : 'failed'));
      if ((latest.get(id)?.status === 'skipped') === selected) return 'Passed background graph contradicts its selected route';
    }
  }
  return undefined;
}
export function ownedCommandStopped(command: BackgroundOwnedCommand, owner: LocalOwnerPort): boolean {
  return command.state !== 'reserved' && command.outcome?.localStop === 'verified' && owner.lookup(command.ref) === 'verified';
}

/** Validate private JSON before it may be used for recovery or another command. */
export function validateBackgroundRun(run: HarnessRun, expected?: BackgroundClaim, snapshot?: BackgroundSnapshot): void {
  if (!run.background) {
    if (expected || run.attempts.some((attempt) => attempt.stages.some((row) => row.backgroundProgram)))
      throw new Error('Scheduled run has no background binding');
    return;
  }
  exact(run.background, ['claim', 'snapshotDigest']);
  const claim = run.background.claim;
  exact(claim, ['scheduleId', 'revision', 'runId', 'slot', 'generation']);
  if (
    [claim.scheduleId, claim.runId, claim.generation].some(
      (value) => typeof value !== 'string' || !value || value.length > 512 || /[\u0000-\u001f]/u.test(value),
    ) ||
    !Number.isSafeInteger(claim.revision) ||
    claim.revision < 1 ||
    !Number.isSafeInteger(claim.slot) ||
    claim.slot < 0 ||
    typeof run.background.snapshotDigest !== 'string' ||
    !hash.test(run.background.snapshotDigest) ||
    run.id !== claim.runId ||
    run.workflow.version !== 2 ||
    run.workflow.stages.some((stage) => stage.kind !== 'program' || stage.isolation !== 'trusted-host')
  )
    throw new Error('Invalid persisted scheduled run identity');
  if (expected && !sameBackgroundClaim(claim, expected)) throw new Error('Background claim does not match the saved run');
  if (
    snapshot &&
    (snapshot.digest !==
      backgroundDigest({ project: snapshot.project, request: snapshot.request, workflow: snapshot.workflow, baseSha: snapshot.baseSha }) ||
      run.background.snapshotDigest !== snapshot.digest ||
      run.projectPath !== snapshot.project ||
      run.request !== snapshot.request ||
      run.baseSha !== snapshot.baseSha ||
      backgroundDigest(run.workflow) !== backgroundDigest(snapshot.workflow))
  )
    throw new Error('Background snapshot does not match the saved run');
  const refs = new Set<string>();
  for (const attempt of run.attempts)
    for (const row of attempt.stages) {
      const execution = row.backgroundProgram;
      if (!execution) {
        if (row.launchState === 'issued' || row.status === 'passed') throw new Error('Issued scheduled program has no command proof');
        continue;
      }
      exact(execution, ['stream', 'passId', 'cursor', 'nextPage', 'phase', 'commands']);
      const stage = run.workflow.stages.find((item) => item.id === row.stageId);
      if (
        stage?.kind !== 'program' ||
        !Array.isArray(execution.commands) ||
        !Number.isSafeInteger(execution.nextPage) ||
        execution.nextPage < 1 ||
        !['between', 'issued', 'finished', 'abandoned'].includes(execution.phase) ||
        (execution.cursor !== null && typeof execution.cursor !== 'string')
      )
        throw new Error('Invalid background program metadata');
      if (stage.pageImport) {
        if (
          execution.stream !== pageImportStream(run.projectPath, stage.pageImport) ||
          typeof execution.passId !== 'string' ||
          !execution.passId
        )
          throw new Error('Background import scope changed');
      } else if (execution.stream !== null || execution.passId !== null || execution.cursor !== null || execution.commands.length > 1)
        throw new Error('Ordinary background program has import metadata');
      for (let index = 0; index < execution.commands.length; index++) {
        const command = execution.commands[index];
        if (!command || command.pageNo !== index + 1 || !['reserved', 'issued', 'proved', 'committed'].includes(command.state))
          throw new Error('Invalid background command sequence');
        exact(command.ref, ['profileId', 'attemptId', 'ownerId']);
        if (Object.values(command.ref).some((value) => typeof value !== 'string' || !uuid.test(value)))
          throw new Error('Invalid background stop reference');
        const key = command.ref.attemptId;
        if (refs.has(key)) throw new Error('Duplicate background owned command');
        refs.add(key);
        if (index < execution.commands.length - 1 && command.state !== 'committed')
          throw new Error('Unresolved command precedes a later issue');
        if ((command.state === 'proved' || command.state === 'committed') && !command.outcome)
          throw new Error('Background command has no result proof');
        if (command.outcome) {
          const out = command.outcome;
          if (
            (out.code !== null && !Number.isSafeInteger(out.code)) ||
            (out.signal !== null && typeof out.signal !== 'string') ||
            typeof out.stdout !== 'string' ||
            typeof out.stderr !== 'string' ||
            typeof out.timedOut !== 'boolean' ||
            typeof out.killed !== 'boolean' ||
            !Number.isFinite(out.durationMs) ||
            out.durationMs < 0 ||
            Buffer.byteLength(out.stdout) > MAX_WIRE_PAGE_BYTES ||
            Buffer.byteLength(out.stderr) > MAX_WIRE_PAGE_BYTES
          )
            throw new Error('Invalid background command outcome');
        }
        if (
          command.wire &&
          (!command.outcome ||
            !cleanOwnedOutcome(command.outcome) ||
            (stage.pageImport?.job
              ? !command.jobPage ||
                command.outcome.stdout !== '' ||
                command.outcome.stderr !== '' ||
                backgroundDigest(jobSourcePageToWire(command.jobPage)) !== backgroundDigest(command.wire)
              : backgroundDigest(parseWirePage(command.outcome.stdout)) !== backgroundDigest(command.wire)))
        )
          throw new Error('Background page proof changed');
        if (command.jobPage && !stage.pageImport?.job) throw new Error('Ordinary background command has a job page');
        if (command.receipt) {
          const receipt = command.receipt;
          if (
            !command.wire ||
            command.state !== 'committed' ||
            receipt.executionId !== row.executionId ||
            receipt.passId !== execution.passId ||
            receipt.pageNo !== command.pageNo ||
            receipt.receiptDigest !== backgroundDigest(command.wire) ||
            receipt.done !== command.wire.done ||
            receipt.recordCount !== command.wire.records.length ||
            !Number.isSafeInteger(receipt.insertedCount) ||
            receipt.insertedCount < 0 ||
            receipt.insertedCount > receipt.recordCount
          )
            throw new Error('Background page receipt changed');
        } else if (command.state === 'committed') throw new Error('Committed background page has no data receipt');
      }
      const last = execution.commands.at(-1);
      if (execution.phase === 'issued' && last?.state !== 'issued' && last?.state !== 'proved')
        throw new Error('Background issued phase has no issued command');
      if (
        execution.phase === 'finished' &&
        (!last || (stage.pageImport ? last.state !== 'committed' || !last.wire?.done : last.state !== 'proved'))
      )
        throw new Error('Background final phase has no terminal proof');
      if (execution.phase === 'between' && last && last.state !== 'reserved' && (last.state !== 'committed' || last.wire?.done))
        throw new Error('Background boundary has no prior page receipt');
    }
}

/** Never mutate the private proof while preparing a public history response. */
export function publicBackgroundRun(run: HarnessRun): HarnessRun {
  const copy = structuredClone(run);
  for (const attempt of copy.attempts)
    for (const row of attempt.stages) {
      const execution = row.backgroundProgram;
      if (!execution) continue;
      const receipts = execution.commands.flatMap((command) => (command.receipt ? [command.receipt] : []));
      row.backgroundSummary = {
        pages: receipts.length,
        records: receipts.reduce((n, receipt) => n + receipt.recordCount, 0),
        inserted: receipts.reduce((n, receipt) => n + receipt.insertedCount, 0),
      };
      if (execution.stream !== null) {
        delete row.stdout;
        delete row.stderr;
        delete row.events;
      }
      delete row.backgroundProgram;
    }
  return copy;
}
