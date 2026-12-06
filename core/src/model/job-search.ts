import type { JobAnalyzeCommand, JobAnalysisHistory, JobAnalysisResult, JobAnalysisVacancy } from './job-search-analysis.js';
import type { JobVacancyRef } from './job-search-vacancy.js';
import type { JobSourceWorkspaceCommand, JobSourceWorkspaceData, JobSourceWorkspaceView } from './job-search-source-workspace.js';
import type { JobSourceReadCommand, JobSourceReadResult } from './job-search-source-read.js';
import type {
  JobApplicationCommand,
  JobApplicationView,
  JobApplicationWorkspace,
  JobPreparedApplication,
} from './job-search-applications.js';
export type { JobVacancyRef } from './job-search-vacancy.js';
/** Owner-facing JSON DTOs. This view must not be forwarded wholesale to agents. */
export interface JobVersionRef {
  id: string;
  version: number;
}
export interface JobConstraint {
  field: 'title' | 'company' | 'location' | 'employment';
  operator: 'contains' | 'equals' | 'excludes';
  value: string;
}
export interface JobProfileInput {
  id?: string;
  name: string;
  directions: string[];
  constraints: JobConstraint[];
  preferences: string[];
  notes: string;
}
export interface JobProfile extends Omit<JobProfileInput, 'id'>, JobVersionRef {
  createdAt: string;
}
export interface JobFactInput {
  id?: string;
  kind: 'experience' | 'project' | 'achievement' | 'skill' | 'link';
  title: string;
  text: string;
  source: string;
  confirmed: boolean;
}
export interface JobFact extends Omit<JobFactInput, 'id'>, JobVersionRef {
  createdAt: string;
}
export interface JobDocumentSection {
  heading: string;
  text: string;
  facts: JobVersionRef[];
  /** Explicit confirmation in the owner GUI; never inferred from imported/model text. */
  confirmedByOwner: boolean;
}
export interface JobDocumentInput {
  id?: string;
  kind: 'base-resume' | 'resume-variant' | 'cover-letter';
  title: string;
  source: 'owner' | 'import' | 'model';
  analysisKey?: string;
  base: JobVersionRef | null;
  profile: JobVersionRef | null;
  vacancy: JobVacancyRef | null;
  platform: string;
  sections: JobDocumentSection[];
}
export interface JobDocument extends Omit<JobDocumentInput, 'id'>, JobVersionRef {
  createdAt: string;
}
export interface JobExportTemplateInput {
  id?: string;
  name: string;
  fields: { key: string; label: string; heading: string; required: boolean }[];
}
export interface JobExportTemplate extends Omit<JobExportTemplateInput, 'id'>, JobVersionRef {
  createdAt: string;
}
export interface JobDocumentPreview {
  document: JobDocument;
  ready: boolean;
  issues: string[];
  changedSections: number[];
  removedSections: { index: number; section: JobDocumentSection }[];
  outdatedFacts: JobVersionRef[];
}
export interface JobHistoryEntry {
  id: string;
  at: string;
  kind: string;
  reference: JobVersionRef | null;
}
export interface JobWorkspaceData {
  profiles: JobProfile[];
  facts: JobFact[];
  documents: JobDocument[];
  templates: JobExportTemplate[];
  history: JobHistoryEntry[];
  analyses: JobAnalysisHistory[];
  preparedApplications: JobPreparedApplication[];
  sourceWorkspace: JobSourceWorkspaceData;
}
export interface JobWorkspaceView extends JobWorkspaceData {
  projectId: string;
  revision: number;
  previews: JobDocumentPreview[];
  /** An unavailable connection is not an empty or successful import. */
  connections: { state: 'available' | 'unavailable'; reason: string };
  vacancies: JobAnalysisVacancy[];
  model: { state: 'available' | 'unavailable'; reason: string };
  applications: JobApplicationWorkspace;
  sourceWorkspaceView: JobSourceWorkspaceView;
}
export type JobCommandInput =
  | JobAnalyzeCommand
  | JobApplicationCommand
  | JobSourceWorkspaceCommand
  | JobSourceReadCommand
  | { kind: 'saveProfile'; input: JobProfileInput }
  | { kind: 'saveFact'; input: JobFactInput }
  | { kind: 'saveDocument'; input: JobDocumentInput }
  | { kind: 'saveExportTemplate'; input: JobExportTemplateInput }
  | { kind: 'exportDocument'; reference: JobVersionRef; format: 'markdown' | 'json'; template: JobVersionRef | null };
export type JobCommand = JobCommandInput & { expectedRevision: number };
export interface JobExport {
  filename: string;
  mime: string;
  text: string;
}
export type JobCommandResult =
  | {
      ok: true;
      revision: number;
      reference: JobVersionRef | null;
      exported?: JobExport;
      analysis?: JobAnalysisResult;
      application?: JobApplicationView;
      sourceRead?: JobSourceReadResult;
    }
  | { ok: false; revision: number; code: 'conflict' | 'invalid' | 'forbidden' | 'unavailable'; message: string; refreshRequired?: boolean };
export interface JobSearchApi {
  getJobSearchWorkspace(projectId: string): Promise<JobWorkspaceView>;
  applyJobSearchCommand(projectId: string, command: JobCommand): Promise<JobCommandResult>;
}
