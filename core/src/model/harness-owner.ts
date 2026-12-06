import type { HarnessNotificationEnvelope } from '../services/harness-notifications.js';

export type HarnessNotificationTarget = { projectPath: string; runId: string; cycle: number; executionId: string };
/** Private main/utility commands. These never enter the generic renderer CoreApi registry. */
export type HarnessOwnerCommand =
  | { action: 'artifact'; runId: string; cycle: number; executionId: string; artifactIndex: number }
  | { action: 'notification'; requestId: string; requestVersion: number };
export type HarnessArtifactProof = { path: string; dev: string; ino: string };
export type HarnessWindowsEnvelope = Pick<HarnessNotificationEnvelope, 'requestId' | 'requestVersion' | 'text'>;
export interface HarnessWindowsNotifications {
  available(): Promise<boolean>;
  send(input: HarnessWindowsEnvelope): Promise<'delivered' | 'failed' | 'unknown'>;
}
