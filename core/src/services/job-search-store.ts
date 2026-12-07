import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { JobDocumentInput, JobWorkspaceData } from '../model/job-search.js';
import type { JobAnalysisHistory } from '../model/job-search-analysis.js';
import { assertModelDocumentOrigin, checkWorkspace, object } from './job-search-validation.js';
import { applicationFingerprint } from './job-search-applications-validation.js';
import { jobDocumentHash, resolveJobVersion } from './job-search-documents.js';

const VERSION = 7;
export const emptyJobWorkspace = (): JobWorkspaceData => ({
  profiles: [],
  facts: [],
  documents: [],
  templates: [],
  history: [],
  analyses: [],
  preparedApplications: [],
  sourceWorkspace: { sources: [], links: [] },
});
export class JobRevisionConflict extends Error {}

/** Schema 3's editor retained source=model after explicit owner edits to the task anchors.
 * Reclassify only records with real CV lineage; never invent lineage or confirm their contents. */
function migrateWorkspace(value: unknown, fromVersion: number): JobWorkspaceData {
  const old = object(value);
  const migrated: Record<string, unknown> = {
    ...old,
    templates: old.templates ?? [],
    analyses: old.analyses ?? [],
    preparedApplications: old.preparedApplications ?? [],
    sourceWorkspace: old.sourceWorkspace ?? { sources: [], links: [] },
  };
  if (fromVersion === 3 && Array.isArray(migrated.documents) && Array.isArray(migrated.analyses)) {
    const analyses = migrated.analyses as JobAnalysisHistory[];
    for (const raw of migrated.documents) {
      const document = object(raw);
      if (document.source !== 'model') continue;
      const origin = analyses.find((entry) => entry?.result?.key === document.analysisKey);
      if (
        origin?.command?.kind !== 'adaptResume' ||
        !Array.isArray(origin.result.output?.sections) ||
        !origin.result.output.sections.length
      )
        continue;
      try {
        assertModelDocumentOrigin(document as unknown as JobDocumentInput, analyses);
      } catch {
        document.source = 'owner';
      }
    }
  }
  if (fromVersion === 5) {
    checkWorkspace(migrated, true);
    for (const prepared of migrated.preparedApplications) {
      prepared.resume.documentHash = jobDocumentHash(resolveJobVersion(migrated.documents, prepared.resume.reference));
      if (prepared.letter) prepared.letter.documentHash = jobDocumentHash(resolveJobVersion(migrated.documents, prepared.letter.reference));
      // The exact historic journal call and stable intent cannot be rewritten.
      prepared.fingerprint = applicationFingerprint(prepared);
    }
  }
  checkWorkspace(migrated);
  return migrated;
}

/** One core host owns this store. Queue checkpoints and adapter journals stay in their existing stores. */
export class JobSearchStore {
  private db: DatabaseSync;
  readonly file: string;
  readonly migrationBackup: string | null;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'job-search.sqlite');
    this.db = new DatabaseSync(this.file);
    try {
      this.migrationBackup = this.initialize();
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    } catch (error) {
      try {
        this.db.close();
      } catch {
        /* Initialization may already have closed the invalid store. */
      }
      throw error;
    }
  }

  private initialize(): string | null {
    const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version === 0) {
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      if (tables.length) {
        this.db.close();
        throw new Error('Неизвестный формат данных поиска работы');
      }
      this.db.exec(
        `CREATE TABLE workspaces(project TEXT PRIMARY KEY,revision INTEGER NOT NULL,payload TEXT NOT NULL); PRAGMA user_version=${VERSION};`,
      );
      return null;
    }
    if (![1, 2, 3, 4, 5, 6, VERSION].includes(version)) {
      this.db.close();
      throw new Error('Версия данных поиска работы не поддерживается');
    }
    // Detect corruption before publishing or interpreting a profile as empty.
    if ((this.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok') {
      this.db.close();
      throw new Error('Повреждены данные поиска работы');
    }
    if (version === VERSION) {
      this.validateRows(this.db);
      return null;
    }
    // VACUUM INTO includes committed WAL data. A failed trial never edits the live profile.
    const suffix = randomUUID();
    const backup = `${this.file}.v${version}-${suffix}.backup`;
    const trial = `${this.file}.${suffix}.migration`;
    let copy: DatabaseSync | undefined;
    try {
      this.db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
      fs.copyFileSync(backup, trial, fs.constants.COPYFILE_EXCL);
      copy = new DatabaseSync(trial);
      copy.exec('BEGIN IMMEDIATE');
      const rows = copy.prepare('SELECT project,payload FROM workspaces').all() as { project: string; payload: string }[];
      for (const row of rows) {
        const migrated = migrateWorkspace(JSON.parse(row.payload), version);
        copy.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(migrated), row.project);
      }
      copy.exec(`PRAGMA user_version=${VERSION}; COMMIT;`);
      this.validateRows(copy);
      copy.close();
      copy = undefined;
      const descriptor = fs.openSync(trial, 'r+');
      try {
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      // The coherent original backup remains available even if publication is interrupted.
      this.db.close();
      fs.renameSync(trial, this.file);
      this.db = new DatabaseSync(this.file);
      return backup;
    } catch (error) {
      copy?.close();
      try {
        this.db.close();
      } catch {
        /* It may already be closed for atomic publication. */
      }
      throw error;
    }
  }

  private validateRows(db: DatabaseSync): void {
    const rows = db.prepare('SELECT revision,payload FROM workspaces').all() as { revision: number; payload: string }[];
    for (const row of rows) {
      if (!Number.isSafeInteger(row.revision) || row.revision < 0) throw new Error('Повреждена ревизия рабочего пространства');
      checkWorkspace(JSON.parse(row.payload));
    }
  }

  read(projectId: string): { revision: number; data: JobWorkspaceData } {
    const row = this.db.prepare('SELECT revision,payload FROM workspaces WHERE project=?').get(projectId) as
      { revision: number; payload: string } | undefined;
    if (!row) return { revision: 0, data: emptyJobWorkspace() };
    const data: unknown = JSON.parse(row.payload);
    checkWorkspace(data);
    return { revision: row.revision, data };
  }

  update<T>(projectId: string, expectedRevision: number, mutate: (data: JobWorkspaceData) => T): { revision: number; result: T } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.read(projectId);
      if (current.revision !== expectedRevision) throw new JobRevisionConflict('Рабочее пространство изменилось. Обновите снимок.');
      const result = mutate(current.data);
      checkWorkspace(current.data);
      const revision = current.revision + 1;
      this.db
        .prepare(
          `INSERT INTO workspaces(project,revision,payload) VALUES(?,?,?)
        ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,payload=excluded.payload`,
        )
        .run(projectId, revision, JSON.stringify(current.data));
      this.db.exec('COMMIT');
      return { revision, result };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
