import type { CliId } from './tools';

/** Node.js and Git are required; the app and individual CLIs are optional. */
export type StepId = 'harness' | 'node' | 'git' | CliId;
export type StepStatus = 'unknown' | 'ok' | 'missing' | 'running' | 'done' | 'waiting' | 'failed';
export interface StepState {
  id: StepId;
  status: StepStatus;
  detail?: string;
  progress?: number;
}
export interface LaunchResult {
  ok: boolean;
  error?: string;
}
export interface ApplyRequest {
  harness: boolean;
  tools: CliId[];
}
export interface ApplyResult {
  steps: StepState[];
}
export interface InstallerUpdate {
  version: string;
  file: string;
  url: string;
  sha256: string;
  size: number;
  page: string;
}
export type UpdateResult = { ok: true; relaunched: boolean; path: string } | { ok: false; error: string };
export interface InstallerBridge {
  platform: string;
  check(): Promise<StepState[]>;
  apply(req: ApplyRequest): Promise<ApplyResult>;
  launch(): Promise<LaunchResult>;
  copyReport(): Promise<void>;
  selfUpdate: {
    check(): Promise<InstallerUpdate | null>;
    apply(): Promise<UpdateResult>;
    openPage(): Promise<void>;
    onProgress(fn: (p: number) => void): () => void;
  };
  openDownloads(): Promise<void>;
  quit(): void;
  onStep(fn: (s: StepState) => void): () => void;
}
