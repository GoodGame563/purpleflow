import { DatabaseSync } from 'node:sqlite';

export interface MemoryWriterLock {
  close(): void;
}

/** Hold SQLite's rollback-journal exclusive lock for the lifetime of the memory writer. */
export function acquireMemoryWriterLock(file: string): MemoryWriterLock {
  const database = new DatabaseSync(file);
  try {
    database.exec('PRAGMA busy_timeout = 0');
    const journal = database.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode?: unknown } | undefined;
    if (String(journal?.journal_mode).toLowerCase() !== 'delete') throw new Error('SQLite rollback journal is unavailable');
    database.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    try {
      database.close();
    } catch (closeError) {
      throw new Error('Memory writer lock could not be acquired or released', { cause: closeError });
    }
    throw new Error('Memory registry writer lock is held or unavailable', { cause: error });
  }

  let closed = false;
  return {
    close() {
      if (closed) return;
      closed = true;
      try {
        database.exec('ROLLBACK');
      } finally {
        database.close();
      }
    },
  };
}
