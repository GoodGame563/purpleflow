import type { Json, ValueSchema } from './adapters.js';
import type { JobSourceRef } from './job-search-source-workspace.js';

/** Owner's request for one actual Codex answer. References select existing authority; they never grant it. */
export type JobChatReadSelection = Readonly<{
  sources: readonly Readonly<{ source: JobSourceRef; optionId: string; receiptId: string; input: Json }>[];
  collections: readonly ('vacancy' | 'recruiter-message' | 'mail' | 'queue' | 'rules')[];
  includeText: boolean;
}>;
export type JobChatReadChoice = Readonly<{
  source: JobSourceRef;
  optionId: string;
  receiptId: string;
  address: string;
  accountLabel: string;
  operation: 'search' | 'read-recruiter-messages' | 'read-mail';
  schema: ValueSchema;
}>;
export type JobChatReadCatalog =
  Readonly<{ state: 'ready'; choices: readonly JobChatReadChoice[] }> | Readonly<{ state: 'unavailable'; reason: string }>;
