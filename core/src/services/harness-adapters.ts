import type { AdapterMethod, AdapterOperationRow, AdapterReply } from '../model/adapters.js';
import type { HarnessAdapterBinding } from '../model/harness.js';
import type { LocalOwnerPort } from '../windows-receipts.js';
import type { RunResult } from '../proc.js';

export interface HarnessAdapterExecution {
  runId: string;
  stageId: string;
  executionId: string;
  attempt: number;
}
export interface HarnessOwnedAdapterResult {
  operation: AdapterOperationRow;
  /** Exact durable row contains no execute attempt, including any previous intent. */
  unissued: boolean;
  /** Absent when a previous intent was found or execute was never launched. Never raw stream bytes. */
  outcome?: RunResult;
  reply?: AdapterReply;
}
/** Trusted host-only port. The renderer cannot supply execution context or admission callbacks. */
export interface HarnessAdapterPort {
  assertRead?(projectPath: string, binding: HarnessAdapterBinding): void;
  quiescent?(
    projectPath: string,
    binding: HarnessAdapterBinding,
    execution: HarnessAdapterExecution,
    pageNo: number,
    key: string | null,
  ): { quiet: boolean; unissued: boolean; key: string | null };
  execute(
    projectPath: string,
    binding: HarnessAdapterBinding,
    timeoutMs: number,
    execution: HarnessAdapterExecution,
    admission: (key: string, method: AdapterMethod) => void,
  ): Promise<AdapterOperationRow>;
  executeOwned?(
    projectPath: string,
    binding: HarnessAdapterBinding,
    timeoutMs: number,
    execution: HarnessAdapterExecution,
    pageNo: number,
    admission: (key: string, method: AdapterMethod) => void,
    prepared: ReturnType<LocalOwnerPort['prepare']>,
    withInvocation?: (method: AdapterMethod, invoke: () => Promise<AdapterReply>) => Promise<AdapterReply>,
  ): Promise<HarnessOwnedAdapterResult>;
  stop(projectPath: string, key: string): Promise<void>;
}
