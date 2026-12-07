import { randomBytes } from 'node:crypto';
import type { ExtraMcp } from '../agents/common.js';
import type { JobChatReadSelection } from '../model/job-agent-chat.js';
import { dispatchJobAgentRead, type JobAgentReadPorts, type JobAgentReadResponse } from './job-agent-read.js';

export const JOB_AGENT_MCP = 'purpleflow-jobs';
export const JOB_AGENT_TOKEN_ENV = 'PURPLEFLOW_JOB_TURN_TOKEN';
const MAX_TURN_MS = 4 * 60 * 60_000;
const denied = (): never => {
  throw new Error('JOB_AGENT_TURN_UNAVAILABLE');
};
/** Admission is strictly synchronous. Observe a bad async provider without yielding authority to it. */
function assertSync(check: () => void): void {
  const result = check() as unknown;
  if (result !== undefined) {
    void Promise.resolve(result).catch(() => undefined);
    denied();
  }
}
export interface JobAgentTurnRequest {
  chatId: string;
  answerId: string;
  projectPath: string;
  selection: JobChatReadSelection;
  assertCurrent(): void;
}
export interface JobAgentTurnBinding {
  mcp: ExtraMcp;
  env: Readonly<Record<string, string>>;
  /** Opaque operation refs and public labels only. No credential, authority pins or owner payload. */
  instructions: string;
  assertCurrent(): void;
  close(): void;
}
export interface JobAgentTurnCapture {
  ports: JobAgentReadPorts;
  instructions: string;
}
type Grant = { request: JobAgentTurnRequest; capture: JobAgentTurnCapture; expires: number; generation: number };

/** One in-memory capability per real answer. It is not a task, journal, persisted chat setting or owner API. */
export class JobAgentTurns {
  private readonly grants = new Map<string, Grant>();
  private readonly generations = new Map<string, number>();
  private closed = false;
  constructor(
    private readonly ports: {
      endpoint(): string | null;
      capture(request: JobAgentTurnRequest): Promise<JobAgentTurnCapture>;
      now?: () => number;
    },
  ) {}
  private now(): number {
    return (this.ports.now ?? Date.now)();
  }
  private generation(chatId: string): number {
    return this.generations.get(chatId) ?? 0;
  }
  revokeChat(chatId: string): void {
    this.generations.set(chatId, this.generation(chatId) + 1);
    for (const [token, grant] of this.grants) if (grant.request.chatId === chatId) this.grants.delete(token);
  }
  close(): void {
    this.closed = true;
    this.grants.clear();
  }
  async begin(input: JobAgentTurnRequest): Promise<JobAgentTurnBinding> {
    // Own mutable reference choices before the first await. Their meaning is resolved exclusively by capture().
    const request = { ...input, selection: structuredClone(input.selection) };
    const url = this.ports.endpoint();
    if (this.closed || !url || !request.chatId || !request.answerId || !request.projectPath) return denied();
    this.revokeChat(request.chatId);
    const generation = this.generation(request.chatId);
    const expires = this.now() + MAX_TURN_MS;
    let retired = false;
    const assertCurrent = () => {
      if (this.closed || retired || this.now() >= expires || this.generation(request.chatId) !== generation) return denied();
      assertSync(request.assertCurrent);
    };
    assertCurrent();
    try {
      const capture = await this.ports.capture({ ...request, assertCurrent });
      assertCurrent();
      const token = randomBytes(32).toString('base64url');
      const grant: Grant = { request, capture, expires, generation };
      this.assertCapture(grant);
      this.grants.set(token, grant);
      return {
        mcp: { name: JOB_AGENT_MCP, url, tools: ['jobs_read'], bearerTokenEnv: JOB_AGENT_TOKEN_ENV },
        env: Object.freeze({ [JOB_AGENT_TOKEN_ENV]: token }),
        instructions: capture.instructions,
        assertCurrent: () => {
          this.assertCapture(grant);
          if (this.grants.get(token) !== grant) return denied();
        },
        close: () => {
          retired = true;
          if (this.grants.get(token) === grant) this.grants.delete(token);
        },
      };
    } catch (error) {
      retired = true;
      throw error;
    }
  }
  private assertGrant(grant: Grant): void {
    if (this.closed || this.generation(grant.request.chatId) !== grant.generation || this.now() >= grant.expires) return denied();
    assertSync(grant.request.assertCurrent);
  }
  private assertCapture(grant: Grant): void {
    this.assertGrant(grant);
    const lease = grant.capture.ports.captureAuthority();
    if (!lease || typeof (lease as unknown as { then?: unknown }).then === 'function') {
      void Promise.resolve(lease).catch(() => undefined);
      return denied();
    }
    assertSync(() => lease.assertCurrent());
  }
  /** Authenticate discovery without dispatching a tool or disclosing a source. */
  current(token: string): boolean {
    const grant = typeof token === 'string' && token.length === 43 ? this.grants.get(token) : undefined;
    if (!grant) return false;
    try {
      this.assertCapture(grant);
      return true;
    } catch {
      return false;
    }
  }
  async read(token: string, raw: string): Promise<JobAgentReadResponse> {
    const grant = typeof token === 'string' && token.length === 43 ? this.grants.get(token) : undefined;
    if (!grant) return { ok: false, code: 'forbidden' };
    const original = grant.capture.ports;
    // dispatchJobAgentRead captures one host lease and reasserts it around every dispatch/disclosure.
    return dispatchJobAgentRead(raw, {
      ...original,
      captureAuthority: () => {
        this.assertGrant(grant);
        if (this.grants.get(token) !== grant) return denied();
        const lease = original.captureAuthority();
        if (!lease || typeof (lease as unknown as { then?: unknown }).then === 'function') {
          void Promise.resolve(lease).catch(() => undefined);
          return denied();
        }
        return {
          assertCurrent: () => {
            this.assertGrant(grant);
            if (this.grants.get(token) !== grant) return denied();
            assertSync(() => lease.assertCurrent());
          },
        };
      },
    });
  }
}
