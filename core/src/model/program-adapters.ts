import type {
  AdapterBinding,
  AdapterCall,
  AdapterConnectionRecord,
  AdapterManifest,
  AdapterMode,
  AdapterOperationRow,
  AdapterPreview,
  AdapterReply,
  Json,
} from './adapters.js';

/** Owner-facing values contain public configuration only, never secret material. */
export type ProgramAdapterConnection = {
  record: Omit<AdapterConnectionRecord, 'secretRefs' | 'repair'>;
  manifest: AdapterManifest;
  runtimePath: string | null;
};
export type ProgramAdapterRegistration = {
  directory: string;
  runtimePath: string | null;
  digest: string;
  trust: boolean;
  destination: string;
  accountId: string;
  config: Json;
  modes: Record<string, AdapterMode>;
};
export interface ProgramAdaptersApi {
  inspectProgramAdapter(projectPath: string, directory: string, runtimePath: string | null): Promise<AdapterPreview>;
  registerProgramAdapter(projectPath: string, input: ProgramAdapterRegistration): Promise<ProgramAdapterConnection>;
  listProgramAdapters(projectPath: string): Promise<ProgramAdapterConnection[]>;
  revokeProgramAdapter(projectPath: string, connectionId: string, epoch: number): Promise<ProgramAdapterConnection>;
  preflightProgramAdapter(projectPath: string, binding: AdapterBinding): Promise<AdapterReply>;
  submitProgramAdapter(projectPath: string, call: AdapterCall): Promise<AdapterOperationRow>;
  listProgramAdapterOperations(projectPath: string): Promise<AdapterOperationRow[]>;
  actProgramAdapter(
    projectPath: string,
    key: string,
    seq: number,
    action: 'approve' | 'deny' | 'reconcile' | 'retry' | 'stop',
  ): Promise<AdapterOperationRow>;
}
