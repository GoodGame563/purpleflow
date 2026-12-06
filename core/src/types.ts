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
export type {
  InstructionDocument,
  InstructionDocumentInput,
  InstructionProjection,
  InstructionQuestion,
  InstructionSnapshot,
  InstructionStageProjection,
  InstructionRuleInput,
} from './services/instructions.js';
