import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessService } from '../harness.js';
import type {
  BackgroundApi,
  BackgroundClaim,
  BackgroundSchedule,
  BackgroundSchedulePreview,
  BackgroundScheduleView,
  BackgroundSnapshot,
  BackgroundDispatch,
} from '../model/background.js';
import type { LocalOwnerPort, OwnerBinary } from '../windows-receipts.js';
import { ownerBinaryMatches } from '../windows-receipts.js';
import { trace } from '../trace.js';
import { redactDiagnostics } from '../redact.js';
import { writeAtomic } from '../store.js';
import { BackgroundAuthority, backgroundDigest, type BackgroundRegisteredProgram } from './authority.js';
import type { SqliteBackgroundJournal } from './store.js';

import type { BackgroundGraphPort } from './graph-port.js';

type Permission = { preview: BackgroundSchedulePreview; choice: 'deny' | 'allowExact' };
const same = (a: unknown, b: unknown) => backgroundDigest(a) === backgroundDigest(b);

/** One owner per profile. Timers belong to the desktop host; only the graph launches commands. */
export class CoreBackgroundRuntime implements BackgroundApi {
  private readonly authority: BackgroundAuthority;
  private readonly dir: string;
  private accepting = false;
  private closed = false;
  private recovering = false;
  private closingRequested = false;
  private readonly stopping = new Set<string>();
  private closing: Promise<void> | undefined;
  private recovery: Promise<void> | undefined;
  private readonly active = new Map<string, Promise<void>>();
  private readonly observeAgain = new Set<string>();
  private readonly dispatches = new Map<string, Promise<BackgroundDispatch | null>>();

  constructor(
    private readonly deps: {
      dataDir: string;
      env: NodeJS.ProcessEnv;
      harness: HarnessService;
      graph: BackgroundGraphPort;
      journal: SqliteBackgroundJournal;
      owner: LocalOwnerPort;
      binary: OwnerBinary;
      onChange?: () => void;
      clock?: () => number;
      registeredProgram?: BackgroundRegisteredProgram;
    },
  ) {
    this.authority = new BackgroundAuthority(deps.harness, deps.env, deps.registeredProgram);
    this.dir = path.join(deps.dataDir, 'background-grants');
    fs.mkdirSync(this.dir, { recursive: true });
    const stat = fs.lstatSync(this.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(this.dir) !== path.resolve(this.dir))
      throw new Error('Background grant directory must be physical');
  }

  private now(): number {
    return this.deps.clock?.() ?? Date.now();
  }
  private changed(): void {
    try {
      this.deps.onChange?.();
    } catch (error) {
      trace('background rearm notification', redactDiagnostics((error as Error).message, this.deps.env));
    }
  }
  private id(id: string): void {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('Invalid schedule ID');
  }
  private permissionFile(id: string, revision: number): string {
    this.id(id);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid schedule revision');
    return path.join(this.dir, `${id}.${revision}.json`);
  }
  private readPrivate(file: string): string {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Background metadata must be a regular private file');
    return fs.readFileSync(file, 'utf8');
  }
  private permission(id: string, revision: number): Permission | null {
    const file = this.permissionFile(id, revision);
    if (!fs.existsSync(file)) return null;
    const value = JSON.parse(this.readPrivate(file)) as Permission;
    if (
      !value ||
      Object.keys(value).sort().join(',') !== 'choice,preview' ||
      !['deny', 'allowExact'].includes(value.choice) ||
      !value.preview
    )
      throw new Error('Background grant is corrupt');
    const preview = value.preview;
    if (
      Object.keys(preview).sort().join(',') !== 'grantDigest,programs,snapshot' ||
      !Array.isArray(preview.programs) ||
      !preview.snapshot ||
      Object.keys(preview.snapshot).sort().join(',') !== 'baseSha,digest,project,request,workflow' ||
      typeof preview.grantDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.grantDigest)
    )
      throw new Error('Background grant is corrupt');
    for (const program of preview.programs) {
      if (
        !program ||
        Object.keys(program).sort().join(',') !== 'interpreter,script,stageId' ||
        typeof program.stageId !== 'string' ||
        !program.stageId
      )
        throw new Error('Background program grant is corrupt');
      for (const identity of [program.interpreter, program.script])
        if (
          !identity ||
          Object.keys(identity).sort().join(',') !== 'path,sha256' ||
          typeof identity.path !== 'string' ||
          !identity.path ||
          typeof identity.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(identity.sha256)
        )
          throw new Error('Background program identity is corrupt');
    }
    const { digest, ...body } = preview.snapshot;
    if (backgroundDigest(body) !== digest || backgroundDigest({ snapshot: digest, programs: preview.programs }) !== preview.grantDigest)
      throw new Error('Background grant digest is corrupt');
    return value;
  }
  private revoked(id: string, revision: number): boolean {
    const file = path.join(this.dir, `${id}.revoked.json`);
    const current = this.state(id).schedule.revision;
    for (let committed = revision; committed <= current; committed++) {
      this.deps.journal.bindings.snapshot(id, committed);
      const permission = this.permission(id, committed);
      if (!permission || permission.choice === 'deny') return true;
    }
    if (!fs.existsSync(file)) return false;
    const value: unknown = JSON.parse(this.readPrivate(file));
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).join(',') !== 'through' ||
      !Number.isSafeInteger((value as { through: number }).through) ||
      (value as { through: number }).through < 1
    )
      throw new Error('Background revocation is corrupt');
    return revision <= (value as { through: number }).through;
  }
  private state(id: string, revision?: number) {
    this.id(id);
    const state = this.deps.journal.bindings.states().find((item) => item.schedule.id === id);
    if (!state || (revision !== undefined && state.schedule.revision !== revision)) throw new Error('Schedule revision changed');
    return state;
  }
  private projectState(project: string, id: string, revision?: number) {
    const state = this.state(id, revision);
    const snapshot = this.deps.journal.bindings.snapshot(id, state.schedule.revision);
    if (snapshot.project !== this.authority.canonicalProject(project)) throw new Error('Schedule does not belong to selected project');
    return { state, snapshot };
  }
  private problem(id: string): { revision: number; sourceSeq: number; message: string | null; digest: string | null } | null {
    this.id(id);
    const file = path.join(this.dir, id + '.problem.json');
    if (!fs.existsSync(file)) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      revision: number;
      sourceSeq: number;
      message: string | null;
      digest: string | null;
    };
    if (
      !value ||
      Object.keys(value).sort().join(',') !== 'digest,message,revision,sourceSeq' ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 1 ||
      !Number.isSafeInteger(value.sourceSeq) ||
      value.sourceSeq < 1 ||
      (value.message !== null && (typeof value.message !== 'string' || value.message.length > 4000)) ||
      (value.digest !== null && (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)))
    )
      throw new Error('Background diagnostic is corrupt');
    return value;
  }
  private clearProblem(id: string, snapshot: BackgroundSnapshot): void {
    const old = this.problem(id);
    if (!old) return;
    const history = this.deps.journal.participation
      .list(snapshot.project, this.now())
      .filter((item) => item.source.kind === 'schedule' && item.source.id === id);
    const sourceSeq = Math.max(old.sourceSeq, ...history.map((item) => item.ref.sourceSeq)) + 1;
    if (!Number.isSafeInteger(sourceSeq)) throw new Error('Participation sequence exhausted');
    this.deps.journal.participation.observe({ project: snapshot.project, kind: 'schedule', id }, sourceSeq, null, this.now());
    writeAtomic(path.join(this.dir, id + '.problem.json'), JSON.stringify({ ...old, sourceSeq, message: null, digest: null }), {
      flush: true,
    });
  }
  private view(project: string, id: string): BackgroundScheduleView {
    const { state, snapshot } = this.projectState(project, id);
    const permission = this.permission(id, state.schedule.revision);
    if (permission && !same(permission.preview.snapshot, snapshot)) throw new Error('Background grant does not match the saved snapshot');
    return {
      state: { ...state, reason: this.problem(id)?.message ?? state.reason },
      snapshot,
      permission: permission
        ? {
            choice: this.revoked(id, state.schedule.revision) ? 'deny' : permission.choice,
            grantDigest: permission.preview.grantDigest,
            programs: permission.preview.programs,
          }
        : null,
      participation: this.deps.journal.participation.list(snapshot.project, this.now()).filter((item) => item.blocker.scheduleId === id),
    };
  }
  private readyOwner(): void {
    if (process.platform !== 'win32' || !ownerBinaryMatches(this.deps.binary)) throw new Error('OWNER_UNAVAILABLE');
    const prepared = this.deps.owner.prepare();
    if (!same(prepared.binary, this.deps.binary)) throw new Error('OWNER_UNAVAILABLE');
  }
  private admission(id: string, revision: number, snapshot: BackgroundSnapshot): void {
    this.readyOwner();
    const permission = this.permission(id, revision);
    if (!permission || permission.choice !== 'allowExact' || this.revoked(id, revision))
      throw new Error('Background host execution is denied for this exact revision');
    if (!same(permission.preview.snapshot, snapshot)) throw new Error('Background grant snapshot changed');
    const fresh = this.authority.inspect(snapshot.project, snapshot.request, snapshot.workflow);
    if (!same(fresh, permission.preview)) throw new Error('Background program, interpreter or project revision changed');
  }
  /** Synchronous final gate used by the existing owned runner before target admission. */
  assertClaim(claim: BackgroundClaim, snapshot: BackgroundSnapshot): void {
    if ((!this.accepting && !this.recovering) || this.closed || this.closingRequested || this.stopping.has(claim.runId))
      throw new Error('Background admission is closed');
    const current = this.deps.journal.bindings.activeClaims().find((item) => item.runId === claim.runId);
    if (!current || !same(current, claim) || !same(this.deps.journal.bindings.snapshot(claim.scheduleId, claim.revision), snapshot))
      throw new Error('Background claim generation or snapshot changed');
    this.admission(claim.scheduleId, claim.revision, snapshot);
  }
  previewBackgroundSchedule(project: string, request: string) {
    return this.authority.preview(project, request);
  }
  async saveBackgroundSchedule(
    project: string,
    schedule: BackgroundSchedule,
    expectedRevision: number | null,
    preview: BackgroundSchedulePreview,
    hostChoice: 'deny' | 'allowExact',
  ): Promise<BackgroundScheduleView> {
    if (this.closed || this.closingRequested || !['deny', 'allowExact'].includes(hostChoice)) throw new Error('Invalid background save');
    if (
      !schedule ||
      Object.keys(schedule).sort().join(',') !== 'enabled,firstDue,id,periodMs,revision,timeZone' ||
      typeof schedule.enabled !== 'boolean' ||
      !Number.isSafeInteger(schedule.firstDue) ||
      schedule.firstDue < 0 ||
      !Number.isSafeInteger(schedule.periodMs) ||
      schedule.periodMs < 60000 ||
      schedule.periodMs % 60000 !== 0 ||
      !Number.isSafeInteger(schedule.revision) ||
      schedule.revision < 1 ||
      (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) ||
      typeof schedule.timeZone !== 'string'
    )
      throw new Error('Invalid background schedule');
    new Intl.DateTimeFormat('en', { timeZone: schedule.timeZone });
    this.id(schedule.id);
    const existing = this.deps.journal.bindings.states().find((item) => item.schedule.id === schedule.id);
    if (expectedRevision === null ? Boolean(existing) : !existing || existing.schedule.revision !== expectedRevision)
      throw new Error('Schedule revision changed');
    if (schedule.revision !== (expectedRevision ?? 0) + 1) throw new Error('Schedule revision must increase by one');
    if (existing) this.projectState(project, schedule.id, expectedRevision!);
    const fresh = await this.authority.preview(project, preview.snapshot.request);
    const after = this.deps.journal.bindings.states().find((item) => item.schedule.id === schedule.id);
    if (expectedRevision === null ? Boolean(after) : !after || after.schedule.revision !== expectedRevision)
      throw new Error('Schedule revision changed');
    if (!same(fresh, preview)) throw new Error('Background preview is stale');
    const bytes = JSON.stringify({ preview: fresh, choice: hostChoice }) + '\n',
      file = this.permissionFile(schedule.id, schedule.revision);
    // This revision is not committed (the synchronous CAS above still holds).
    // An orphan from a failed bind has no authority and may be replaced on explicit retry.
    writeAtomic(file, bytes, { flush: true });
    this.deps.journal.bindings.bind(schedule, expectedRevision, fresh.snapshot);
    this.changed();
    return this.view(project, schedule.id);
  }
  async listBackgroundSchedules(project: string): Promise<BackgroundScheduleView[]> {
    const physical = this.authority.canonicalProject(project);
    return this.deps.journal.bindings
      .states()
      .filter((state) => this.deps.journal.bindings.snapshot(state.schedule.id, state.schedule.revision).project === physical)
      .map((state) => this.view(physical, state.schedule.id));
  }
  async runBackgroundSchedule(project: string, id: string, revision: number): Promise<BackgroundDispatch> {
    this.projectState(project, id, revision);
    const result = await this.dispatch(id, revision, 'manual', this.now());
    if (!result) throw new Error('Schedule is disabled, paused or not due');
    return result;
  }
  dispatch(id: string, revision: number, trigger: 'manual' | 'timer', now: number): Promise<BackgroundDispatch | null> {
    const prior = this.dispatches.get(id) ?? Promise.resolve(null);
    const task = prior
      .catch(() => null)
      .then(async () => {
        if (!this.accepting || this.closed) throw new Error('Background admission is closed');
        const state = this.state(id, revision),
          snapshot = this.deps.journal.bindings.snapshot(id, revision);
        if (!state.schedule.enabled || state.paused) return null;
        if (state.activeRunId && trigger === 'manual') return { runId: state.activeRunId, joined: true };
        if (this.problem(id)?.message) throw new Error('Schedule requires explicit resume');
        this.admission(id, revision, snapshot);
        const claim = this.deps.journal.bindings.claimCurrent(id, revision, now, trigger);
        if (!claim) {
          this.changed();
          return state.activeRunId ? { runId: state.activeRunId, joined: true } : null;
        }
        try {
          await this.deps.graph.beginClaim(claim, snapshot);
        } catch (error) {
          this.blocker(claim, snapshot, (error as Error).message);
          this.watch(claim, snapshot);
          throw error;
        }
        this.watch(claim, snapshot);
        this.changed();
        return { runId: claim.runId, joined: false };
      })
      .catch((error) => {
        if (this.accepting && !this.closed) {
          const secondaryErrors: unknown[] = [];
          try {
            this.preflightFailure(id, revision, error);
          } catch (storageError) {
            secondaryErrors.push(storageError);
          }
          if (secondaryErrors.length)
            throw new AggregateError([error, ...secondaryErrors], 'Background dispatch failed and recording its blocker failed', {
              cause: error,
            });
        }
        throw error;
      });
    this.dispatches.set(id, task);
    void task
      .finally(() => {
        if (this.dispatches.get(id) === task) this.dispatches.delete(id);
      })
      .catch(() => {});
    return task;
  }
  private blocker(
    claim: Pick<BackgroundClaim, 'scheduleId' | 'revision'>,
    snapshot: BackgroundSnapshot,
    error: string,
    reason: 'access' | 'unknown' | 'conflict' = 'unknown',
  ): void {
    const message = redactDiagnostics(error, this.deps.env).slice(0, 4000),
      digest = createHash('sha256')
        .update(snapshot.digest + reason + message)
        .digest('hex');
    const old = this.problem(claim.scheduleId);
    const requests = this.deps.journal.participation
      .list(snapshot.project, this.now())
      .filter((item) => item.source.kind === 'schedule' && item.source.id === claim.scheduleId);
    const sourceSeq =
      old?.digest === digest ? old.sourceSeq : Math.max(old?.sourceSeq ?? 0, ...requests.map((item) => item.ref.sourceSeq)) + 1;
    if (!Number.isSafeInteger(sourceSeq)) throw new Error('Participation sequence exhausted');
    this.deps.journal.participation.observe(
      { project: snapshot.project, kind: 'schedule', id: claim.scheduleId },
      sourceSeq,
      { link: null, scheduleId: claim.scheduleId, reason, bindingDigest: digest, policyHash: null, expiresAt: null },
      this.now(),
    );
    writeAtomic(
      path.join(this.dir, claim.scheduleId + '.problem.json'),
      JSON.stringify({ revision: claim.revision, sourceSeq, message, digest }),
      { flush: true },
    );
    this.changed();
  }
  private preflightFailure(id: string, revision: number, error: unknown): void {
    const state = this.state(id);
    if (state.schedule.revision !== revision) return;
    if (state.activeRunId) {
      if (!this.problem(id)?.message)
        this.blocker(
          { scheduleId: id, revision },
          this.deps.journal.bindings.snapshot(id, revision),
          (error as Error).message,
          /changed|stale/i.test((error as Error).message) ? 'conflict' : 'access',
        );
      return;
    }
    if (this.problem(id)?.message) {
      if (!state.paused) this.deps.journal.pauseSchedule(id, revision);
      return;
    }
    const snapshot = this.deps.journal.bindings.snapshot(id, revision);
    this.blocker(
      { scheduleId: id, revision },
      snapshot,
      (error as Error).message,
      /changed|stale/i.test((error as Error).message) ? 'conflict' : 'access',
    );
    if (!state.activeRunId) this.deps.journal.pauseSchedule(id, revision);
    this.changed();
  }
  /** Trusted owner continuation: observe the exact durable claim, never create a new run. */
  observeInstructionAnswer(claim: BackgroundClaim): void {
    if (this.closed || this.closingRequested) return;
    const active = this.deps.journal.bindings.activeClaims().find((entry) => entry.runId === claim.runId);
    if (!active || !same(active, claim)) return;
    if (this.active.has(claim.runId)) this.observeAgain.add(claim.runId);
    else this.watch(active, this.deps.journal.bindings.snapshot(active.scheduleId, active.revision));
    this.changed();
  }
  private watch(claim: BackgroundClaim, snapshot: BackgroundSnapshot): void {
    if (this.active.has(claim.runId)) return;
    const task = (async () => {
      for (;;) {
        const check = await this.deps.graph.inspectClaim(claim);
        if (!check.run) {
          this.blocker(claim, snapshot, 'Claim has no proven graph record');
          return;
        }
        if (check.run.quarantineReason || check.run.storageFault) {
          this.blocker(claim, snapshot, check.run.quarantineReason ?? check.run.storageFault!);
          return;
        }
        if (check.run.status === 'running') {
          await delay(25);
          continue;
        }
        if (check.run.status === 'waiting') return;
        if (!check.safeToFinish) {
          this.blocker(claim, snapshot, 'Unknown local command outcome');
          return;
        }
        this.deps.journal.finish(claim.runId, check.run.status === 'passed' ? 'passed' : 'paused');
        this.stopping.delete(claim.runId);
        this.changed();
        if (check.run.status === 'passed' && this.accepting) {
          const state = this.state(claim.scheduleId);
          if (state.pending && state.schedule.enabled && !state.paused)
            await this.dispatch(claim.scheduleId, state.schedule.revision, 'timer', this.now()).catch((error) => {
              trace('background pending admission', redactDiagnostics((error as Error).message, this.deps.env));
            });
        }
        return;
      }
    })()
      .catch((error) => {
        const secondaryErrors: unknown[] = [];
        try {
          this.blocker(claim, snapshot, (error as Error).message);
        } catch (storageError) {
          secondaryErrors.push(storageError);
        }
        if (secondaryErrors.length)
          throw new AggregateError([error, ...secondaryErrors], 'Background observation failed and recording its blocker failed', {
            cause: error,
          });
      })
      .finally(() => {
        if (this.active.get(claim.runId) === task) {
          this.active.delete(claim.runId);
          if (this.observeAgain.delete(claim.runId)) this.observeInstructionAnswer(claim);
        }
      });
    this.active.set(claim.runId, task);
    void task.catch(() => {});
  }
  async tick(now = this.now()): Promise<void> {
    if (!this.accepting || this.closed) return;
    for (const claim of this.deps.journal.bindings.activeClaims())
      if (!this.problem(claim.scheduleId)?.message) this.observeInstructionAnswer(claim);
    await Promise.all(
      this.deps.journal.bindings
        .states()
        .filter(
          (state) =>
            state.schedule.enabled && !state.paused && !this.problem(state.schedule.id)?.message && (state.pending || state.nextDue <= now),
        )
        .map(async (state) => {
          try {
            await this.dispatch(state.schedule.id, state.schedule.revision, 'timer', now);
          } catch (error) {
            // Durable individual blockers do not stop independent jobs; storage failure stops the host timer.
            const current = this.state(state.schedule.id);
            if (current.schedule.revision !== state.schedule.revision) return;
            if (!current.paused && !this.problem(state.schedule.id)?.message) throw error;
          }
        }),
    );
  }
  nextDue(): number | null {
    if (!this.accepting || this.closed) return null;
    const dates = this.deps.journal.bindings
      .states()
      .filter((s) => s.schedule.enabled && !s.paused && !(s.activeRunId && s.pending) && !this.problem(s.schedule.id)?.message)
      .map((s) => (s.pending ? this.now() : s.nextDue));
    return dates.length ? Math.min(...dates) : null;
  }
  recover(): Promise<void> {
    if (this.closed || this.closingRequested) return Promise.reject(new Error('Background runtime closed'));
    if (this.recovery) return this.recovery;
    const task = (async () => {
      this.recovering = true;
      try {
        for (const claim of this.deps.journal.bindings.activeClaims()) {
          const snapshot = this.deps.journal.bindings.snapshot(claim.scheduleId, claim.revision);
          try {
            const result = await this.deps.graph.recoverClaim(claim, snapshot);
            if (result === 'quarantined') {
              this.blocker(claim, snapshot, 'Uncertain recovered command');
              continue;
            }
            const adopted = this.deps.journal.bindings.activeClaims().find((item) => item.runId === claim.runId);
            if (adopted) this.watch(adopted, snapshot);
          } catch (error) {
            const secondaryErrors: unknown[] = [];
            try {
              this.blocker(claim, snapshot, (error as Error).message);
            } catch (storageError) {
              secondaryErrors.push(storageError);
            }
            if (secondaryErrors.length)
              throw new AggregateError([error, ...secondaryErrors], 'Background recovery failed and recording its blocker failed', {
                cause: error,
              });
          }
        }
        this.accepting = !this.closingRequested;
        this.changed();
      } finally {
        this.recovering = false;
      }
    })();
    this.recovery = task;
    void task.catch(() => {
      if (this.recovery === task) this.recovery = undefined;
    });
    return task;
  }
  async resumeBackgroundSchedule(project: string, id: string, revision: number): Promise<BackgroundScheduleView> {
    const { state, snapshot } = this.projectState(project, id, revision);
    if (state.activeRunId) throw new Error('Active or unknown outcome cannot be resumed');
    if (this.closed || this.closingRequested) throw new Error('Background runtime closed');
    this.admission(id, revision, snapshot);
    if (!state.paused && this.problem(id)?.message) this.deps.journal.pauseSchedule(id, revision);
    this.clearProblem(id, snapshot);
    this.deps.journal.resumeSchedule(id, revision);
    this.changed();
    return this.view(project, id);
  }
  async revokeBackgroundSchedule(project: string, id: string, revision: number): Promise<BackgroundScheduleView> {
    this.projectState(project, id, revision);
    writeAtomic(path.join(this.dir, `${id}.revoked.json`), JSON.stringify({ through: revision }), { flush: true });
    this.changed();
    return this.view(project, id);
  }
  async stopBackgroundScheduleRun(project: string, id: string, runId: string): Promise<BackgroundScheduleView> {
    const { state } = this.projectState(project, id);
    if (state.activeRunId !== runId) throw new Error('Schedule active run changed');
    const claim = this.deps.journal.bindings.activeClaims().find((item) => item.runId === runId);
    if (!claim) throw new Error('Active claim missing');
    this.stopping.add(runId);
    await this.deps.graph.stopClaim(claim);
    await this.active.get(runId);
    if (this.deps.journal.bindings.activeClaims().some((item) => item.runId === runId))
      this.watch(claim, this.deps.journal.bindings.snapshot(id, claim.revision));
    await this.active.get(runId);
    this.changed();
    return this.view(project, id);
  }
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closing) return this.closing;
    this.closingRequested = true;
    this.accepting = false;
    this.changed();
    const task = (async () => {
      const errors: unknown[] = [];
      if (this.recovery) {
        const recovered = await Promise.allSettled([this.recovery]);
        for (const result of recovered) if (result.status === 'rejected') errors.push(result.reason);
      }
      await Promise.allSettled([...this.dispatches.values()]);
      const results = await Promise.allSettled(this.deps.journal.bindings.activeClaims().map((claim) => this.deps.graph.stopClaim(claim)));
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
      // A rejected stop cannot depend on a watcher observing an outcome that may never arrive.
      if (errors.length) throw new AggregateError(errors, 'Background close remains unverified', { cause: errors[0] });
      for (const claim of this.deps.journal.bindings.activeClaims())
        this.watch(claim, this.deps.journal.bindings.snapshot(claim.scheduleId, claim.revision));
      for (const result of await Promise.allSettled([...this.active.values()]))
        if (result.status === 'rejected') errors.push(result.reason);
      for (const claim of this.deps.journal.bindings.activeClaims()) {
        try {
          if (!(await this.deps.graph.inspectClaim(claim)).safeToFinish) errors.push(new Error('Background owner stop remains unverified'));
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Background close remains unverified', { cause: errors[0] });
      this.deps.journal.close();
      this.closed = true;
    })();
    this.closing = task;
    void task.catch(() => {
      if (this.closing === task) this.closing = undefined;
    });
    return task;
  }
}
