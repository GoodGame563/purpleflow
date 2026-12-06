import type { AdapterMethod, AdapterOperationRow } from '../model/adapters.js';
import type { HarnessAdapterBinding } from '../model/harness.js';

export interface HarnessAdapterExecution {
  runId: string;
  stageId: string;
  executionId: string;
  attempt: number;
}
/** Trusted host-only port. The renderer cannot supply execution context or admission callbacks. */
export interface HarnessAdapterPort {
  execute(
    projectPath: string,
    binding: HarnessAdapterBinding,
    timeoutMs: number,
    execution: HarnessAdapterExecution,
    admission: (key: string, method: AdapterMethod) => void,
  ): Promise<AdapterOperationRow>;
  stop(projectPath: string, key: string): Promise<void>;
}
