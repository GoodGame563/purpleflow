import type { DatabaseSync } from 'node:sqlite';
import { siteTaskFail as fail } from './automation-task-plan.js';

const createClaims = `CREATE TABLE site_task_claims(
  project TEXT NOT NULL,automation TEXT NOT NULL,brief_revision INTEGER NOT NULL,
  request_key TEXT NOT NULL,run_id TEXT NOT NULL UNIQUE,payload TEXT NOT NULL,terminal TEXT,
  purpose TEXT NOT NULL,incident_id TEXT,cycle INTEGER,base_hash TEXT,PRIMARY KEY(project,request_key));
  CREATE UNIQUE INDEX site_task_one_active ON site_task_claims(project,automation) WHERE terminal IS NULL;
  CREATE UNIQUE INDEX site_task_one_create ON site_task_claims(project,automation,brief_revision) WHERE purpose='create';
  CREATE UNIQUE INDEX site_task_one_repair ON site_task_claims(project,automation,incident_id,cycle) WHERE purpose='repair';`;
const createRepair = `CREATE TABLE site_repair_incidents(project TEXT NOT NULL,id TEXT NOT NULL,automation TEXT NOT NULL,
  connection TEXT NOT NULL,operation TEXT NOT NULL,base_hash TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL,
  current_event_key TEXT,observation_revision INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(project,id));
  CREATE UNIQUE INDEX site_repair_one_open ON site_repair_incidents(project,automation,operation) WHERE state='open';
  CREATE TABLE site_repair_events(project TEXT NOT NULL,incident_id TEXT NOT NULL,event_key TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(project,incident_id,event_key));
  CREATE TABLE site_repair_cycles(project TEXT NOT NULL,incident_id TEXT NOT NULL,cycle INTEGER NOT NULL,request_key TEXT NOT NULL,
  event_key TEXT NOT NULL,checkpoint TEXT,PRIMARY KEY(project,incident_id,cycle),UNIQUE(project,request_key));`;
function normalizedSql(sql: string): string {
  let result = '',
    literal = false;
  for (let index = 0; index < sql.length; index++) {
    const character = sql[index];
    if (literal) {
      result += character;
      if (character === "'") {
        if (sql[index + 1] === "'") result += sql[++index];
        else literal = false;
      }
    } else if (character === "'") {
      literal = true;
      result += character;
    } else if (!/\s/.test(character)) result += character.toLowerCase();
  }
  if (literal) fail('CORRUPT');
  return result;
}
function partial(db: DatabaseSync, name: string, table: string, keys: string, predicate: string): void {
  const indexes = db.prepare(`SELECT * FROM pragma_index_list(?)`).all(table);
  if (!indexes.some((index) => index.name === name && index.unique === 1 && index.partial === 1)) fail('CORRUPT');
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND name=?").get(table, name)?.sql;
  if (typeof sql !== 'string' || normalizedSql(sql) !== `createuniqueindex${name}on${table}(${keys})where${predicate}`) fail('CORRUPT');
}
function tableColumns(db: DatabaseSync, table: string, expected: readonly (readonly [string, string, number, number, string?])[]): void {
  const actual = db.prepare('SELECT * FROM pragma_table_info(?) ORDER BY cid').all(table);
  if (
    actual.length !== expected.length ||
    actual.some((column, index) => {
      const [name, type, required, pk, defaultValue = null] = expected[index];
      return (
        column.name !== name ||
        String(column.type).toUpperCase() !== type ||
        column.notnull !== required ||
        column.pk !== pk ||
        column.dflt_value !== defaultValue
      );
    })
  )
    fail('CORRUPT');
}
function validate(db: DatabaseSync, version: 1 | 2 | 3 | 4 | 5) {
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
          ...(version >= 3
            ? ([
                ['purpose', 'TEXT', 1, 0],
                ['incident_id', 'TEXT', 0, 0],
                ['cycle', 'INTEGER', 0, 0],
                ['base_hash', 'TEXT', 0, 0],
              ] as const)
            : []),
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
      : version === 2
        ? [['project', 'request_key'], ['run_id'], ['project', 'automation', 'brief_revision']]
        : [['project', 'request_key'], ['run_id']];
  for (const key of required) if (!unique.some((columns) => JSON.stringify(columns) === JSON.stringify(key))) fail('CORRUPT');
  if (version >= 2) {
    if (!indexes.some((index) => index.name === 'site_task_one_active' && index.unique === 1 && index.partial === 1)) fail('CORRUPT');
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='site_task_claims' AND name='site_task_one_active'")
      .get();
    if (
      typeof row?.sql !== 'string' ||
      normalizedSql(row.sql) !== 'createuniqueindexsite_task_one_activeonsite_task_claims(project,automation)whereterminalisnull'
    )
      fail('CORRUPT');
  }
  if (version >= 3) {
    partial(db, 'site_task_one_create', 'site_task_claims', 'project,automation,brief_revision', "purpose='create'");
    partial(db, 'site_task_one_repair', 'site_task_claims', 'project,automation,incident_id,cycle', "purpose='repair'");
    tableColumns(db, 'site_repair_incidents', [
      ['project', 'TEXT', 1, 1],
      ['id', 'TEXT', 1, 2],
      ['automation', 'TEXT', 1, 0],
      ['connection', 'TEXT', 1, 0],
      ['operation', 'TEXT', 1, 0],
      ['base_hash', 'TEXT', 1, 0],
      ['state', 'TEXT', 1, 0],
      ['payload', 'TEXT', 1, 0],
      ...(version >= 4
        ? ([
            ['current_event_key', 'TEXT', 0, 0],
            ['observation_revision', 'INTEGER', 1, 0, '0'],
          ] as const)
        : []),
    ]);
    partial(db, 'site_repair_one_open', 'site_repair_incidents', 'project,automation,operation', "state='open'");
    tableColumns(db, 'site_repair_events', [
      ['project', 'TEXT', 1, 1],
      ['incident_id', 'TEXT', 1, 2],
      ['event_key', 'TEXT', 1, 3],
      ['payload', 'TEXT', 1, 0],
    ]);
    tableColumns(db, 'site_repair_cycles', [
      ['project', 'TEXT', 1, 1],
      ['incident_id', 'TEXT', 1, 2],
      ['cycle', 'INTEGER', 1, 3],
      ['request_key', 'TEXT', 1, 0],
      ['event_key', 'TEXT', 1, 0],
      ...(version === 5 ? ([['checkpoint', 'TEXT', 0, 0]] as const) : []),
    ]);
    const cycleUnique = db
      .prepare('PRAGMA index_list(site_repair_cycles)')
      .all()
      .filter((index) => index.unique === 1 && index.partial === 0)
      .map((index) =>
        db
          .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
          .all(index.name)
          .map((column) => column.name),
      );
    if (!cycleUnique.some((key) => JSON.stringify(key) === JSON.stringify(['project', 'request_key']))) fail('CORRUPT');
  }
}
function schemaVersion(db: DatabaseSync): 1 | 2 | 3 | 4 | 5 {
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
    ![1, 2, 3, 4, 5].includes(versions[0].version as number)
  )
    fail('CORRUPT');
  return versions[0].version as 1 | 2 | 3 | 4 | 5;
}
/** Read-only validation on the caller's transaction; never initializes or migrates a schema. */
export function assertSiteTaskSchema(db: DatabaseSync): void {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) !== 1) fail('CORRUPT');
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((row) => row.name);
  if (!['site_briefs', 'site_task_schema', 'site_task_claims'].every((name) => tables.includes(name)) || schemaVersion(db) !== 5)
    fail('CORRUPT');
  validate(db, 5);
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
      db.exec('CREATE TABLE site_task_schema(version INTEGER NOT NULL PRIMARY KEY); INSERT INTO site_task_schema(version) VALUES(5);');
      db.exec(createClaims);
      db.exec(createRepair);
    } else {
      const version = schemaVersion(db);
      validate(db, version);
      if (version < 3) {
        db.exec('ALTER TABLE site_task_claims RENAME TO site_task_claims_previous;');
        if (version === 2) db.exec('DROP INDEX site_task_one_active;');
        db.exec(createClaims);
        db.exec(`INSERT INTO site_task_claims(project,automation,brief_revision,request_key,run_id,payload,terminal,purpose,incident_id,cycle,base_hash)
          SELECT project,automation,brief_revision,request_key,run_id,payload,${version === 1 ? 'NULL' : 'terminal'},'create',NULL,NULL,NULL FROM site_task_claims_previous;
          DROP TABLE site_task_claims_previous; UPDATE site_task_schema SET version=5;`);
        db.exec(createRepair);
      } else if (version === 3) {
        // Historical insertion order does not prove which execution was last confirmed.
        // Retain every old row and require fresh trusted observation before first issuance.
        db.exec(`ALTER TABLE site_repair_incidents ADD COLUMN current_event_key TEXT;
          ALTER TABLE site_repair_incidents ADD COLUMN observation_revision INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE site_repair_cycles ADD COLUMN checkpoint TEXT;
          UPDATE site_task_schema SET version=5;`);
      } else if (version === 4) {
        db.exec('ALTER TABLE site_repair_cycles ADD COLUMN checkpoint TEXT; UPDATE site_task_schema SET version=5;');
      }
    }
    validate(db, 5);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
