import type { AdapterOperationState, Json } from './adapters.js';

export type JobAgentJsonRequest =
  { protocol: 1; action: 'invoke'; operationRef: string; input: Json; intent: string } | { protocol: 1; action: 'get'; intent: string };

/** Already redacted by the trusted host; never an AdapterOperationRow or journal projection. */
export interface JobAgentJsonOperation {
  key: string;
  seq: number;
  state: AdapterOperationState;
  code?: string;
  output?: Json;
}
export type JobAgentJsonResponse =
  | { protocol: 1; ok: true; operation: JobAgentJsonOperation }
  | { protocol: 1; ok: false; code: 'invalid' | 'forbidden' | 'unavailable' | 'unknown'; intent?: string };

/** Captures the trusted caller/project scope. Both capture and assertion must be synchronous. */
export interface JobAgentJsonAuthority {
  /** Synchronous undefined on success; throw to deny. Predicate return values cannot authorize. */
  assertCurrent(): void;
}
export interface JobAgentJsonPort {
  captureAuthority(): JobAgentJsonAuthority;
  /** Resolve the opaque reference as source:agent; derive context outside input and reauthorize at final spawn. */
  invoke(operationRef: string, input: Json, intent: string): Promise<JobAgentJsonOperation>;
  /** Read only this caller's existing intent. Missing is not proof that an earlier effect was absent. */
  get(intent: string): Promise<JobAgentJsonOperation | null>;
}
