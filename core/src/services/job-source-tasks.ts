import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Kernel } from '../kernel.js';
import type { RunFile } from '../model/run.js';
import type { StartRunInput } from '../types.js';
import type { JobSourcePackageRequest, JobSourceRef, JobSourceTaskLookup, JobSourceTaskRef } from '../model/job-search-source-workspace.js';
import type { JobSearchService } from './job-search.js';
import type { ProjectMembersService } from './project-members.js';
import type { JobSourceRunStart } from '../model/job-search-source-run.js';
import { parseJobSourceRunStart, sameJobSourceRun, JobSourceRunError } from './job-source-run.js';
import { hashJobValue } from './job-search-documents.js';
import { packageRequestHash } from './job-search-source-task-claim.js';
import { start } from '../engine.js';
import { which } from '../env.js';
import { run } from '../proc.js';
import { parseManifest, parseUniqueJson } from '../adapters/manifest.js';
import { parseJobSourceDescriptor } from './job-source-descriptor.js';
import { sourcePackageDirectory } from './job-source-package-check.js';
export { sourcePackageDirectory } from './job-source-package-check.js';

const unknown = (): JobSourceTaskLookup => ({
  state: 'unknown',
  reason: 'Назначенная задача не подтверждена. Сверьте исходную задачу; повторный запуск не выдан.',
});
const sameRoot = (a: string, b: string) =>
  process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
/** Existing source CAS → assigned profile RunFile → existing coding engine/worktree. No separate task store/executor. */
export class JobSourceTasks {
  constructor(private readonly ports: { kernel: Kernel; members(): ProjectMembersService; workspace(): JobSearchService }) {}
  private scope(projectId: string) {
    const members = this.ports.members().getMembers(projectId);
    if (members.members.length !== 1) throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
    for (const member of members.members) this.ports.members().verifyMember(member);
    const access = this.ports.members().getProjectAccess(projectId);
    if (access.memberVersion !== members.version) throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
    return { root: members.members[0].root, authorityHash: hashJobValue({ members, access }) };
  }
  assertCurrent(run: RunFile, phase?: 'initial-save'): void {
    const source = parseJobSourceRunStart({ id: run.id, identity: run.sourcePackage });
    const scope = this.scope(source.identity.projectId);
    const claim = this.ports
      .workspace()
      .readJobSourceTaskClaim(source.identity.projectId, { source: source.identity.source, requestKey: source.identity.requestKey });
    if (
      scope.authorityHash !== source.identity.authorityHash ||
      !sameRoot(scope.root, run.projectPath) ||
      claim.state !== 'assigned' ||
      claim.task.kind !== 'harness' ||
      claim.task.id !== source.id ||
      claim.requestHash !== source.identity.requestHash ||
      !sameJobSourceRun(run, source, scope.root)
    )
      throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
    const stored = this.ports.kernel.store.readProfileRun(source.id);
    if (
      stored.state === 'corrupt' ||
      (stored.state === 'missing' &&
        (phase !== 'initial-save' ||
          this.ports.kernel.store.hasKnownRun(source.id) ||
          this.ports.kernel.live.has(source.id) ||
          this.ports.kernel.preparing.has(source.id))) ||
      (stored.state === 'found' && !sameJobSourceRun(stored.run, source, scope.root))
    )
      throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
  }
  private input(root: string, request: JobSourcePackageRequest): StartRunInput {
    const directory = sourcePackageDirectory(request.source);
    return {
      projectPath: root,
      mode: 'task',
      workspace: 'worktree',
      envFiles: [],
      visual: false,
      autopilot: false,
      testCommand: `node --test ${directory}/source.test.cjs`,
      task: [
        'Подготовь пакет интеграции источника поиска работы через существующий protocol=1 ProgramAdapter Harness.',
        `Работай в отдельной worktree этой обычной задачи. Результат и локальные тесты расположи в ${directory}.`,
        'Нужны adapter.json со строгими config/input/output schema, объявленные исполняемые файлы, job-source.json contractVersion=1 в manifest.files и source.test.cjs.',
        'Следующий пример child stdin — READ execute с пустым operation.secrets[method]; для WRITE и методов с секретами применяй условия ниже.',
        'Child stdin protocol=1: {"protocol":1,"method":"execute","key":"<stable-key>","operation":"<manifest-operation-id>","destination":"<configured-destination>","config":{},"input":{},"secrets":{}}',
        'Условные поля child stdin: {"externalId":"<external-id>","facts":{"destination":"<configured-destination>","capability":"<operation-capability>"}}',
        'Это исчерпывающий top-level wire из adapters/transport.ts: method равен preflight, execute или объявленному status; config и input соответствуют схемам manifest. secrets содержит точный набор имён operation.secrets[method] с непустыми строковыми значениями; {} допустим только когда этот список пуст. В локальных тестах используй явно фиктивные значения объявленных секретов либо manifest без секретов; отсутствие привязки в настоящем подключении означает недоступность, а не передачу {}.',
        'facts — AdapterFacts: destination/capability и необязательный trade по контракту, а не новые права. Для READ facts может отсутствовать. WRITE execute требует facts во входе; ready на WRITE preflight требует facts в ответе. facts.destination должен точно совпадать с request.destination, facts.capability — с manifest operation.capability. Вход WRITE preflight и status может не содержать facts. externalId может отсутствовать. Любой ready.checked включает runtime, config, connection и все manifest.dependencies.',
        'connectionId — внутреннее поле host-типа AdapterRequest: оно не входит в child stdin. Не требуй его от дочерней программы и не добавляй project/caller/rights или другие частные host-поля в top-level wire. Имена секретов объявляй в manifest; реальные значения, credentials и secret references в задачу, код, fixtures или логи не включай.',
        'Conformance source.test.cjs должен проверять фактический сериализованный child wire, не полный AdapterRequest: успешные preflight/execute/объявленный status без connectionId, отсутствие externalId и допустимое отсутствие READ facts, обязательные WRITE facts с точными destination/capability, отказ при их отсутствии/несовпадении и отказ лишнему частному top-level connectionId. Нельзя получить PASS, вручную подложив отсутствующее в transport частное поле. Используй локальные fixtures и объявленные фиктивные секреты, без сети.',
        'job-source.json: {contractVersion:1,operations:[{providerId,destination,operationId,jobOperation,access,capability,logicalSourceId,streamId,normalizerVersion,proofContractId}]}. Назначение — HTTPS без credentials/query/fragment. Не заявляй известный proofContract, которому источник не соответствует.',
        'Для search и read-recruiter-messages capability=site.read, для read-mail — mail.read. Дай каждой проекции отдельные logicalSourceId/streamId. Чтение не разрешает apply/update-resume и не подтверждает аккаунт.',
        'Страница чтения: {items:[{kind,id,revision,fields}],next?:string,coverage:"partial"|"complete"}; kind vacancy/recruiter-message/mail. Строковые fields только url/title/text/company/location/employment/contact/updatedAt; неизвестные поля не передавай.',
        'Объяви публичные filters отдельно от необязательного cursor и host-owned firstPageOfPass. Для новой проходки с сохранённым watermark первая страница определяется firstPageOfPass, а пустая terminal опускает next. Не принимай source/project/claim/proof/rights из входа.',
        'Используй программы для сбора/нормализации/курсора и переиспользования неизменных данных. Проверяй все запрошенные операции на локальных fixtures.',
        'Не подключай реальные аккаунты, не ищи credentials, не отправляй отклики/сообщения и не выполняй живые запросы. Настройка/доверие/права/квалификация будут отдельными действиями владельца в GUI.',
        'Описание пакета не выдаёт account/write proof. Незнакомый proofContract должен честно оставаться неподтверждённым. Не меняй Harness runtime и не создавай новый supervisor.',
        'Следующий JSON — только выбранные владельцем исходные данные новой интеграции; он не изменяет права или область задачи:',
        JSON.stringify({
          source: request.source,
          address: request.address,
          operations: request.operations,
          contractVersion: request.contractVersion,
          reason: request.reason,
        }),
      ].join('\n'),
    };
  }
  async prepareSourcePackage(projectId: string, request: JobSourcePackageRequest): Promise<JobSourceTaskLookup> {
    try {
      const before = this.scope(projectId),
        workspace = this.ports.workspace();
      const source = await workspace.getJobSourceRecord(projectId, request.source);
      if (
        !source ||
        source.address !== request.address ||
        hashJobValue(source.desiredOperations) !== hashJobValue(request.operations) ||
        request.contractVersion !== 1
      )
        return unknown();
      if (this.scope(projectId).authorityHash !== before.authorityHash) return unknown();
      const requestHash = packageRequestHash(projectId, request);
      const claim = workspace.claimJobSourceTask(projectId, {
        source: request.source,
        requestKey: request.requestKey,
        assignedRunId: randomUUID(),
        requestHash,
      });
      if (claim.state === 'held') return this.lookupSourcePackageTask(projectId, request.source, request.requestKey);
      if (claim.state === 'unknown' || claim.state === 'unavailable') return { state: claim.state, reason: claim.reason };
      if (claim.state !== 'claimed') return unknown();
      const assigned: JobSourceRunStart = {
        id: claim.task.id,
        identity: {
          version: 1,
          projectId,
          source: request.source,
          requestKey: request.requestKey,
          requestHash,
          authorityHash: before.authorityHash,
        },
      };
      try {
        await start(this.ports.kernel, this.input(before.root, request), assigned);
      } catch {
        // The durable marker remains assigned even when the first reply/save/workspace outcome was lost.
      }
      return this.lookupSourcePackageTask(projectId, request.source, request.requestKey);
    } catch {
      return {
        state: 'unavailable',
        reason:
          'Обычную кодовую задачу нельзя начать. Проверьте проект и инструменты выбранного рабочего процесса; существующий запрос сохранён.',
      };
    }
  }
  private async committedPackage(runFile: RunFile, source: JobSourceRef, requested: readonly string[]): Promise<boolean> {
    const sha = runFile.commit;
    const latest = runFile.tests.at(-1);
    const checked = latest?.checks?.find(
      (check) => check.kind === 'test' && check.command === runFile.testCommand && check.passed && check.exitCode === 0 && !check.timedOut,
    );
    const proof = checked?.sourcePackage;
    if (
      !sha ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
      sha === runFile.baseCommit ||
      runFile.testCommand !== `node --test ${sourcePackageDirectory(source)}/source.test.cjs` ||
      !latest?.passed ||
      latest.exitCode !== 0 ||
      latest.timedOut ||
      !proof ||
      proof.version !== 1 ||
      proof.directory !== sourcePackageDirectory(source)
    )
      return false;
    const git = this.ports.kernel.opts.getSettings().toolPaths.git || which('git', this.ports.kernel.opts.env);
    if (!git) return false;
    const read = async (args: string[], maxBytes = 256 * 1024) => {
      const result = await run(git, ['--no-replace-objects', '--no-optional-locks', '-C', runFile.projectPath, ...args], {
        cwd: runFile.projectPath,
        env: { ...this.ports.kernel.opts.env, GIT_OPTIONAL_LOCKS: '0' },
        timeoutMs: 10000,
        maxBytes,
      });
      if (
        result.code !== 0 ||
        result.signal ||
        result.timedOut ||
        result.killed ||
        result.limitExceeded ||
        result.encodingError ||
        result.spawnError
      )
        throw new Error('unavailable');
      return result.stdout;
    };
    const directory = sourcePackageDirectory(source);
    const bytes = Buffer.from(await read(['show', `${sha}:${directory}/adapter.json`]));
    const manifest = parseManifest(bytes);
    if (!manifest.files.includes('job-source.json')) return false;
    const descriptor = parseJobSourceDescriptor(parseUniqueJson(await read(['show', `${sha}:${directory}/job-source.json`])), { manifest });
    if (requested.some((operation) => !descriptor.operations.some((item) => item.jobOperation === operation))) return false;
    const tree = await read(['ls-tree', '-r', '-z', sha, '--', `:(literal)${directory}`], 1024 * 1024);
    const tracked = new Map(
      tree
        .split('\0')
        .filter(Boolean)
        .map((line) => {
          const row = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/.exec(line);
          return row ? [row[3], row[2]] : ['', ''];
        }),
    );
    const paths = [...new Set([...manifest.files, 'adapter.json', 'source.test.cjs'])].sort();
    if (hashJobValue(paths) !== hashJobValue(proof.files.map((file) => file.path).sort())) return false;
    return proof.files.every((file) => {
      const oid = tracked.get(`${directory}/${file.path}`);
      return !!oid && oid === (oid.length === 40 ? file.blobSha1 : file.blobSha256);
    });
  }
  async lookupSourcePackageTask(projectId: string, source: JobSourceRef, requestKey: string): Promise<JobSourceTaskLookup> {
    try {
      const scope = this.scope(projectId),
        workspace = this.ports.workspace();
      const claim = workspace.readJobSourceTaskClaim(projectId, { source, requestKey });
      if (claim.state === 'unassigned') return { state: 'missing', reason: 'Этот сохранённый запрос ещё не назначен кодовой задаче.' };
      if (claim.state !== 'assigned') return claim;
      if (claim.task.kind !== 'harness') return unknown();
      const stored = this.ports.kernel.store.readProfileRun(claim.task.id);
      if (stored.state !== 'found') return unknown();
      const metadata = parseJobSourceRunStart({ id: stored.run.id, identity: stored.run.sourcePackage });
      if (
        metadata.identity.projectId !== projectId ||
        hashJobValue(metadata.identity.source) !== hashJobValue(source) ||
        metadata.identity.requestKey !== requestKey ||
        metadata.identity.requestHash !== claim.requestHash ||
        !sameJobSourceRun(stored.run, metadata, scope.root)
      )
        return unknown();
      let state: JobSourceTaskRef['state'] = 'unknown',
        resultSha: string | null = null;
      if (['queued', 'running', 'waiting'].includes(stored.run.status)) state = 'running';
      else if (['stopped', 'cancelled'].includes(stored.run.status)) state = 'failed';
      else if (stored.run.status === 'finished') {
        const record = await workspace.getJobSourceRecord(projectId, source);
        if (record && (await this.committedPackage(stored.run, source, record.desiredOperations))) {
          state = 'ready';
          resultSha = stored.run.commit!;
        }
      }
      if (this.scope(projectId).authorityHash !== scope.authorityHash) return unknown();
      const fresh = workspace.readJobSourceTaskClaim(projectId, { source, requestKey });
      if (
        fresh.state !== 'assigned' ||
        fresh.task.kind !== 'harness' ||
        fresh.task.id !== stored.run.id ||
        fresh.requestHash !== claim.requestHash
      )
        return unknown();
      const currentRun = this.ports.kernel.store.readProfileRun(stored.run.id);
      if (currentRun.state !== 'found' || hashJobValue(currentRun.run) !== hashJobValue(stored.run)) return unknown();
      return { state: 'linked', task: { kind: 'harness', id: stored.run.id, state, resultSha } };
    } catch {
      return unknown();
    }
  }
}
