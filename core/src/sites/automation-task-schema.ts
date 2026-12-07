import type { DatabaseSync } from 'node:sqlite';
import { siteTaskFail as fail } from './automation-task-plan.js';

const createClaims = `CREATE TABLE site_task_claims(
  project TEXT NOT NULL,automation TEXT NOT NULL,brief_revision INTEGER NOT NULL,
  request_key TEXT NOT NULL,run_id TEXT NOT NULL UNIQUE,payload TEXT NOT NULL,terminal TEXT,
  PRIMARY KEY(project,request_key),UNIQUE(project,automation,brief_revision));
  CREATE UNIQUE INDEX site_task_one_active ON site_task_claims(project,automation) WHERE terminal IS NULL;`;
function validate(db: DatabaseSync, version: 1 | 2) {
  const expected: (readonly [string, string, number, number])[] =
    version === 1
      ? [
          ['project', 'TEXT', 1, 1],
          ['automation', 'TEXT', 1, 2],
          ['brief_revision', 'INTEGER', 1, 0],
          ['request_key', 'TEXT', 1, 0],
          ['run_id', 'TEXT', 1, 0],
          ['payload', 'TEXT', 1, 0],
        ]
      : [
          ['project', 'TEXT', 1, 1],
          ['automation', 'TEXT', 1, 0],
          ['brief_revision', 'INTEGER', 1, 0],
          ['request_key', 'TEXT', 1, 2],
          ['run_id', 'TEXT', 1, 0],
          ['payload', 'TEXT', 1, 0],
          ['terminal', 'TEXT', 0, 0],
        ];
  const columns = db.prepare('PRAGMA table_info(site_task_claims)').all();
  if (
    columns.length !== expected.length ||
    columns.some((column, index) => {
      const [name, type, required, pk] = expected[index];
      return (
        column.name !== name ||
        String(column.type).toUpperCase() !== type ||
        column.notnull !== required ||
        column.pk !== pk ||
        column.dflt_value !== null
      );
    })
  )
    fail('CORRUPT');
  const indexes = db.prepare('PRAGMA index_list(site_task_claims)').all();
  const unique = indexes
    .filter((index) => index.unique === 1 && index.partial === 0)
    .map((index) =>
      db
        .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
        .all(index.name)
        .map((column) => column.name),
    );
  const required =
    version === 1
      ? [['project', 'automation'], ['run_id'], ['project', 'request_key']]
      : [['project', 'request_key'], ['run_id'], ['project', 'automation', 'brief_revision']];
  for (const key of required) if (!unique.some((columns) => JSON.stringify(columns) === JSON.stringify(key))) fail('CORRUPT');
  if (version === 2) {
    if (!indexes.some((index) => index.name === 'site_task_one_active' && index.unique === 1 && index.partial === 1)) fail('CORRUPT');
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='site_task_claims' AND name='site_task_one_active'")
      .get();
    if (
      typeof row?.sql !== 'string' ||
      row.sql.replace(/\s/g, '').toLowerCase() !==
        'createuniqueindexsite_task_one_activeonsite_task_claims(project,automation)whereterminalisnull'
    )
      fail('CORRUPT');
  }
}
function schemaVersion(db: DatabaseSync): 1 | 2 {
  const versions = db.prepare('SELECT version FROM site_task_schema').all();
  const marker = db.prepare('PRAGMA table_info(site_task_schema)').all();
  if (
    marker.length !== 1 ||
    marker[0].name !== 'version' ||
    String(marker[0].type).toUpperCase() !== 'INTEGER' ||
    marker[0].notnull !== 1 ||
    marker[0].pk !== 1 ||
    marker[0].dflt_value !== null ||
    versions.length !== 1 ||
    (versions[0].version !== 1 && versions[0].version !== 2)
  )
    fail('CORRUPT');
  return versions[0].version as 1 | 2;
}
/** Read-only validation on the caller's transaction; never initializes or migrates a schema. */
export function assertSiteTaskSchema(db: DatabaseSync): void {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) !== 1) fail('CORRUPT');
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((row) => row.name);
  if (!['site_briefs', 'site_task_schema', 'site_task_claims'].every((name) => tables.includes(name)) || schemaVersion(db) !== 2)
    fail('CORRUPT');
  validate(db, 2);
}
/** Migrate only this store's tables, retaining each historical payload byte-for-byte. */
export function ensureSiteTaskSchema(db: DatabaseSync): void {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) !== 1) fail('CORRUPT');
  db.exec('BEGIN IMMEDIATE');
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name);
    if (!tables.includes('site_briefs') || tables.includes('site_task_schema') !== tables.includes('site_task_claims')) fail('CORRUPT');
    if (!tables.includes('site_task_schema')) {
      db.exec('CREATE TABLE site_task_schema(version INTEGER NOT NULL PRIMARY KEY); INSERT INTO site_task_schema(version) VALUES(2);');
      db.exec(createClaims);
    } else {
      const version = schemaVersion(db);
      validate(db, version);
      if (version === 1) {
        db.exec('ALTER TABLE site_task_claims RENAME TO site_task_claims_v1;');
        db.exec(createClaims);
        db.exec(`INSERT INTO site_task_claims(project,automation,brief_revision,request_key,run_id,payload,terminal)
          SELECT project,automation,brief_revision,request_key,run_id,payload,NULL FROM site_task_claims_v1;
          DROP TABLE site_task_claims_v1; UPDATE site_task_schema SET version=2;`);
      }
    }
    validate(db, 2);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
