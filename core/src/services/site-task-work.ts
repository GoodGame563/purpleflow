import type { RunFile } from '../types.js';
import type { AgentResult } from '../agents/common.js';
import type { RunResult } from '../proc.js';
import { hashJobValue } from './job-search-documents.js';

type WorkKind = 'summary' | 'map' | 'learn' | 'baseline' | 'manager' | 'control';
type Pending = { kind: WorkKind; promise: Promise<unknown> | null };
type Assignment = { identity: string; generation: number; uncertain: boolean; pending: Set<Pending> };
const unavailable = (): never => {
  throw new Error('SITE_TASK_COMPLETION_UNAVAILABLE');
};

/** Accounts for existing calls only. No queue, launch, timer or persisted completion assertion. */
export class SiteTaskWork {
  private readonly assignments = new Map<string, Assignment>();
  begin(run: RunFile): void {
    const identity = run.sourcePackage;
    if (identity?.version !== 2 || identity.kind !== 'site-automation' || identity.purpose !== 'create') return;
    const old = this.assignments.get(run.id);
    if (old) {
      if (old.identity !== hashJobValue(identity)) old.uncertain = true;
      return;
    }
    this.assignments.set(run.id, { identity: hashJobValue(identity), generation: 0, uncertain: false, pending: new Set() });
  }
  invalidate(id: string): void {
    const state = this.assignments.get(id);
    if (state) state.uncertain = true;
  }
  track<T>(id: string, kind: WorkKind, invoke: () => Promise<T>): Promise<T> {
    const state = this.assignments.get(id);
    if (!state) return invoke();
    const pending: Pending = { kind, promise: null };
    state.generation++;
    state.pending.add(pending);
    try {
      const promise = invoke();
      pending.promise = Promise.resolve(promise);
      void pending.promise.then(
        () => state.pending.delete(pending),
        () => state.pending.delete(pending),
      );
      return promise;
    } catch (error) {
      state.pending.delete(pending);
      throw error;
    }
  }
  async settle(run: RunFile): Promise<{ assertCurrent(): void } | null> {
    const state = this.assignments.get(run.id);
    if (!state || state.uncertain || state.identity !== hashJobValue(run.sourcePackage)) return null;
    const generation = state.generation;
    const pending = [...state.pending];
    // A control can itself await halt/drive. The driver must leave its claim held instead of awaiting it.
    if (pending.some((entry) => entry.kind === 'control' || !entry.promise)) return null;
    await Promise.allSettled(pending.map((entry) => entry.promise!));
    const current = () =>
      this.assignments.get(run.id) === state &&
      !state.uncertain &&
      state.generation === generation &&
      state.pending.size === 0 &&
      state.identity === hashJobValue(run.sourcePackage);
    if (!current()) return null;
    return { assertCurrent: () => (current() ? undefined : unavailable()) };
  }
  private owner(group: string | undefined): string | undefined {
    if (!group) return undefined;
    if (this.assignments.has(group)) return group;
    const colon = group.lastIndexOf(':');
    if (colon < 0 || !['learn', 'summary', 'map', 'manager'].includes(group.slice(colon + 1))) return undefined;
    const id = group.slice(0, colon);
    return this.assignments.has(id) ? id : undefined;
  }
  private observe<T>(id: string | undefined, promise: Promise<T>, uncertain: (value: T) => boolean): Promise<T> {
    if (!id || !this.assignments.has(id)) return promise;
    return Promise.resolve(promise).then(
      (value) => {
        try {
          if (uncertain(value)) this.invalidate(id);
        } catch (error) {
          this.invalidate(id);
          throw error;
        }
        return value;
      },
      (error) => {
        this.invalidate(id);
        throw error;
      },
    );
  }
  observeAgent(group: string | undefined, promise: Promise<AgentResult>): Promise<AgentResult> {
    return this.observe(this.owner(group), promise, (result) => !result.ok || Boolean(result.stopped || result.timedOut));
  }
  observeProcess(id: string, promise: Promise<RunResult>): Promise<RunResult> {
    return this.observe(id, promise, (result) =>
      Boolean(
        result.timedOut ||
        result.killed ||
        result.signal !== null ||
        result.spawnError ||
        result.limitExceeded ||
        result.encodingError ||
        result.callbackError ||
        result.localStop === 'unverified',
      ),
    );
  }
}
