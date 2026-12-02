/** Persistent background scheduling and import journal contracts. */
export type BackgroundClaim = {
  scheduleId: string;
  revision: number;
  runId: string;
  slot: number;
  generation: string;
};

export type BackgroundPage = {
  records: { id: string; version: string; value: unknown }[];
  nextCursor: string | null;
  done: boolean;
};

export type BackgroundImportCheckpoint = { passId: string; cursor: string | null };

export type BackgroundSchedule = {
  id: string;
  revision: number;
  enabled: boolean;
  firstDue: number;
  periodMs: number;
  timeZone: string;
};

export interface BackgroundJournal {
  addSchedule(schedule: BackgroundSchedule): void;
  updateSchedule(schedule: BackgroundSchedule): void;
  setEnabled(scheduleId: string, enabled: boolean): void;
  resumeSchedule(scheduleId: string, revision: number): void;
  claim(scheduleId: string, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null;
  finish(runId: string, outcome: 'passed' | 'paused'): void;
  beginImport(claim: BackgroundClaim, stream: string): BackgroundImportCheckpoint;
  page(claim: BackgroundClaim, stream: string, passId: string, previous: string | null, page: BackgroundPage): number;
  close(): void;
}
