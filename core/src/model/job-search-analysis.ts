import type { JobConstraint, JobDocument, JobFact, JobProfile, JobVersionRef } from './job-search.js';
import type { JobAnalysisVacancy, JobVacancyRef } from './job-search-vacancy.js';
export type { JobAnalysisVacancy, JobVacancyRef } from './job-search-vacancy.js';

export type JobAnalysisTask =
  | { kind: 'vacancy-evaluation'; vacancy: JobAnalysisVacancy; profile: JobProfile }
  | { kind: 'resume-adaptation'; vacancy: JobAnalysisVacancy; profile: JobProfile; facts: JobFact[]; resume: JobDocument }
  | { kind: 'profile-interpretation'; profile: JobProfile }
  | { kind: 'adapter-proposal'; url: string; operations: string[] };
export interface JobAnalysisRequest {
  projectId: string;
  logicVersion: string;
  task: JobAnalysisTask;
}
export interface JobAnalysisOutput {
  summary: string;
  score: number | null;
  /** Suggestions only. Final wording is confirmed by the owner in the document editor. */
  sections: { heading: string; text: string; facts: JobVersionRef[]; confirmedByOwner: false }[];
  proposedConstraints: JobConstraint[];
  unsupportedClaims: string[];
}
export interface JobModelMeasurement {
  modelCalls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: string | null;
}
export interface JobAnalysisResult {
  key: string;
  cacheHit: boolean;
  modelCalls: number | null;
  runnerCalls: 0 | 1;
  reason: 'saved-inputs' | 'new-inputs';
  output: JobAnalysisOutput;
  /** Measurement of the original model call. Unknown values stay null. */
  measurement: JobModelMeasurement;
  createdAt: string;
}
export interface JobModelPort {
  /** Revalidate selection and memory/project ACL even on cache hits. */
  authorize(request: JobAnalysisRequest): Promise<void>;
  /** Existing PurpleFlow runner. No runtime, credential discovery or OS process is created here. */
  run(request: JobAnalysisRequest): Promise<{ output: unknown; measurement: JobModelMeasurement }>;
}

export type JobAnalyzeCommand =
  | { kind: 'evaluateVacancy'; profile: JobVersionRef; vacancy: JobVacancyRef; includeNotes: boolean }
  | {
      kind: 'adaptResume';
      profile: JobVersionRef;
      vacancy: JobVacancyRef;
      resume: JobVersionRef;
      facts: JobVersionRef[];
      includeNotes: boolean;
    }
  | { kind: 'interpretProfile'; profile: JobVersionRef }
  | { kind: 'proposeSource'; url: string; operations: string[] };
export interface JobAnalysisHistory {
  id: string;
  command: JobAnalyzeCommand;
  result: JobAnalysisResult;
  lastRetrieval?: { at: string; cacheHit: boolean; modelCalls: number | null; runnerCalls: 0 | 1 };
}
