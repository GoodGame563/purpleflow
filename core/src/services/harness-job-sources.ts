import type { HarnessRun, HarnessStage, HarnessStageResult } from '../model/harness.js';
import type { BackgroundClaim, PageCommitReceipt } from '../model/background.js';
import type { BackgroundOwnedCommand } from '../background/graph-port.js';
import type { JobSourceContext, JobSourcePage, JobSourcePorts, JobVacancyReadPort } from '../model/job-search-sources.js';
import type { SitePageWriter, Batch } from '../model/sites.js';
import type { Json } from '../model/adapters.js';
import type { LocalOwnerPort } from '../windows-receipts.js';
import { JobSearchSourcesService } from './job-search-sources.js';
import { jobSourcePageDigest, jobSourcePageToWire } from '../job-search-sources/page.js';
import { canonicalStreamKey } from '../background/import.js';
import { BackgroundPageError } from '../background/pages.js';
import { backgroundDigest } from '../background/authority.js';
import { cleanOwnedOutcome, ownedCommandStopped, sameBackgroundClaim } from '../harness-background.js';

type Program = Extract<HarnessStage, { kind: 'program' }>;
export interface HarnessJobSourceAccess {
  writer: SitePageWriter;
  reader: JobVacancyReadPort;
  position: JobSourcePorts['position'];
  readState: JobSourcePorts['readState'];
}

/** The adapter schema uses an optional string cursor; omission means the initial checkpoint. */
export function jobInvocationStage(stage: Program, cursor: string | null): Program {
  if (!stage.pageImport?.job) return stage;
  const input = stage.adapterCall?.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'cursor'))
    throw new Error('JOB_SOURCE_INPUT: the saved binding must be an object without a cursor');
  const actual = structuredClone(stage);
  actual.adapterCall!.input = cursor === null ? structuredClone(input) : { ...structuredClone(input), cursor };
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
    throw new Error('JOB_SOURCE_OUTPUT_INVALID');
  const page = structuredClone({
    items: output.items,
    next: Object.hasOwn(output, 'next') ? output.next : null,
    coverage: output.coverage,
  }) as unknown as JobSourcePage;
  jobSourcePageDigest(page);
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
    this.deps.assertRead(run.projectPath, jobInvocationStage(stage, row.backgroundProgram?.cursor ?? null));
    return { run, stage, row };
  }
  prepare(run: HarnessRun, stage: Program, row: HarnessStageResult) {
    return this.collector.preparePage(this.context(run, stage, row));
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
