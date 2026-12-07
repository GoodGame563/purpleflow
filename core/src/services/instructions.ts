import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireMemoryWriterLock, type MemoryWriterLock } from './memoryLock.js';

export type InstructionLevel = 'stage' | 'project' | 'global';

export interface InstructionRuleInput {
  key: string;
  scope: string;
  value: string;
  quote: string;
}

export interface InstructionRule extends InstructionRuleInput {
  doc: string;
  version: number;
  level: InstructionLevel;
}

export interface InstructionDocumentInput {
  id: string;
  level: InstructionLevel;
  owner: string;
  stage?: string;
  defaultEnabled?: boolean;
  text: string;
  rules: InstructionRuleInput[];
}

export interface InstructionDocument extends InstructionDocumentInput {
  version: number;
  hash: string;
  defaultEnabled: boolean;
  rules: InstructionRule[];
}

export interface InstructionStageChoice {
  id: string;
  enabled: string[];
  disabled: string[];
  extra: string;
  /** Existing executor instruction has its own supported size limit. */
  base?: string;
  tools: string[];
  skills: string[];
}

export interface InstructionSnapshotRequest {
  attempt: string;
  project: string;
  order: string;
  plan: string;
  stages: InstructionStageChoice[];
}

export interface InstructionStageSnapshot extends InstructionStageChoice {
  projectionVersion?: 2;
  activeDocs: InstructionDocument[];
  rules: InstructionRule[];
  availableDocs?: InstructionDocument[];
  overriddenRules?: InstructionRule[];
  effectiveText?: string;
}

export interface InstructionStageProjection extends InstructionStageSnapshot {
  projectionVersion: 2;
  availableDocs: InstructionDocument[];
  overriddenRules: InstructionRule[];
  effectiveText: string;
}

export interface InstructionProjection {
  digest: string;
  project: string;
  order: string;
  plan: string;
  stages: InstructionStageProjection[];
}

export interface InstructionSnapshot extends InstructionSnapshotRequest {
  id: string;
  orderHash: string;
  planHash: string;
  stages: InstructionStageSnapshot[];
  createdAt: string;
}

export interface InstructionAction {
  attempt: string;
  snapshot: string;
  stage: string;
  actionId: string;
  scope: string;
  effect: unknown;
}

export interface InstructionConflict {
  document: { id: string; version: number; hash: string };
  quote: string;
  reason: string;
  affectedActions: string[];
}

export interface InstructionAnalysisInput {
  snapshot: InstructionSnapshot;
  documents: InstructionDocument[];
  order: string;
  plan: string;
  action: InstructionAction;
  orderHash: string;
  planHash: string;
  effectHash: string;
}

export type InstructionAnalysis = { status: 'checked'; conflicts: InstructionConflict[] } | { status: 'unavailable'; reason: string };

export type InstructionGate =
  | { state: 'ready' }
  | { state: 'denied'; reason: 'action-already-consumed' | 'owner-followed-rule' }
  | { state: 'waiting'; question: InstructionQuestion }
  | { state: 'unavailable'; reason: string };

interface InstructionEvaluation {
  gate: InstructionGate;
  key: string;
  effectKey: string;
  revision: number;
  actionFingerprint: string;
  pendingQuestion?: InstructionQuestion;
}

export interface InstructionQuestion {
  /** Missing on historical questions means the original semantic gate. */
  mode?: 'formal' | 'disclosure';
  id: string;
  attempt: string;
  snapshot: string;
  stage: string;
  actionId: string;
  scope: string;
  effectHash: string;
  orderHash: string;
  planHash: string;
  conflicts: InstructionConflict[];
  affectedActions: string[];
  status: 'pending' | 'allowed-once' | 'follow-rule';
}

export interface InstructionCheckedReceipt {
  action: InstructionAction;
  key: string;
  analysis: Extract<InstructionAnalysis, { status: 'checked' }>;
  checker: { model: string; session: string; checkedAt: string };
}

export interface InstructionServiceOptions {
  dataDir: string;
  /** Trusted semantic checker supplied by the strict adapter; absence fails closed. */
  analyze?: (input: InstructionAnalysisInput) => InstructionAnalysis;
}

export interface InstructionService {
  readonly revision: number;
  listDocuments(project: string): InstructionDocument[];
  preview(request: Omit<InstructionSnapshotRequest, 'attempt'>): InstructionProjection;
  saveDocument(rev: number, input: InstructionDocumentInput): { rev: number; document: InstructionDocument };
  createSnapshot(rev: number, request: InstructionSnapshotRequest): { rev: number; id: string };
  getSnapshot(id: string): InstructionSnapshot;
  analysisInput(action: InstructionAction): InstructionAnalysisInput;
  recordAnalysis(
    rev: number,
    action: InstructionAction,
    analysis: Extract<InstructionAnalysis, { status: 'checked' }>,
    checker: InstructionCheckedReceipt['checker'],
  ): number;
  questions(snapshot: string): { revision: number; questions: InstructionQuestion[] };
  gate(action: InstructionAction): InstructionGate;
  /** Deterministic known-operation path; never invokes the semantic checker. */
  gateFormal(action: InstructionAction): InstructionGate;
  /** Recompute frozen formal evidence without prior question/approval shortcuts; never writes. */
  peekFormal?(action: InstructionAction): InstructionGate;
  guardedFormal(action: InstructionAction, finalize: () => boolean): InstructionGate;
  /** Checks only owner-annotated transmission facts, not arbitrary document semantics. */
  gateDisclosure(action: InstructionAction): InstructionGate;
  guardedDisclosure(action: InstructionAction, finalize: () => boolean): InstructionGate;
  /** Runs final synchronous owner checks, then commits the already-evaluated decision without more callbacks. */
  guarded(action: InstructionAction, finalize: () => boolean): InstructionGate;
  answer(rev: number, question: string, allowOnce: boolean): number;
  /** Durably consumes a ready decision before the caller starts the external effect. */
  consume(action: InstructionAction): number;
  close(): void;
}

interface InstructionState {
  schema: 1;
  rev: number;
  documents: InstructionDocument[];
  snapshots: InstructionSnapshot[];
  questions: InstructionQuestion[];
  consumed: string[];
  analyses?: InstructionCheckedReceipt[];
}

const FORMAT = 1;
const MAX_TEXT = 100_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
const RANK: Record<InstructionLevel, number> = { global: 0, project: 1, stage: 2 };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  throw new Error('Instruction action effect must be finite JSON data');
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function validScope(value: unknown): value is string {
  return validId(value);
}

function validateRuleInput(rule: InstructionRuleInput, text: string): void {
  if (!validId(rule.key) || !validScope(rule.scope) || typeof rule.value !== 'string' || !rule.value.trim()) {
    throw new Error('Invalid instruction rule');
  }
  if (typeof rule.quote !== 'string' || !rule.quote.trim() || !text.includes(rule.quote)) {
    throw new Error('Instruction rule quote must exist in its document');
  }
}

function documentHash(doc: InstructionDocumentInput): string {
  return hash(
    canonical({
      id: doc.id,
      level: doc.level,
      owner: doc.owner,
      ...(doc.stage ? { stage: doc.stage } : {}),
      defaultEnabled: doc.defaultEnabled ?? true,
      text: doc.text,
      rules: doc.rules,
    }),
  );
}

function strongest(group: InstructionRule[]): InstructionRule[] {
  const best = group.reduce((level, rule) => Math.max(level, RANK[rule.level]), -1);
  return group.filter((rule) => RANK[rule.level] === best);
}

export { strongest };

function writeDurable(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function validateDocument(value: unknown): asserts value is InstructionDocument {
  if (!value || typeof value !== 'object') throw new Error('Invalid persisted instruction document');
  const doc = value as InstructionDocument;
  if (
    Object.keys(doc).some((key) => !['id', 'level', 'owner', 'stage', 'version', 'hash', 'defaultEnabled', 'text', 'rules'].includes(key))
  )
    throw new Error('Unknown persisted instruction document fields');
  if (!validId(doc.id) || !validId(doc.owner) || !['global', 'project', 'stage'].includes(doc.level))
    throw new Error('Invalid persisted instruction identity');
  if (doc.level === 'global' && (doc.owner !== 'global' || doc.stage !== undefined)) throw new Error('Invalid global instruction scope');
  if (doc.level === 'project' && doc.stage !== undefined) throw new Error('Invalid project instruction scope');
  if (doc.level === 'stage' && !validId(doc.stage)) throw new Error('Invalid stage instruction scope');
  if (!Number.isSafeInteger(doc.version) || doc.version < 1 || typeof doc.text !== 'string' || doc.text.length > MAX_TEXT)
    throw new Error('Invalid instruction document version or text');
  if (typeof doc.defaultEnabled !== 'boolean' || !HASH.test(doc.hash) || !Array.isArray(doc.rules))
    throw new Error('Invalid instruction document metadata');
  for (const rule of doc.rules) {
    if (rule.doc !== doc.id || rule.version !== doc.version || rule.level !== doc.level)
      throw new Error('Instruction rule binding mismatch');
    validateRuleInput(rule, doc.text);
  }
  const expected = documentHash({
    id: doc.id,
    level: doc.level,
    owner: doc.owner,
    ...(doc.stage ? { stage: doc.stage } : {}),
    defaultEnabled: doc.defaultEnabled,
    text: doc.text,
    rules: doc.rules.map(({ key, scope, value, quote }) => ({ key, scope, value, quote })),
  });
  if (expected !== doc.hash) throw new Error('Instruction document hash mismatch');
}

function validateState(value: unknown): asserts value is InstructionState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid instruction registry schema');
  const state = value as InstructionState;
  if (state.schema !== FORMAT || !Number.isSafeInteger(state.rev) || state.rev < 0) throw new Error('Invalid instruction registry schema');
  if (Object.keys(state).some((key) => !['schema', 'rev', 'documents', 'snapshots', 'questions', 'consumed', 'analyses'].includes(key)))
    throw new Error('Unknown instruction registry fields');
  if (
    !Array.isArray(state.documents) ||
    !Array.isArray(state.snapshots) ||
    !Array.isArray(state.questions) ||
    !Array.isArray(state.consumed)
  )
    throw new Error('Invalid instruction registry schema');
  const versions = new Set<string>();
  const chains = new Map<string, number[]>();
  for (const doc of state.documents) {
    validateDocument(doc);
    const key = `${doc.id}\0${doc.version}`;
    if (versions.has(key)) throw new Error('Duplicate instruction document version');
    versions.add(key);
    const chain = chains.get(doc.id) ?? [];
    chain.push(doc.version);
    chains.set(doc.id, chain);
  }
  for (const chain of chains.values()) {
    chain.sort((left, right) => left - right);
    if (chain.some((version, index) => version !== index + 1)) throw new Error('Invalid instruction document version sequence');
  }
  const ids = new Set<string>();
  for (const snapshot of state.snapshots) {
    if (
      !validId(snapshot.id) ||
      !validId(snapshot.attempt) ||
      !validId(snapshot.project) ||
      !HASH.test(snapshot.orderHash) ||
      !HASH.test(snapshot.planHash)
    )
      throw new Error('Invalid instruction snapshot');
    if (snapshot.orderHash !== hash(snapshot.order) || snapshot.planHash !== hash(snapshot.plan))
      throw new Error('Instruction snapshot hash mismatch');
    if (ids.has(snapshot.id)) throw new Error('Duplicate instruction snapshot');
    ids.add(snapshot.id);
    for (const stage of snapshot.stages) {
      if (!validId(stage.id) || !Array.isArray(stage.activeDocs) || !Array.isArray(stage.rules))
        throw new Error('Invalid instruction stage snapshot');
      for (const doc of stage.activeDocs) validateDocument(doc);
      if (stage.projectionVersion !== undefined && stage.projectionVersion !== 2)
        throw new Error('Unsupported instruction projection version');
      if (
        stage.projectionVersion !== undefined ||
        stage.effectiveText !== undefined ||
        stage.availableDocs !== undefined ||
        stage.overriddenRules !== undefined
      ) {
        if (!Array.isArray(stage.availableDocs) || !Array.isArray(stage.overriddenRules) || typeof stage.effectiveText !== 'string')
          throw new Error('Incomplete instruction projection');
        for (const doc of stage.availableDocs) validateDocument(doc);
        // Historical snapshots keep their exact frozen text. Only a declared
        // algorithm version may be checked by the corresponding calculation.
        const expected =
          stage.projectionVersion === 2
            ? projectInstructions(stage.availableDocs, {
                project: snapshot.project,
                order: snapshot.order,
                plan: snapshot.plan,
                stages: [stage],
              }).stages[0]!
            : undefined;
        if (expected && canonical(expected) !== canonical(stage)) throw new Error('Instruction projection mismatch');
      }
      for (const rule of stage.rules) {
        if (!stage.activeDocs.some((doc) => doc.id === rule.doc && doc.version === rule.version))
          throw new Error('Instruction rule has no active document');
        validateRuleInput(rule, stage.activeDocs.find((doc) => doc.id === rule.doc)!.text);
      }
    }
  }
  const questions = new Set<string>();
  for (const question of state.questions) {
    if (question.mode !== undefined && question.mode !== 'formal' && question.mode !== 'disclosure')
      throw new Error('Invalid instruction question mode');
    if (!validId(question.id) || !ids.has(question.snapshot) || !['pending', 'allowed-once', 'follow-rule'].includes(question.status))
      throw new Error('Invalid instruction question');
    const snapshot = state.snapshots.find((candidate) => candidate.id === question.snapshot)!;
    const stage = snapshot.stages.find((candidate) => candidate.id === question.stage);
    if (
      !stage ||
      question.attempt !== snapshot.attempt ||
      !validId(question.actionId) ||
      !validId(question.scope) ||
      !HASH.test(question.effectHash) ||
      question.orderHash !== snapshot.orderHash ||
      question.planHash !== snapshot.planHash ||
      !Array.isArray(question.conflicts) ||
      !Array.isArray(question.affectedActions) ||
      !question.affectedActions.includes(question.actionId)
    )
      throw new Error('Invalid instruction question binding');
    for (const conflict of question.conflicts) {
      const doc = stage.activeDocs.find((candidate) => candidate.id === conflict.document?.id);
      if (
        !doc ||
        doc.version !== conflict.document.version ||
        doc.hash !== conflict.document.hash ||
        typeof conflict.quote !== 'string' ||
        !doc.text.includes(conflict.quote) ||
        !conflict.affectedActions.includes(question.actionId)
      )
        throw new Error('Invalid persisted instruction citation');
    }
    if (questions.has(question.id)) throw new Error('Duplicate instruction question');
    questions.add(question.id);
  }
  if (state.consumed.some((key) => typeof key !== 'string' || key.length > 1024)) throw new Error('Invalid consumed action key');
  if (new Set(state.consumed).size !== state.consumed.length) throw new Error('Duplicate consumed action key');
  if (state.analyses !== undefined && !Array.isArray(state.analyses)) throw new Error('Invalid instruction analysis receipts');
  const checkedKeys = new Set<string>();
  for (const receipt of state.analyses ?? []) {
    const action = receipt.action;
    const snapshot = state.snapshots.find((snapshot) => snapshot.id === action?.snapshot && snapshot.attempt === action.attempt);
    const stage = snapshot?.stages.find((stage) => stage.id === action.stage);
    if (
      !snapshot ||
      !stage ||
      !validId(action.actionId) ||
      !validId(action.scope) ||
      receipt.key !== actionKey(snapshot, action, hash(canonical(action.effect))) ||
      checkedKeys.has(receipt.key) ||
      receipt.analysis?.status !== 'checked' ||
      !receipt.checker?.model ||
      !receipt.checker.session ||
      !Number.isFinite(Date.parse(receipt.checker.checkedAt))
    )
      throw new Error('Invalid bound instruction analysis receipt');
    validateConflicts(receipt.analysis.conflicts, stage.activeDocs, action);
    checkedKeys.add(receipt.key);
  }
}

function actionKey(
  snapshot: InstructionSnapshot,
  action: InstructionAction,
  effectHash: string,
  mode: 'semantic' | 'formal' | 'disclosure' = 'semantic',
): string {
  return hash(
    canonical({
      attempt: action.attempt,
      snapshot: snapshot.id,
      orderHash: snapshot.orderHash,
      planHash: snapshot.planHash,
      stage: action.stage,
      actionId: action.actionId,
      scope: action.scope,
      effectHash,
      ...(mode !== 'semantic' ? { mode } : {}),
    }),
  );
}

function applicable(doc: InstructionDocument, project: string, stage: string): boolean {
  if (doc.level === 'global') return doc.owner === 'global';
  if (doc.owner !== project) return false;
  return doc.level === 'project' || (doc.level === 'stage' && doc.stage === stage);
}

/** Pure projection shared by preview and capture. It never writes or invokes an agent. */
export function projectInstructions(
  documents: InstructionDocument[],
  input: Omit<InstructionSnapshotRequest, 'attempt'>,
): InstructionProjection {
  if (!validId(input.project) || typeof input.order !== 'string' || typeof input.plan !== 'string')
    throw new Error('Invalid instruction projection request');
  if (!Array.isArray(input.stages) || !input.stages.length) throw new Error('Instruction projection requires stages');
  const stageIds = new Set<string>();
  const stages = input.stages.map((choice): InstructionStageProjection => {
    if (!validId(choice.id) || stageIds.has(choice.id)) throw new Error('Invalid or duplicate instruction stage');
    stageIds.add(choice.id);
    for (const list of [choice.enabled, choice.disabled]) {
      if (!Array.isArray(list) || list.some((item) => !validId(item)) || new Set(list).size !== list.length)
        throw new Error('Invalid instruction stage selection');
    }
    for (const list of [choice.tools, choice.skills]) {
      if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || item.length > 10000 || item.includes('\0')))
        throw new Error('Invalid requested tools or skills');
    }
    if (typeof choice.extra !== 'string' || choice.extra.length > MAX_TEXT) throw new Error('Invalid custom stage instruction');
    if (choice.base !== undefined && (typeof choice.base !== 'string' || choice.base.length > MAX_TEXT))
      throw new Error('Invalid base stage instruction');
    if (choice.enabled.some((id) => choice.disabled.includes(id))) throw new Error('Enabled and disabled instruction documents overlap');
    const eligible = documents.filter((doc) => applicable(doc, input.project, choice.id));
    for (const id of [...choice.enabled, ...choice.disabled])
      if (!eligible.some((doc) => doc.id === id)) throw new Error(`Unknown or inapplicable instruction document: ${id}`);
    const activeDocs = eligible
      .filter((doc) => (doc.defaultEnabled || choice.enabled.includes(doc.id)) && !choice.disabled.includes(doc.id))
      .map(clone);
    if (choice.base?.trim()) {
      const base: InstructionDocumentInput = {
        id: `base:${hash(canonical([input.project, choice.id, choice.base])).slice(0, 40)}`,
        level: 'stage',
        owner: input.project,
        stage: choice.id,
        defaultEnabled: true,
        text: choice.base,
        rules: [],
      };
      activeDocs.push({ ...base, defaultEnabled: true, version: 1, hash: documentHash(base), rules: [] });
    }
    if (choice.extra.trim()) {
      const extra: InstructionDocumentInput = {
        id: `custom:${hash(canonical([input.project, choice.id, choice.extra])).slice(0, 40)}`,
        level: 'stage',
        owner: input.project,
        stage: choice.id,
        defaultEnabled: true,
        text: choice.extra,
        rules: [],
      };
      activeDocs.push({ ...extra, defaultEnabled: true, version: 1, hash: documentHash(extra), rules: [] });
    }
    const grouped = new Map<string, InstructionRule[]>();
    for (const doc of activeDocs)
      for (const rule of doc.rules) {
        const key = JSON.stringify([rule.key, rule.scope]);
        grouped.set(key, [...(grouped.get(key) ?? []), rule]);
      }
    const rules = [...grouped.values()].flatMap(strongest);
    const overriddenRules = [...grouped.values()].flat().filter((rule) => !rules.includes(rule));
    // Remove only owner-annotated rule quotations from free text; emit the winning
    // quotations separately. Full originals and overridden rules remain in history.
    const body = activeDocs
      .map((doc) => {
        let prose = doc.text;
        for (const rule of doc.rules) {
          // Legacy ambiguous quotations remain readable and must not erase unrelated
          // prose. New saves require one unique fragment in the original document.
          if (doc.text.indexOf(rule.quote) === doc.text.lastIndexOf(rule.quote)) prose = prose.replace(rule.quote, '');
        }
        const selected = rules.filter((rule) => rule.doc === doc.id && rule.version === doc.version);
        return [
          `[${doc.level} ${doc.id} v${doc.version}]`,
          prose.trim(),
          ...selected.map((rule) => `[${rule.scope}/${rule.key}=${rule.value}] ${rule.quote}`),
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n\n');
    const effectiveText = body
      ? `Приоритет инструкций: stage > project > global. Совместимые правила всех уровней сохраняются.\n\n${body}`
      : '';
    return { ...clone(choice), projectionVersion: 2, activeDocs, rules, availableDocs: clone(eligible), overriddenRules, effectiveText };
  });
  const projection = { project: input.project, order: input.order, plan: input.plan, stages };
  return { ...projection, digest: hash(canonical(projection)) };
}

function validateConflicts(conflicts: InstructionConflict[], documents: InstructionDocument[], action: InstructionAction): void {
  if (!Array.isArray(conflicts)) throw new Error('Instruction analyzer returned invalid conflicts');
  for (const conflict of conflicts) {
    if (
      !conflict ||
      typeof conflict.reason !== 'string' ||
      !conflict.reason.trim() ||
      typeof conflict.quote !== 'string' ||
      !conflict.quote.trim()
    )
      throw new Error('Instruction analyzer returned incomplete conflict evidence');
    const doc = documents.find((candidate) => candidate.id === conflict.document?.id);
    if (!doc || doc.version !== conflict.document.version || doc.hash !== conflict.document.hash || !doc.text.includes(conflict.quote))
      throw new Error('Instruction analyzer citation is stale or invalid');
    if (!Array.isArray(conflict.affectedActions) || !conflict.affectedActions.includes(action.actionId))
      throw new Error('Instruction conflict is not scoped to the current action');
    if (conflict.affectedActions.some((id) => !validId(id))) throw new Error('Invalid affected instruction action');
  }
}
export function formalInstructionConflicts(stage: InstructionStageSnapshot, action: InstructionAction): InstructionConflict[] {
  const effect =
    action.effect && typeof action.effect === 'object' && !Array.isArray(action.effect) ? (action.effect as Record<string, unknown>) : {};
  const groups = new Map<string, InstructionRule[]>();
  for (const rule of stage.rules) {
    if (rule.scope !== action.scope) continue;
    const key = JSON.stringify([rule.key, rule.scope]);
    const group = groups.get(key) ?? [];
    group.push(rule);
    groups.set(key, group);
  }
  const conflicts: InstructionConflict[] = [];
  for (const rules of groups.values()) {
    const values = new Set(rules.map((rule) => rule.value));
    const value = effect[rules[0]!.key];
    if (value === undefined) continue;
    if (!['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value)))
      throw new Error(`Unsupported composite or null instruction fact: ${rules[0]!.key}`);
    if (values.size === 1 && String(value) === rules[0]!.value) continue;
    for (const rule of rules) {
      const doc = stage.activeDocs.find((candidate) => candidate.id === rule.doc && candidate.version === rule.version)!;
      conflicts.push({
        document: { id: doc.id, version: doc.version, hash: doc.hash },
        quote: rule.quote,
        reason:
          values.size > 1
            ? 'Conflicting rules at the same level affect this action.'
            : `Action value for ${rule.key} conflicts with the instruction.`,
        affectedActions: [action.actionId],
      });
    }
  }
  return conflicts;
}

export function createInstructionService(options: InstructionServiceOptions): InstructionService {
  if (!options.dataDir || !path.isAbsolute(options.dataDir)) throw new Error('Instruction dataDir must be an absolute path');
  const dir = path.join(options.dataDir, 'instructions');
  fs.mkdirSync(dir, { recursive: true });
  const dataFile = path.join(dir, 'v1.json');
  const markerFile = path.join(dir, '.initialized');
  const lock: MemoryWriterLock = acquireMemoryWriterLock(path.join(dir, 'owner.sqlite'));
  let state: InstructionState;
  try {
    const hasData = fs.existsSync(dataFile);
    const initialized = fs.existsSync(markerFile);
    if (!hasData && initialized) throw new Error('Initialized instruction registry snapshot is missing');
    if (hasData && !initialized) throw new Error('Instruction registry initialization marker is missing');
    if (hasData) {
      const marker: unknown = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Error('Instruction registry marker is corrupt');
      const record = marker as Record<string, unknown>;
      if (
        record.schema !== FORMAT ||
        record.initialized !== true ||
        Object.keys(record).some((key) => !['schema', 'initialized'].includes(key))
      )
        throw new Error('Instruction registry marker is corrupt');
      const parsed: unknown = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      validateState(parsed);
      state = parsed;
    } else {
      state = { schema: FORMAT, rev: 0, documents: [], snapshots: [], questions: [], consumed: [] };
      validateState(state);
      writeDurable(markerFile, JSON.stringify({ schema: FORMAT, initialized: true }));
      writeDurable(dataFile, JSON.stringify(state, null, 2) + '\n');
    }
  } catch (error) {
    lock.close();
    throw new Error('Instruction registry is corrupt or unavailable; execution is blocked', { cause: error });
  }

  let closed = false;
  const transact = (expected: number, mutate: (next: InstructionState) => void): number => {
    if (closed) throw new Error('Instruction service is closed');
    if (expected !== state.rev) throw new Error(`Instruction revision conflict: expected ${state.rev}, received ${expected}`);
    const next = clone(state);
    mutate(next);
    next.rev = state.rev + 1;
    validateState(next);
    writeDurable(dataFile, JSON.stringify(next, null, 2) + '\n');
    state = next;
    return next.rev;
  };
  const currentDocs = () => {
    const latest = new Map<string, InstructionDocument>();
    for (const doc of state.documents) {
      const prior = latest.get(doc.id);
      if (!prior || prior.version < doc.version) latest.set(doc.id, doc);
    }
    return [...latest.values()];
  };
  const snapshotFor = (action: InstructionAction): InstructionSnapshot => {
    if (
      !validId(action.attempt) ||
      !validId(action.snapshot) ||
      !validId(action.stage) ||
      !validId(action.actionId) ||
      !validId(action.scope)
    )
      throw new Error('Invalid instruction action identity');
    const snapshot = state.snapshots.find((candidate) => candidate.id === action.snapshot && candidate.attempt === action.attempt);
    if (!snapshot) throw new Error('Instruction snapshot is unavailable or belongs to another attempt');
    if (!snapshot.stages.some((stage) => stage.id === action.stage)) throw new Error('Instruction stage is missing from snapshot');
    canonical(action.effect);
    return snapshot;
  };
  const evaluate = (
    inputAction: InstructionAction,
    mode: 'semantic' | 'formal' | 'disclosure' = 'semantic',
    recomputeFormal = false,
  ): InstructionEvaluation => {
    const revision = state.rev;
    const callerFingerprint = canonical(inputAction);
    const action = clone(inputAction);
    const actionFingerprint = canonical(action);
    if (callerFingerprint !== actionFingerprint) throw new Error('Instruction action could not be captured exactly');
    const snapshot = snapshotFor(action);
    const effectHash = hash(canonical(action.effect));
    const key = actionKey(snapshot, action, effectHash, mode);
    // Permission for one kind of check is not permission for another. Effect
    // consumption stays shared so changing the check mode cannot replay it.
    const effectKey = actionKey(snapshot, action, effectHash);
    const result = (gate: InstructionGate, pendingQuestion?: InstructionQuestion): InstructionEvaluation => ({
      gate,
      key,
      effectKey,
      revision,
      actionFingerprint: callerFingerprint,
      ...(pendingQuestion ? { pendingQuestion } : {}),
    });
    if (state.consumed.includes(effectKey)) return result({ state: 'denied', reason: 'action-already-consumed' });
    const prior = recomputeFormal ? undefined : state.questions.find((question) => question.id === key);
    if (prior?.status === 'pending') return result({ state: 'waiting', question: clone(prior) });
    if (prior?.status === 'follow-rule') return result({ state: 'denied', reason: 'owner-followed-rule' });
    if (prior?.status === 'allowed-once') return result({ state: 'ready' });
    const stage = snapshot.stages.find((candidate) => candidate.id === action.stage)!;
    const documents = clone(stage.activeDocs);
    let semanticConflicts: InstructionConflict[] = [];
    if (mode !== 'semantic') {
      if (!action.effect || typeof action.effect !== 'object' || Array.isArray(action.effect))
        return result({ state: 'unavailable', reason: 'structured-action-required' });
      const effect = action.effect;
      for (const doc of mode === 'formal' ? stage.activeDocs : []) {
        let prose = doc.text;
        for (const rule of doc.rules) {
          if (doc.text.indexOf(rule.quote) !== doc.text.lastIndexOf(rule.quote))
            return result({ state: 'unavailable', reason: 'ambiguous-structured-instruction-quote' });
          prose = prose.replace(rule.quote, '');
        }
        if (prose.trim()) return result({ state: 'unavailable', reason: `program-instruction-needs-content-review:${doc.id}` });
      }
      for (const rule of stage.rules) {
        if (rule.scope === action.scope && !Object.hasOwn(effect, rule.key)) {
          if (mode === 'formal') return result({ state: 'unavailable', reason: `program-instruction-unknown-effect-key:${rule.key}` });
          const doc = stage.activeDocs.find((doc) => doc.id === rule.doc && doc.version === rule.version)!;
          semanticConflicts.push({
            document: { id: doc.id, version: doc.version, hash: doc.hash },
            quote: rule.quote,
            reason: `Передача материалов не разрешена: условие ${rule.key} нельзя проверить по известным фактам.`,
            affectedActions: [action.actionId],
          });
        }
      }
      // The structurally complete formal operation needs no semantic receipt.
    } else {
      const receipt = state.analyses?.find((receipt) => receipt.key === key);
      if (!options.analyze && !receipt) return result({ state: 'unavailable', reason: 'strict-instruction-analyzer-unavailable' });
      try {
        const analysis = receipt
          ? clone(receipt.analysis)
          : clone(
              options.analyze!({
                snapshot: clone(snapshot),
                documents: clone(documents),
                order: snapshot.order,
                plan: snapshot.plan,
                action: clone(action),
                orderHash: snapshot.orderHash,
                planHash: snapshot.planHash,
                effectHash,
              }),
            );
        if (analysis.status === 'unavailable') return result({ state: 'unavailable', reason: analysis.reason });
        semanticConflicts = analysis.conflicts;
      } catch (error) {
        return result({ state: 'unavailable', reason: `strict-instruction-analysis-failed: ${(error as Error).message}` });
      }
    }
    if (state.rev !== revision) return result({ state: 'unavailable', reason: 'instruction-state-changed-during-analysis' });
    try {
      if (canonical(inputAction) !== callerFingerprint) {
        return result({ state: 'unavailable', reason: 'instruction-action-changed-during-analysis' });
      }
    } catch {
      return result({ state: 'unavailable', reason: 'instruction-action-changed-during-analysis' });
    }
    try {
      const conflicts = [...formalInstructionConflicts(stage, action), ...clone(semanticConflicts)];
      validateConflicts(conflicts, documents, action);
      if (!conflicts.length) return result({ state: 'ready' });
      const byKey = new Map(conflicts.map((conflict) => [canonical(conflict), conflict]));
      const unique = [...byKey.values()];
      const question: InstructionQuestion = {
        ...(mode !== 'semantic' ? { mode } : {}),
        id: key,
        attempt: action.attempt,
        snapshot: snapshot.id,
        stage: action.stage,
        actionId: action.actionId,
        scope: action.scope,
        effectHash,
        orderHash: snapshot.orderHash,
        planHash: snapshot.planHash,
        conflicts: unique,
        affectedActions: [...new Set(unique.flatMap((conflict) => conflict.affectedActions))],
        status: 'pending',
      };
      return result({ state: 'waiting', question: clone(question) }, question);
    } catch (error) {
      return result({ state: 'unavailable', reason: `invalid-instruction-analysis: ${(error as Error).message}` });
    }
  };

  const guarded = (
    action: InstructionAction,
    finalize: () => boolean,
    mode: 'semantic' | 'formal' | 'disclosure' = 'semantic',
  ): InstructionGate => {
    try {
      const evaluation = evaluate(action, mode);
      if (evaluation.gate.state !== 'ready' && evaluation.gate.state !== 'waiting') return evaluation.gate;
      let accepted: boolean;
      try {
        accepted = finalize();
      } catch (error) {
        return { state: 'unavailable', reason: `instruction-guard-failed: ${(error as Error).message}` };
      }
      if (!accepted) return { state: 'unavailable', reason: 'instruction-guard-rejected' };
      if (state.rev !== evaluation.revision) return { state: 'unavailable', reason: 'instruction-state-changed-before-commit' };
      if (canonical(action) !== evaluation.actionFingerprint)
        return { state: 'unavailable', reason: 'instruction-action-changed-before-commit' };
      if (evaluation.pendingQuestion) {
        transact(evaluation.revision, (next) => {
          if (next.questions.some((question) => question.id === evaluation.key)) throw new Error('Instruction question already exists');
          next.questions.push(clone(evaluation.pendingQuestion!));
        });
        return evaluation.gate;
      }
      if (evaluation.gate.state !== 'ready') return evaluation.gate;
      transact(evaluation.revision, (next) => {
        if (next.consumed.includes(evaluation.effectKey)) throw new Error('Instruction action authorization was already consumed');
        next.consumed.push(evaluation.effectKey);
      });
      return { state: 'ready' };
    } catch (error) {
      return { state: 'unavailable', reason: `instruction-guard-failed: ${(error as Error).message}` };
    }
  };

  return {
    get revision() {
      return state.rev;
    },
    listDocuments(project) {
      if (!validId(project)) throw new Error('Invalid instruction project');
      return clone(currentDocs().filter((doc) => doc.level === 'global' || doc.owner === project));
    },
    preview(input) {
      return projectInstructions(currentDocs(), input);
    },
    saveDocument(rev, input) {
      if (!validId(input.id) || !['global', 'project', 'stage'].includes(input.level) || !validId(input.owner))
        throw new Error('Invalid instruction document identity');
      if (input.level === 'global' && (input.owner !== 'global' || input.stage !== undefined))
        throw new Error('Invalid global instruction scope');
      if (input.level === 'project' && input.stage !== undefined) throw new Error('Invalid project instruction scope');
      if (input.level === 'stage' && !validId(input.stage)) throw new Error('Invalid stage instruction scope');
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > MAX_TEXT || !Array.isArray(input.rules))
        throw new Error('Invalid instruction document');
      for (const rule of input.rules) {
        validateRuleInput(rule, input.text);
        if (input.text.indexOf(rule.quote) !== input.text.lastIndexOf(rule.quote))
          throw new Error('Instruction rule quote is ambiguous; select a unique source fragment');
      }
      const prior = state.documents.find((doc) => doc.id === input.id);
      if (prior && (prior.owner !== input.owner || prior.level !== input.level || prior.stage !== input.stage))
        throw new Error('Instruction document identity and scope are immutable');
      const version = state.documents.filter((doc) => doc.id === input.id).reduce((max, doc) => Math.max(max, doc.version), 0) + 1;
      const rules = input.rules.map((rule) => ({ ...clone(rule), doc: input.id, version, level: input.level }));
      const document: InstructionDocument = {
        id: input.id,
        level: input.level,
        owner: input.owner,
        ...(input.stage ? { stage: input.stage } : {}),
        defaultEnabled: input.defaultEnabled ?? true,
        version,
        text: input.text,
        rules,
        hash: documentHash(input),
      };
      const committed = transact(rev, (next) => next.documents.push(document));
      return { rev: committed, document: clone(document) };
    },
    createSnapshot(rev, input) {
      if (!validId(input.attempt) || !input.order?.trim() || !input.plan?.trim()) throw new Error('Invalid instruction snapshot request');
      const projection = projectInstructions(currentDocs(), input);
      const snapshotId = randomBytes(18).toString('hex');
      const stages = projection.stages;
      const snapshot: InstructionSnapshot = {
        ...clone(input),
        id: snapshotId,
        orderHash: hash(input.order),
        planHash: hash(input.plan),
        stages,
        createdAt: new Date().toISOString(),
      };
      const committed = transact(rev, (next) => next.snapshots.push(snapshot));
      return { rev: committed, id: snapshot.id };
    },
    analysisInput(action) {
      const snapshot = snapshotFor(action);
      return clone({
        snapshot,
        documents: snapshot.stages.find((stage) => stage.id === action.stage)!.activeDocs,
        order: snapshot.order,
        plan: snapshot.plan,
        action,
        orderHash: snapshot.orderHash,
        planHash: snapshot.planHash,
        effectHash: hash(canonical(action.effect)),
      });
    },
    recordAnalysis(rev, action, analysis, checker) {
      const captured = clone(action);
      const snapshot = snapshotFor(captured);
      if (analysis.status !== 'checked') throw new Error('Only completed semantic analysis can be recorded');
      validateConflicts(analysis.conflicts, snapshot.stages.find((stage) => stage.id === captured.stage)!.activeDocs, captured);
      const key = actionKey(snapshot, captured, hash(canonical(captured.effect)));
      return transact(rev, (next) => {
        if (next.analyses?.some((receipt) => receipt.key === key)) throw new Error('Instruction analysis already recorded');
        (next.analyses ??= []).push({ action: captured, key, analysis: clone(analysis), checker: clone(checker) });
      });
    },
    questions(snapshot) {
      if (!state.snapshots.some((entry) => entry.id === snapshot)) throw new Error('Instruction snapshot not found');
      return { revision: state.rev, questions: clone(state.questions.filter((question) => question.snapshot === snapshot)) };
    },
    getSnapshot(id) {
      const found = state.snapshots.find((snapshot) => snapshot.id === id);
      if (!found) throw new Error('Instruction snapshot not found');
      return clone(found);
    },
    gate(action) {
      try {
        const evaluation = evaluate(action);
        if (evaluation.pendingQuestion) {
          transact(evaluation.revision, (next) => {
            if (next.questions.some((question) => question.id === evaluation.key)) throw new Error('Instruction question already exists');
            next.questions.push(clone(evaluation.pendingQuestion!));
          });
        }
        return evaluation.gate;
      } catch (error) {
        return { state: 'unavailable', reason: `instruction-gate-failed: ${(error as Error).message}` };
      }
    },
    guarded: (action, finalize) => guarded(action, finalize),
    guardedFormal: (action, finalize) => guarded(action, finalize, 'formal'),
    guardedDisclosure: (action, finalize) => guarded(action, finalize, 'disclosure'),
    gateDisclosure(action) {
      try {
        const evaluation = evaluate(action, 'disclosure');
        if (evaluation.pendingQuestion) transact(evaluation.revision, (next) => next.questions.push(clone(evaluation.pendingQuestion!)));
        return evaluation.gate;
      } catch (error) {
        return { state: 'unavailable', reason: `instruction-disclosure-gate-failed: ${(error as Error).message}` };
      }
    },
    peekFormal(action) {
      try {
        return evaluate(action, 'formal', true).gate;
      } catch (error) {
        return { state: 'unavailable', reason: `instruction-formal-gate-failed: ${(error as Error).message}` };
      }
    },
    gateFormal(action) {
      try {
        const evaluation = evaluate(action, 'formal');
        if (evaluation.pendingQuestion) transact(evaluation.revision, (next) => next.questions.push(clone(evaluation.pendingQuestion!)));
        return evaluation.gate;
      } catch (error) {
        return { state: 'unavailable', reason: `instruction-formal-gate-failed: ${(error as Error).message}` };
      }
    },
    answer(rev, questionId, allowOnce) {
      if (!validId(questionId) || typeof allowOnce !== 'boolean') throw new Error('Invalid instruction answer');
      return transact(rev, (next) => {
        const question = next.questions.find((candidate) => candidate.id === questionId);
        if (!question || question.status !== 'pending') throw new Error('Instruction question is missing or already answered');
        question.status = allowOnce ? 'allowed-once' : 'follow-rule';
      });
    },
    consume(action) {
      const evaluation = evaluate(action);
      if (evaluation.gate.state !== 'ready') throw new Error(`Instruction action is not ready: ${evaluation.gate.state}`);
      try {
        if (canonical(action) !== evaluation.actionFingerprint) throw new Error('Instruction action changed before consume');
      } catch (error) {
        throw new Error('Instruction action changed before consume', { cause: error });
      }
      return transact(evaluation.revision, (next) => {
        if (next.consumed.includes(evaluation.effectKey)) throw new Error('Instruction action authorization was already consumed');
        next.consumed.push(evaluation.effectKey);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      lock.close();
    },
  };
}
