import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SiteAutomationApi, SiteBrief, SiteBriefInput, SiteRequestedOperation } from '../model/site-automation.js';

export class SiteAutomationError extends Error {
  constructor(readonly code: 'INVALID' | 'CONFLICT' | 'CORRUPT' | 'ACCESS') {
    super(code);
    this.name = 'SiteAutomationError';
  }
}
const fail = (code: SiteAutomationError['code']): never => {
  throw new SiteAutomationError(code);
};
function assertSynchronous(guard: () => void): void {
  try {
    const result: unknown = guard();
    if (result !== undefined) {
      void Promise.resolve(result).catch(() => undefined);
      fail('ACCESS');
    }
  } catch {
    fail('ACCESS');
  }
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('INVALID');
  return value as Record<string, unknown>;
};
function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) fail('INVALID');
}
function text(value: unknown, maximum: number, multiline = false): string {
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u;
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || controls.test(value)) return fail('INVALID');
  return value.trim();
}
function identity(value: unknown): string {
  const result = text(value, 128);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(result)) return fail('INVALID');
  return result;
}

/** Pure validation: no network, model, credential lookup, or package execution. */
export function parseSiteBrief(url: string, goal: string): Pick<SiteBriefInput, 'url' | 'goal'> {
  const address = text(url, 2048);
  // Reject even empty query/fragment/userinfo and Windows URL backslash normalization.
  if (/[?#@\\]/u.test(address)) return fail('INVALID');
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return fail('INVALID');
  }
  const labels = parsed.hostname.split('.');
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    labels.length < 2 ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    !/^(?:[a-z]+|xn--[a-z0-9-]+)$/.test(labels.at(-1)!) ||
    ['localhost', 'local', 'internal'].includes(labels.at(-1)!)
  )
    return fail('INVALID');
  let publicPath = parsed.pathname;
  for (let depth = 0; depth < 8; depth += 1) {
    if (/[@\u0000-\u001f\u007f\\]/u.test(publicPath)) return fail('INVALID');
    if (!/%[a-f0-9]{2}/i.test(publicPath)) break;
    try {
      publicPath = decodeURIComponent(publicPath);
    } catch {
      return fail('INVALID');
    }
    if (depth === 7 || /[@\u0000-\u001f\u007f\\]/u.test(publicPath)) return fail('INVALID');
  }
  return { url: parsed.href, goal: text(goal, 2000, true) };
}

function operations(value: unknown): SiteRequestedOperation[] {
  if (!Array.isArray(value) || !value.length || value.length > 32) return fail('INVALID');
  const used = new Set<string>();
  return value.map((item) => {
    const row = object(item);
    exact(row, ['id', 'title', 'access']);
    const id = text(row.id, 64);
    if (!/^[a-z][a-z0-9-]*$/.test(id) || ['constructor', 'prototype'].includes(id) || used.has(id)) return fail('INVALID');
    used.add(id);
    if (row.access !== 'read' && row.access !== 'write') return fail('INVALID');
    return { id, title: text(row.title, 160), access: row.access };
  });
}
function parseInput(value: unknown): SiteBriefInput {
  const row = object(value);
  exact(row, ['id', 'url', 'goal', 'operations']);
  return {
    ...(row.id === undefined ? {} : { id: identity(row.id) }),
    ...parseSiteBrief(row.url as string, row.goal as string),
    operations: operations(row.operations),
  };
}
function validateLinks(row: Record<string, unknown>): void {
  if (row.task !== null) {
    const task = object(row.task);
    exact(task, ['requestKey', 'runId', 'state']);
    identity(task.requestKey);
    identity(task.runId);
    if (!['running', 'unknown', 'failed', 'ready'].includes(task.state as string)) fail('CORRUPT');
  }
  if (row.package !== null) {
    const candidate = object(row.package);
    exact(candidate, ['gitSha', 'digest', 'directory']);
    if (
      typeof candidate.gitSha !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.gitSha) ||
      typeof candidate.digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(candidate.digest) ||
      typeof candidate.directory !== 'string' ||
      !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(candidate.directory)
    )
      fail('CORRUPT');
  }
  for (const key of ['connectionId', 'incidentId']) if (row[key] !== null) identity(row[key]);
}
function readBrief(payload: string, projectId: string, id: string, revision: number): SiteBrief {
  try {
    const row = object(JSON.parse(payload));
    exact(row, ['id', 'projectId', 'revision', 'url', 'goal', 'operations', 'createdAt', 'task', 'package', 'connectionId', 'incidentId']);
    const input = parseInput({ id: row.id, url: row.url, goal: row.goal, operations: row.operations });
    if (
      input.id !== id ||
      row.projectId !== projectId ||
      row.revision !== revision ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      typeof row.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(row.createdAt))
    )
      return fail('CORRUPT');
    validateLinks(row);
    return row as unknown as SiteBrief;
  } catch {
    return fail('CORRUPT');
  }
}

/** Versioned brief state only. Runtime, operation/participation journals, and secrets stay with their existing owners. */
export class SiteAutomationWizard implements SiteAutomationApi {
  private readonly db: DatabaseSync;
  constructor(
    dataDir: string,
    private readonly ports: { assertProject(projectId: string): void; now?: () => string; holdOpenAssignments?: boolean },
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'site-automations.sqlite'));
    try {
      const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      if (version === 0) {
        if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length) fail('CORRUPT');
        this.db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE site_briefs(project TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(project,id,revision));
          PRAGMA user_version=1; COMMIT;`);
      } else if (version !== 1) fail('CORRUPT');
      if ((this.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok') fail('CORRUPT');
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private assertProject(projectId: string): void {
    assertSynchronous(() => this.ports.assertProject(projectId));
  }
  private assertNoOpenAssignment(projectId: string, automationId: string): void {
    if (!this.ports.holdOpenAssignments) return;
    let active: unknown;
    try {
      // The claims owner initializes/validates its schema. Never silently treat a missing
      // or incompatible production table as an empty assignment set.
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='site_task_claims'").get()) fail('CORRUPT');
      const columns = this.db.prepare('PRAGMA table_info(site_task_claims)').all() as { name: string; type: string; notnull: number }[];
      for (const [name, notnull] of [
        ['project', 1],
        ['automation', 1],
        ['terminal', 0],
      ] as const) {
        if (!columns.some((column) => column.name === name && column.type.toUpperCase() === 'TEXT' && column.notnull === notnull))
          fail('CORRUPT');
      }
      active = this.db
        .prepare('SELECT 1 FROM site_task_claims WHERE project=? AND automation=? AND terminal IS NULL LIMIT 1')
        .get(projectId, automationId);
    } catch {
      fail('CORRUPT');
    }
    if (active) fail('CONFLICT');
  }
  async listSiteAutomations(projectId: string): Promise<SiteBrief[]> {
    identity(projectId);
    this.assertProject(projectId);
    const rows = this.db
      .prepare(
        `SELECT id,revision,payload FROM site_briefs b WHERE project=? AND revision=(SELECT MAX(revision) FROM site_briefs v WHERE v.project=b.project AND v.id=b.id) ORDER BY id`,
      )
      .all(projectId) as { id: string; revision: number; payload: string }[];
    const briefs = rows.map((row) => readBrief(row.payload, projectId, row.id, row.revision));
    this.assertProject(projectId);
    return briefs;
  }
  async saveSiteAutomation(
    projectId: string,
    value: SiteBriefInput,
    expectedRevision: number,
    assertCurrent?: () => void,
  ): Promise<SiteBrief> {
    identity(projectId);
    const guard = () => {
      this.assertProject(projectId);
      if (assertCurrent) assertSynchronous(assertCurrent);
    };
    guard();
    const input = parseInput(value);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || (!input.id && expectedRevision !== 0)) fail('INVALID');
    this.db.exec('BEGIN IMMEDIATE');
    let saved: SiteBrief;
    try {
      const id = input.id ?? randomUUID();
      const prior = this.db
        .prepare('SELECT revision,payload FROM site_briefs WHERE project=? AND id=? ORDER BY revision DESC LIMIT 1')
        .get(projectId, id) as { revision: number; payload: string } | undefined;
      if ((prior?.revision ?? 0) !== expectedRevision || (input.id && !prior)) fail('CONFLICT');
      guard();
      this.assertNoOpenAssignment(projectId, id);
      if (prior) {
        const current = readBrief(prior.payload, projectId, id, prior.revision);
        if (current.incidentId || (current.task && ['running', 'unknown'].includes(current.task.state))) fail('CONFLICT');
      }
      const brief: SiteBrief = {
        ...input,
        id,
        projectId,
        revision: expectedRevision + 1,
        createdAt: this.ports.now?.() ?? new Date().toISOString(),
        task: null,
        package: null,
        connectionId: null,
        incidentId: null,
      };
      readBrief(JSON.stringify(brief), projectId, id, brief.revision);
      guard();
      this.db
        .prepare('INSERT INTO site_briefs(project,id,revision,payload) VALUES(?,?,?,?)')
        .run(projectId, id, brief.revision, JSON.stringify(brief));
      guard();
      this.db.exec('COMMIT');
      saved = brief;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    guard();
    return saved;
  }
  close(): void {
    this.db.close();
  }
}
