import type { HarnessRun, HarnessStage, HarnessStageResult } from '../model/harness.js';
import type { BackgroundClaim, PageCommitReceipt } from '../model/background.js';
import type { BackgroundOwnedCommand } from '../background/graph-port.js';
import type { JobSourceContext, JobSourcePage, JobSourcePorts, JobVacancyReadPort } from '../model/job-search-sources.js';
import type { SitePageWriter, Batch } from '../model/sites.js';
import type { Json } from '../model/adapters.js';
import type { LocalOwnerPort } from '../windows-receipts.js';
import { JobSearchSourcesService, JobSourceResponseError } from './job-search-sources.js';
import { jobSourcePageDigest, jobSourcePageToWire } from '../job-search-sources/page.js';
import { canonicalStreamKey } from '../background/import.js';
import { BackgroundPageError } from '../background/pages.js';
import { backgroundDigest } from '../background/authority.js';
import { cleanOwnedOutcome, ownedCommandStopped, sameBackgroundClaim } from '../harness-background.js';
import type { HarnessAdapterPort } from './harness-adapters.js';

type Program = Extract<HarnessStage, { kind: 'program' }>;
export interface HarnessJobSourceAccess {
  writer: SitePageWriter;
  reader: JobVacancyReadPort;
  position: JobSourcePorts['position'];
  readState: JobSourcePorts['readState'];
}

/** The adapter schema uses an optional string cursor; omission means the initial checkpoint. */
export function jobInvocationStage(stage: Program, cursor: string | null, pageNo: number): Program {
  if (!stage.pageImport?.job) return stage;
  const input = stage.adapterCall?.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'cursor'))
    throw new Error('JOB_SOURCE_INPUT: the saved binding must be an object without a cursor');
  const actual = structuredClone(stage);
  actual.adapterCall!.input = cursor === null ? structuredClone(input) : { ...structuredClone(input), cursor };
  if (Object.hasOwn(input, 'firstPageOfPass')) {
    if (typeof input.firstPageOfPass !== 'boolean' || !Number.isSafeInteger(pageNo) || pageNo < 1)
      throw new Error('JOB_SOURCE_INPUT: first page is an existing owner page number');
    (actual.adapterCall!.input as Record<string, Json>).firstPageOfPass = pageNo === 1;
  }
  return actual;
}

/** Normalize only the declared adapter page shape. Stream, sequence and scope are host facts. */
export function normalizeAdapterJobPage(output: Json | undefined): JobSourcePage {
  if (
    !output ||
    typeof output !== 'object' ||
    Array.isArray(output) ||
    Object.keys(output).some((key) => !['items', 'next', 'coverage'].includes(key)) ||
    !Array.isArray(output.items) ||
    !Object.hasOwn(output, 'coverage')
  )
    throw new JobSourceResponseError();
  const page = structuredClone({
    items: output.items,
    next: Object.hasOwn(output, 'next') ? output.next : null,
    coverage: output.coverage,
  }) as unknown as JobSourcePage;
  try {
    jobSourcePageDigest(page);
  } catch (error) {
    if (error instanceof TypeError || (error instanceof BackgroundPageError && error.code !== 'PAGE_RECEIPT_MISSING'))
      throw new JobSourceResponseError();
    throw error;
  }
  return page;
}

/** Thin coordinator over the existing collector and 02 command proof. It owns no timer or journal. */
export class HarnessJobSources {
  private readonly collector: JobSearchSourcesService;
  constructor(
    private readonly deps: {
      access: HarnessJobSourceAccess;
      owner: LocalOwnerPort;
      load(id: string): HarnessRun | null;
      assertClaim(run: HarnessRun): void;
      assertRead(project: string, stage: Program): void;
      quiescent?: HarnessAdapterPort['quiescent'];
    },
  ) {
    this.collector = new JobSearchSourcesService(deps.access.writer, deps.access.reader, {
      position: deps.access.position,
      readState: deps.access.readState,
      assertReadable: (context) => {
        this.current(context);
      },
      assertIssuedPage: (context, handle) => {
        const { run, row } = this.current(context);
        const command = row.backgroundProgram?.commands.find((command) => command.pageNo === handle.pageNo);
        if (
          !command ||
          command.state !== 'issued' ||
          row.backgroundProgram?.passId !== handle.passId ||
          command.previousCursor !== handle.previous ||
          run.stop ||
          row.unknown
        )
          throw new Error('JOB_SOURCE_COMMAND_NOT_ISSUED');
      },
      assertCompletedPage: (context, handle, digest) => {
        const { row } = this.current(context);
        const execution = row.backgroundProgram;
        const command = execution?.commands.find((command) => command.pageNo === handle.pageNo);
        if (
          !command ||
          command.state !== 'proved' ||
          execution?.passId !== handle.passId ||
          command.previousCursor !== handle.previous ||
          !command.jobPage ||
          !command.outcome ||
          !cleanOwnedOutcome(command.outcome) ||
          !ownedCommandStopped(command, deps.owner) ||
          jobSourcePageDigest(command.jobPage) !== digest ||
          backgroundDigest(jobSourcePageToWire(command.jobPage)) !== backgroundDigest(command.wire)
        )
          throw new Error('JOB_SOURCE_COMPLETED_PROOF_UNAVAILABLE');
      },
      readPage: async () => {
        throw new Error('JOB_SOURCE_DIRECT_READ_UNAVAILABLE: use the existing graph-owned adapter invocation');
      },
      // Unqualified provider claims never create cross-record confirmations.
      verifyReference: () => false,
    });
  }

  private context(run: HarnessRun, stage: Program, row: HarnessStageResult): JobSourceContext {
    const scope = stage.pageImport;
    if (!run.background || !scope?.job || !stage.adapterCall || !row.executionId) throw new Error('JOB_SOURCE_BINDING_UNAVAILABLE');
    const input = stage.adapterCall.input;
    const filters = input && typeof input === 'object' && !Array.isArray(input) ? (input.filters ?? {}) : {};
    return {
      claim: run.background.claim,
      stageId: stage.id,
      executionId: row.executionId,
      job: {
        projectId: run.projectPath,
        scope: { sourceId: scope.sourceId, accountId: scope.accountId, streamId: scope.streamId },
        ruleVersion: scope.job.ruleVersion,
        rules: scope.job.rules,
      },
      filters: filters as JobSourceContext['filters'],
    };
  }
  private current(context: JobSourceContext) {
    const run = this.deps.load(context.claim.runId);
    const stage = run?.workflow.stages.find((stage) => stage.id === context.stageId);
    const row = run?.attempts.at(-1)?.stages.find((row) => row.executionId === context.executionId);
    if (
      !run?.background ||
      stage?.kind !== 'program' ||
      !row ||
      row.status !== 'running' ||
      run.status !== 'running' ||
      run.stop ||
      row.unknown ||
      !sameBackgroundClaim(run.background.claim, context.claim) ||
      backgroundDigest(this.context(run, stage, row)) !== backgroundDigest(context)
    )
      throw new Error('JOB_SOURCE_AUTHORITY_CHANGED');
    this.deps.assertClaim(run);
    this.deps.assertRead(
      run.projectPath,
      jobInvocationStage(stage, row.backgroundProgram?.cursor ?? null, row.backgroundProgram?.nextPage ?? 1),
    );
    return { run, stage, row };
  }
  prepare(run: HarnessRun, stage: Program, row: HarnessStageResult) {
    return this.collector.preparePage(this.context(run, stage, row));
  }
  validateResponse(run: HarnessRun, stage: Program, row: HarnessStageResult, page: JobSourcePage): JobSourcePage {
    const execution = row.backgroundProgram;
    if (!execution?.passId) throw new Error('JOB_SOURCE_PASS_MISSING');
    const batch = this.collector.validateResponse(
      this.context(run, stage, row),
      {
        passId: execution.passId,
        pageNo: execution.nextPage,
        previous: execution.cursor,
      },
      page,
    );
    return structuredClone({ items: batch.items, next: batch.next, coverage: batch.coverage });
  }
  /** Release only the current page; already committed pages retain their paired receipts and queue effects. */
  abandon(run: HarnessRun, stage: Program, row: HarnessStageResult, stopping: boolean, acknowledgeOnly = false): boolean {
    const execution = row.backgroundProgram;
    if (!execution?.passId || !row.executionId || !this.deps.quiescent || !stage.adapterCall || !run.background || row.unknown)
      return false;
    const context = this.context(run, stage, row);
    const currentCommand = execution.commands.find((command) => command.pageNo === execution.nextPage);
    const prefixCommands = execution.commands.filter((command) => command.pageNo < execution.nextPage);
    if (
      prefixCommands.length !== execution.nextPage - 1 ||
      execution.commands.length !== prefixCommands.length + Number(!!currentCommand) ||
      prefixCommands.some((command, index) => command.pageNo !== index + 1 || command.state !== 'committed') ||
      (currentCommand && currentCommand.previousCursor !== execution.cursor)
    )
      return false;
    const prefix = prefixCommands.map((command) => {
      if (
        !command.receipt ||
        !command.jobPage ||
        !command.outcome ||
        !cleanOwnedOutcome(command.outcome) ||
        !ownedCommandStopped(command, this.deps.owner)
      )
        throw new Error('JOB_SOURCE_PREFIX_PROOF_UNAVAILABLE');
      return { batch: this.batch(run, stage, row, command), receipt: command.receipt };
    });
    const expectedIntent = `${run.id}:${run.cycle}:${row.executionId}:page:${execution.nextPage}`;
    const key = row.adapterOperation?.call.intent === expectedIntent ? (row.adapterOperationKey ?? null) : null;
    const binding = jobInvocationStage(stage, execution.cursor, execution.nextPage).adapterCall!;
    const executionRef = { runId: run.id, stageId: stage.id, executionId: row.executionId, attempt: run.cycle };
    const quiet = () => this.deps.quiescent!(run.projectPath, binding, executionRef, execution.nextPage, key);
    const proof = quiet();
    if (!proof.quiet) return false;
    const stopped = !!currentCommand && currentCommand.state === 'proved' && ownedCommandStopped(currentCommand, this.deps.owner);
    if (!proof.unissued && !stopped) return false;
    if (proof.unissued && currentCommand && currentCommand.state !== 'reserved') return false;
    if (!currentCommand && !(stopping || (row.status === 'waiting' && row.instructionGate?.state === 'waiting' && !row.ownerPid)))
      return false;
    const ref = currentCommand?.ref ?? null;
    const outcome = stopped ? 'stopped' : 'unissued';
    const expectedExecution = backgroundDigest(execution);
    const expectedRow = backgroundDigest(row);
    const verify = () => {
      const current = this.deps.load(run.id);
      const currentRow = current?.attempts.at(-1)?.stages.find((item) => item.executionId === row.executionId);
      if (
        !current?.background ||
        !currentRow ||
        current.cycle !== run.cycle ||
        current.storageFault ||
        current.quarantineReason ||
        current.background.snapshotDigest !== run.background!.snapshotDigest ||
        !sameBackgroundClaim(current.background.claim, run.background!.claim) ||
        backgroundDigest(current.workflow) !== backgroundDigest(run.workflow) ||
        backgroundDigest(currentRow.backgroundProgram) !== expectedExecution ||
        backgroundDigest(currentRow) !== expectedRow ||
        currentRow.unknown ||
        (stopping ? !current.stop || current.stop !== run.stop : current.stop !== run.stop)
      )
        return false;
      const fresh = quiet();
      return (
        fresh.quiet &&
        fresh.unissued === proof.unissued &&
        fresh.key === proof.key &&
        (!stopped || ownedCommandStopped(currentCommand!, this.deps.owner))
      );
    };
    if (!verify()) return false;
    const writer = this.deps.access.writer;
    const old = writer.readJobPassRelease(context.claim, stage.id, row.executionId, context.job, execution.passId, prefix);
    if (old) {
      if (
        old.pageNo !== execution.nextPage ||
        old.previous !== execution.cursor ||
        old.operationKey !== proof.key ||
        old.outcome !== outcome ||
        backgroundDigest(old.ref) !== backgroundDigest(ref)
      )
        throw new Error('JOB_SOURCE_RELEASE_ACK_CONFLICT');
    } else {
      if (acknowledgeOnly) return false;
      writer.abandonJobPass(context.claim, stage.id, row.executionId, context.job, execution.passId, {
        pageNo: execution.nextPage,
        previous: execution.cursor,
        operationKey: proof.key,
        ref,
        prefix,
        verify,
        ...(stopped ? { stop: { ref: currentCommand!.ref, owner: this.deps.owner } } : {}),
      });
    }
    if (currentCommand?.state === 'reserved') execution.commands.pop();
    execution.phase = 'abandoned';
    return true;
  }
  private batch(run: HarnessRun, stage: Program, row: HarnessStageResult, command: BackgroundOwnedCommand): Batch {
    const context = this.context(run, stage, row);
    if (!command.jobPage) throw new Error('JOB_SOURCE_RETAINED_PAGE_MISSING');
    return {
      stream: canonicalStreamKey(
        context.job.projectId,
        context.job.scope.sourceId,
        context.job.scope.accountId,
        context.job.scope.streamId,
      ),
      seq: command.pageNo - 1,
      ...structuredClone(command.jobPage),
    };
  }
  readReceipt(
    run: HarnessRun,
    stage: Program,
    row: HarnessStageResult,
    command: BackgroundOwnedCommand,
    claim: BackgroundClaim = run.background!.claim,
  ): PageCommitReceipt {
    if (!row.backgroundProgram?.passId || !row.executionId) throw new Error('JOB_SOURCE_PASS_MISSING');
    return this.deps.access.writer.readJobPageReceipt(
      claim,
      row.executionId,
      command.pageNo,
      row.backgroundProgram.passId,
      command.previousCursor,
      this.batch(run, stage, row, command),
    );
  }
  commit(run: HarnessRun, stage: Program, row: HarnessStageResult, command: BackgroundOwnedCommand): PageCommitReceipt {
    try {
      return this.readReceipt(run, stage, row, command);
    } catch (error) {
      if (!(error instanceof BackgroundPageError) || error.code !== 'PAGE_RECEIPT_MISSING') throw error;
    }
    const handle = this.collector.preparePage(this.context(run, stage, row), command.pageNo);
    this.collector.commitPage(handle, command.jobPage);
    return this.readReceipt(run, stage, row, command);
  }
}
