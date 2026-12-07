import type { HarnessNotificationEnvelope } from '../services/harness-notifications.js';
import type { ParticipationRequestRef } from './background.js';

export type HarnessNotificationStageTarget = { projectPath: string; runId: string; cycle: number; executionId: string };
/** A source can require owner participation before a stage exists, for example a blocked schedule. */
export type HarnessNotificationTarget = HarnessNotificationStageTarget | { projectPath: string; request: ParticipationRequestRef };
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
