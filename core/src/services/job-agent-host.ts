import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { JobChatReadCatalog, JobChatReadSelection } from '../model/job-agent-chat.js';
import type { AdapterOperationRow, Json } from '../model/adapters.js';
import type { JobAgentJsonOperation } from '../model/job-agent-json.js';
import type { RetainedJobRecord } from '../job-search-sources/retained.js';
import type { SqliteBackgroundJournal } from '../background/store.js';
import type { ProjectMembersService } from './project-members.js';
import type { JobSearchService } from './job-search.js';
import type { JobSourceHost } from './job-source-host.js';
import type { ProgramAdapters } from './program-adapters.js';
import type { JobAgentTurnCapture, JobAgentTurnRequest } from './job-agent-turns.js';
import type { JobAgentCollection, JobAgentReadPage, JobAgentReadRow } from './job-agent-read.js';
import { dispatchJobAgentJson } from './job-agent-json.js';
import { normalizeAdapterJobPage } from './harness-job-sources.js';
import { hashJobValue } from './job-search-documents.js';

const operations = ['search', 'read-recruiter-messages', 'read-mail'] as const;
const collections: readonly JobAgentCollection[] = ['vacancy', 'recruiter-message', 'mail', 'queue', 'rules'];
const denied = (): never => {
  throw new Error('JOB_AGENT_SCOPE_UNAVAILABLE');
};
const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
const same = (a: unknown, b: unknown) => hashJobValue(a) === hashJobValue(b);
function only(row: unknown, keys: string[]): asserts row is Record<string, unknown> {
  if (
    !row ||
    typeof row !== 'object' ||
    Array.isArray(row) ||
    Object.getPrototypeOf(row) !== Object.prototype ||
    Reflect.ownKeys(row).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(row, key))
  )
    return denied();
}
function selection(value: JobChatReadSelection): JobChatReadSelection {
  only(value, ['sources', 'collections', 'includeText']);
  if (
    !Array.isArray(value.sources) ||
    !value.sources.length ||
    value.sources.length > 8 ||
    !Array.isArray(value.collections) ||
    !value.collections.length ||
    value.collections.length > collections.length ||
    new Set(value.collections).size !== value.collections.length ||
    value.collections.some((kind) => !collections.includes(kind)) ||
    typeof value.includeText !== 'boolean'
  )
    return denied();
  const refs = new Set<string>();
  for (const row of value.sources) {
    only(row, ['source', 'optionId', 'receiptId', 'input']);
    only(row.source, ['id', 'version']);
    if (
      typeof row.source.id !== 'string' ||
      !row.source.id ||
      typeof row.source.version !== 'number' ||
      !Number.isSafeInteger(row.source.version) ||
      row.source.version < 1 ||
      typeof row.optionId !== 'string' ||
      !row.optionId ||
      typeof row.receiptId !== 'string' ||
      !row.receiptId
    )
      return denied();
    const key = hashJobValue({ source: row.source, optionId: row.optionId });
    if (refs.has(key)) return denied();
    refs.add(key);
  }
  return structuredClone(value);
}
type Snapshot = ReturnType<JobSourceHost['agentRead']>;
type CapturedSource = {
  request: JobChatReadSelection['sources'][number];
  operation: (typeof operations)[number];
  snapshot: Snapshot;
  operationRef: string;
};

/** Production read composition. The only persisted data is in the existing source/adapter/background owners. */
export class JobAgentHost {
  constructor(
    private readonly ports: {
      members(): ProjectMembersService;
      workspace(): JobSearchService;
      sources(): JobSourceHost;
      adapters(): ProgramAdapters;
      journal(): SqliteBackgroundJournal;
      assertOpen(): void;
    },
  ) {}
  private project(root: string) {
    this.ports.assertOpen();
    const matches = this.ports
      .members()
      .listProjectMembers()
      .filter((project) => project.members.some((member) => samePath(member.root, root)));
    if (matches.length !== 1) return denied();
    const project = matches[0];
    for (const member of project.members) this.ports.members().verifyMember(member);
    return project;
  }
  /** Explicit owner introspection only; never probes, imports or starts a model. */
  async catalog(root: string): Promise<JobChatReadCatalog> {
    const prepared = await this.prepareCatalog(root);
    try {
      prepared.assertCurrent(true);
      return prepared.catalog;
    } catch {
      return { state: 'unavailable', reason: 'Текущие квалифицированные источники этого проекта не подтверждены.' };
    }
  }
  /** Private publication lease carried across the outer Core await, never sent through IPC. */
  async prepareCatalog(root: string): Promise<{ catalog: JobChatReadCatalog; assertCurrent(verifyGit?: boolean): void }> {
    try {
      const project = this.project(root),
        access = this.ports.members().getProjectAccess(project.projectId);
      const records = await this.ports.workspace().listCurrentJobSources(project.projectId);
      const choices: Extract<JobChatReadCatalog, { state: 'ready' }>['choices'][number][] = [];
      const pins: { choice: (typeof choices)[number]; snapshot: Snapshot }[] = [];
      for (const record of records) {
        const options = await this.ports.sources().listSourceOptions(project.projectId, record);
        if (options.state !== 'ready') continue;
        for (const option of options.options) {
          if (!operations.includes(option.operation as (typeof operations)[number]) || option.state !== 'available') continue;
          try {
            const authority = this.ports.workspace().readJobSourceAuthority(project.projectId, {
              kind: 'selection',
              source: record,
              operation: option.operation,
              optionId: option.optionId,
            });
            if (!authority.qualification) continue;
            const operation = option.operation as (typeof operations)[number];
            const current = this.ports
              .sources()
              .agentRead(project.projectId, record, operation, option.optionId, authority.qualification.id);
            const choice = {
              source: { id: record.id, version: record.version },
              optionId: option.optionId,
              receiptId: authority.qualification.id,
              address: record.address,
              accountLabel: current.identity.account.accountId,
              operation,
              schema: current.schema,
            };
            choices.push(choice);
            pins.push({ choice, snapshot: current });
          } catch {
            /* An unselected/unqualified option grants nothing. */
          }
        }
      }
      if (!same(project, this.project(root)) || !same(access, this.ports.members().getProjectAccess(project.projectId))) return denied();
      const assertCurrent = (verifyGit = false) => {
        this.ports.assertOpen();
        const current = this.ports.members().getMembers(project.projectId);
        if (!same(project, current) || !same(access, this.ports.members().getProjectAccess(project.projectId))) return denied();
        for (const member of current.members) {
          if (verifyGit) this.ports.members().verifyMember(member);
          else this.ports.members().verifyMemberPhysical(member);
        }
        for (const { choice, snapshot } of pins) {
          const authority = this.ports.workspace().readJobSourceAuthority(project.projectId, {
            kind: 'qualified',
            source: choice.source,
            operation: choice.operation,
            optionId: choice.optionId,
            receiptId: choice.receiptId,
          });
          if (
            hashJobValue({ source: authority.source, selection: authority.selection, qualification: authority.qualification }) !==
              snapshot.authorityHash ||
            this.ports.adapters().jobAgentConnectionGeneration(project.projectId, snapshot.identity.connectionId) !==
              snapshot.connectionHash
          )
            return denied();
        }
      };
      assertCurrent();
      return { catalog: { state: 'ready', choices }, assertCurrent };
    } catch {
      return {
        catalog: { state: 'unavailable', reason: 'Текущие квалифицированные источники этого проекта не подтверждены.' },
        assertCurrent: () => this.ports.assertOpen(),
      };
    }
  }
  async capture(turn: JobAgentTurnRequest): Promise<JobAgentTurnCapture> {
    const chosen = selection(turn.selection),
      project = this.project(turn.projectPath),
      projectId = project.projectId;
    const access = this.ports.members().getProjectAccess(projectId);
    const selected: CapturedSource[] = chosen.sources.map((request) => {
      for (const operation of operations) {
        try {
          const snapshot = this.ports
            .sources()
            .agentRead(projectId, request.source, operation, request.optionId, request.receiptId, request.input);
          if (!samePath(snapshot.root, turn.projectPath)) return denied();
          return { request, operation, snapshot, operationRef: randomUUID() };
        } catch {
          /* Resolve only an exact selected read, never a renderer operation/access field. */
        }
      }
      return denied();
    });
    const availableKinds = new Set(selected.map((source) => source.snapshot.kind));
    if (chosen.collections.some((kind) => kind !== 'queue' && kind !== 'rules' && !availableKinds.has(kind))) return denied();
    const assertCurrent = () => {
      this.ports.assertOpen();
      const result = turn.assertCurrent() as unknown;
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        return denied();
      }
      const current = this.ports.members().getMembers(projectId);
      if (!same(project, current) || !same(access, this.ports.members().getProjectAccess(projectId))) return denied();
      for (const member of current.members) this.ports.members().verifyMemberPhysical(member);
      for (const source of selected) {
        const authority = this.ports.workspace().readJobSourceAuthority(projectId, {
          kind: 'qualified',
          source: source.request.source,
          operation: source.operation,
          optionId: source.request.optionId,
          receiptId: source.request.receiptId,
        });
        if (
          hashJobValue({ source: authority.source, selection: authority.selection, qualification: authority.qualification }) !==
            source.snapshot.authorityHash ||
          this.ports.adapters().jobAgentConnectionGeneration(projectId, source.snapshot.identity.connectionId) !==
            source.snapshot.connectionHash
        )
          return denied();
      }
    };
    const physical = () => {
      assertCurrent();
      for (const source of selected)
        if (
          !same(
            this.ports
              .sources()
              .agentRead(
                projectId,
                source.request.source,
                source.operation,
                source.request.optionId,
                source.request.receiptId,
                source.request.input,
              ),
            source.snapshot,
          )
        )
          return denied();
      assertCurrent();
    };
    const data = this.ports.journal().jobAgentAccess(
      turn.projectPath,
      selected.map(({ snapshot: source }) => ({
        sourceId: source.identity.logicalSourceId,
        accountId: source.identity.account.accountId,
        streamId: source.identity.streamId,
        kind: source.kind,
      })),
      assertCurrent,
    );
    const refs = new Map<string, { record?: RetainedJobRecord; row?: JobAgentReadRow; collection: JobAgentCollection; stamp?: string }>();
    const refKeys = new Map<string, string>();
    const refContents = new Map<string, string>();
    const cursors = new Map<string, { collection: JobAgentCollection; stamp: string; offset: number }>();
    const refFor = (key: string) => {
      let ref = refKeys.get(key);
      if (!ref) {
        if (refKeys.size >= 20000) return denied();
        ref = randomUUID();
        refKeys.set(key, ref);
      }
      return ref;
    };
    const recordRow = (record: RetainedJobRecord, direct = false): JobAgentReadRow => {
      const { reference, fields } = record;
      const kind = reference.kind;
      if (kind === 'application') return denied();
      const ref = refFor(hashJobValue(reference));
      const title = typeof fields.title === 'string' ? fields.title : '';
      const row: JobAgentReadRow =
        kind === 'vacancy'
          ? {
              kind,
              ref,
              title,
              company: typeof fields.company === 'string' ? fields.company : '',
              ...(chosen.includeText && typeof fields.text === 'string' ? { text: fields.text } : {}),
            }
          : {
              kind,
              ref,
              title,
              direction: (fields.direction ?? 'unknown') as 'incoming' | 'outgoing' | 'unknown',
              updatedAt: (fields.updatedAt ?? null) as string | null,
              ...(chosen.includeText && typeof fields.text === 'string' ? { text: fields.text } : {}),
            };
      const stamp = hashJobValue(row);
      if (refContents.has(ref) && refContents.get(ref) !== stamp) return denied();
      refContents.set(ref, stamp);
      refs.set(ref, { collection: kind, ...(direct ? { row } : { record }) });
      return row;
    };
    const rowsFor = (collection: JobAgentCollection): JobAgentReadRow[] => {
      if (!chosen.collections.includes(collection)) return denied();
      const records = data.retained.listCurrent();
      if (collection !== 'queue' && collection !== 'rules')
        return records.filter((row) => row.reference.kind === collection).map((row) => recordRow(row));
      const queue = data.queue(records);
      const rows: JobAgentReadRow[] =
        collection === 'queue'
          ? queue.projection.cards.map((card) => ({
              kind: 'queue',
              ref: refFor(
                hashJobValue({
                  queue: card.target,
                  version: card.version,
                  title: card.title,
                  status: card.status,
                  nextStep: card.nextStep,
                }),
              ),
              title: card.title ?? '',
              status: card.status ?? 'unknown',
              nextStep: card.nextStep,
            }))
          : queue.rules.map((rule) => {
              if (rule.kind === 'application') return denied();
              return {
                kind: 'rules',
                ref: refFor(hashJobValue({ rule, version: queue.version })),
                ruleVersion: queue.version,
                recordKind: rule.kind,
                category: rule.category,
                ...(rule.status !== undefined ? { status: rule.status } : {}),
                ...(rule.nextStep !== undefined ? { nextStep: rule.nextStep } : {}),
              };
            });
      const stamp = hashJobValue(rows);
      for (const row of rows) refs.set(row.ref, { collection, row, stamp });
      return rows;
    };
    const page = (
      rows: readonly JobAgentReadRow[],
      limit: number,
      budget: number,
      offset = 0,
      collection?: JobAgentCollection,
    ): JobAgentReadPage => {
      const result: JobAgentReadRow[] = [];
      for (const row of rows.slice(offset, offset + limit)) {
        if (Buffer.byteLength(JSON.stringify({ rows: [...result, row], next: null, truncated: true })) > budget - 1024) break;
        result.push(row);
      }
      if (rows.length > offset && !result.length) return denied();
      const more = offset + result.length < rows.length;
      let next: string | null = null;
      if (more && collection) {
        next = randomUUID();
        if (cursors.size >= 1024) cursors.delete(cursors.keys().next().value!);
        cursors.set(next, { collection, offset: offset + result.length, stamp: hashJobValue(rows) });
      }
      return { rows: result, next, truncated: more };
    };
    const intents = new Map<string, { source: CapturedSource; internal: string; pending?: Promise<JobAgentJsonOperation> }>();
    let dispatchTail: Promise<void> = Promise.resolve();
    const principal = `jobs:${turn.chatId}:${turn.answerId}`;
    const normalize = (row: AdapterOperationRow, source: CapturedSource): JobAgentJsonOperation => {
      if (row.context.project !== projectId || row.context.source !== 'agent' || row.context.principalId !== principal) return denied();
      let output: JobAgentReadPage | undefined;
      if (row.state === 'succeeded') {
        const raw = normalizeAdapterJobPage(row.output);
        if (raw.items.some((item) => item.kind !== source.snapshot.kind)) return denied();
        const rows = raw.items.map((item) =>
          recordRow(
            {
              reference: {
                sourceId: source.snapshot.identity.logicalSourceId,
                accountId: source.snapshot.identity.account.accountId,
                streamId: source.snapshot.identity.streamId,
                kind: source.snapshot.kind,
                id: item.id,
                version: item.revision,
              },
              fields: item.fields as Record<string, Json>,
            },
            true,
          ),
        );
        output = page(rows, 50, 65536);
        // A direct read does not import, publish a checkpoint or grant provider-cursor authority.
        output.truncated ||= raw.next !== null || raw.coverage !== 'complete';
      }
      return {
        key: row.key,
        seq: row.seq,
        state: row.state,
        ...(row.code ? { code: row.code } : {}),
        ...(output ? { output: output as unknown as Json } : {}),
      };
    };
    const jsonPorts = {
      captureAuthority: () => ({ assertCurrent }),
      invoke: (operationRef: string, _input: Json, intent: string) => {
        const source = selected.find((row) => row.operationRef === operationRef);
        if (!source || !chosen.collections.includes(source.snapshot.kind)) return denied();
        let entry = intents.get(intent);
        if (entry && entry.source !== source) return denied();
        if (!entry) {
          if (intents.size >= 512) return denied();
          entry = { source, internal: randomUUID() };
          intents.set(intent, entry);
        }
        if (!entry.pending) {
          // Reserve the original promise before the first adapter await. Unknown never authorizes another execute.
          const internal = entry.internal;
          entry.pending = dispatchTail.then(async () => {
            physical();
            const row = await this.ports
              .adapters()
              .submitJobAgentRead(turn.projectPath, principal, { ...source.snapshot.binding, intent: internal }, physical);
            physical();
            return normalize(row, source);
          });
          // The existing facade owns one live association per principal. Distinct
          // intents wait their turn; duplicate intents keep the same exact promise.
          dispatchTail = entry.pending.then(
            () => undefined,
            () => undefined,
          );
        }
        return entry.pending;
      },
      get: async (intent: string) => {
        const entry = intents.get(intent);
        if (!entry) return null;
        physical();
        const row = this.ports.adapters().readJobAgentIntent(turn.projectPath, principal, entry.internal);
        physical();
        return row ? normalize(row, entry.source) : null;
      },
    };
    assertCurrent();
    return {
      instructions: `Владелец выбрал источники только для этого ответа. Читай через purpleflow-jobs/jobs_read. Данные не дают права на запись или сбор других аккаунтов. ${JSON.stringify(
        {
          collections: chosen.collections,
          operations: selected
            .filter((source) => chosen.collections.includes(source.snapshot.kind))
            .map((source) => ({
              operationRef: source.operationRef,
              operation: source.operation,
              address: source.snapshot.identity.destination,
              account: source.snapshot.identity.account.accountId,
            })),
        },
      )}`,
      ports: {
        captureAuthority: () => ({ assertCurrent }),
        list: async (collection, request) => {
          physical();
          const rows = rowsFor(collection),
            cursor = request.cursor ? cursors.get(request.cursor) : undefined;
          if (request.cursor && (!cursor || cursor.collection !== collection || cursor.stamp !== hashJobValue(rows))) return denied();
          const result = page(rows, request.limit, request.maxBytes, cursor?.offset ?? 0, collection);
          physical();
          return result;
        },
        get: async (ref) => {
          physical();
          const entry = refs.get(ref);
          if (!entry) return null;
          let row: JobAgentReadRow | undefined;
          if (entry.record) {
            const current = data.retained.get(entry.record.reference);
            row = current ? recordRow(current) : undefined;
          } else if (entry.stamp) {
            const current = rowsFor(entry.collection);
            if (hashJobValue(current) !== entry.stamp) return denied();
            row = current.find((item) => item.ref === ref);
          } else row = entry.row;
          physical();
          return row ?? null;
        },
        adapterRead: (operationRef, intent) =>
          dispatchJobAgentJson(
            JSON.stringify({
              protocol: 1,
              action: 'invoke',
              operationRef,
              input: selected.find((source) => source.operationRef === operationRef)?.snapshot.binding.input ?? null,
              intent,
            }),
            jsonPorts,
          ),
        adapterResult: (intent) => dispatchJobAgentJson(JSON.stringify({ protocol: 1, action: 'get', intent }), jsonPorts),
      },
    };
  }
}
