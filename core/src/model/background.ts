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
  claim(scheduleId: string, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null;
  finish(runId: string, outcome: 'passed' | 'paused'): void;
  page(claim: BackgroundClaim, stream: string, previous: string | null, page: BackgroundPage): number;
  close(): void;
}
