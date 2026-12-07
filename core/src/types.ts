// Публичный контракт ядра. Окно импортирует этот файл как `@purpleflow/core`: здесь только типы и константы без Node.
export * from './model/settings.js';
export * from './model/run.js';
export * from './model/protocol.js';
export * from './model/project.js';
export * from './model/pr.js';
export * from './model/chat.js';
export * from './model/git.js';
export * from './model/api.js';
export * from './model/harness.js';
export * from './model/adapters.js';
export * from './model/program-adapters.js';
export type * from './model/job-search.js';
export type * from './model/adapter-secrets.js';
export type * from './model/harness-owner.js';

export type {
  BackgroundApi,
  BackgroundDispatch,
  BackgroundProgramIdentity,
  BackgroundSchedule,
  BackgroundSchedulePreview,
  BackgroundSchedulePermission,
  BackgroundScheduleView,
} from './model/background.js';

export type { HarnessDocumentInput } from './services/harness-instructions.js';
export type { JobChatReadSelection, JobChatReadChoice, JobChatReadCatalog } from './model/job-agent-chat.js';
export type { SiteAutomationOwnerApi, SiteAutomationTaskView, SiteAutomationCodeCandidate } from './model/site-automation-owner.js';
export { projectHarnessRun, exportHarnessObservation } from './services/harness-observability.js';
export { harnessExecutionRef, indexHarnessExecutions } from './services/harness-execution-ref.js';
export type { HarnessObservation, HarnessToolObservation, HarnessRunObservationView } from './services/harness-observability.js';
export type {
  HarnessNotificationConfig,
  HarnessNotificationDelivery,
  NotificationDeliveryState,
} from './background/notification-delivery.js';
export type { HarnessNotificationsApi, HarnessNotificationView } from './services/harness-notifications.js';
export type { ParticipationRequestRef, ParticipationChannel, NeedsParticipation } from './model/background.js';
export type {
  InstructionDocument,
  InstructionDocumentInput,
  InstructionProjection,
  InstructionQuestion,
  InstructionSnapshot,
  InstructionStageProjection,
  InstructionRuleInput,
} from './services/instructions.js';
