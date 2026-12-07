import type { BackgroundPage } from '../model/background.js';
import { canonicalStreamKey } from '../background/import.js';

export type Scope = Readonly<{ projectId: string; sourceId: string; accountId: string; streamId: string }>;
export type Target = Readonly<{ scope: Scope; id: string }>;
export type Proof = Readonly<{ target: Target; kind: 'source-reference' | 'thread-hint'; evidenceId: string }>;
export type Kind = 'vacancy' | 'application' | 'recruiter-message' | 'mail';
export type Facts = Readonly<{
  kind: Kind;
  direction?: 'incoming' | 'outgoing' | 'unknown';
  url?: string | null;
  title?: string | null;
  company?: string | null;
  contact?: string | null;
  updatedAt?: string | null;
  confirmed: readonly Proof[];
  candidates: readonly Proof[];
}>;
export type Event = Readonly<{
  scope: Scope;
  record: Pick<BackgroundPage['records'][number], 'id' | 'version'> & { value: Facts };
}>;
export type Rule = Readonly<{ id: string; kind: Kind; category: string; status?: string; nextStep?: string }>;
export type Manual = Readonly<{ seq: number; event: Target; version: string; reason: string }> &
  ({ action: 'link'; target: Target } | { action: 'unlink' });
export type Input = Readonly<{
  projectId: string;
  events: readonly Event[];
  ruleVersion: string;
  rules: readonly Rule[];
  manual: readonly Manual[];
}>;

export type Decision = Readonly<{
  event: Event;
  version: string;
  kind: Kind;
  direction: 'incoming' | 'outgoing' | 'unknown' | null;
  category: string | null;
  status: string | null;
  nextStep: string | null;
  ruleId: string | null;
  ruleVersion: string | null;
  classificationReason: string;
  linkReason: 'vacancy' | 'source' | 'manual' | 'manual-unlink' | 'ambiguous' | 'unresolved' | 'unlinked';
  linkedTo: Target | null;
  evidence: readonly Proof[];
  candidates: readonly Proof[];
  manual: Readonly<{ seq: number; reason: string }> | null;
}>;

export type Message = Readonly<{
  event: Event;
  version: string;
  direction: 'incoming' | 'outgoing' | 'unknown';
  updatedAt: string | null;
  evidence: readonly Proof[];
}>;

export type JobCard = Readonly<{
  target: Target;
  version: string;
  url: string | null;
  title: string | null;
  company: string | null;
  contact: string | null;
  updatedAt: string | null;
  status: string | null;
  nextStep: string | null;
  classificationReason: string;
  messages: readonly Message[];
}>;

export type JobQueueProjection = Readonly<{ cards: readonly JobCard[]; decisions: readonly Decision[] }>;

type Indexed = { event: Event; eventKey: string; facts: NormalizedFacts; factKey: string };
type NormalizedFacts = {
  kind: Kind;
  direction?: 'incoming' | 'outgoing' | 'unknown';
  url: string | null;
  title: string | null;
  company: string | null;
  contact: string | null;
  updatedAt: string | null;
  confirmed: Proof[];
  candidates: Proof[];
};
type NormalizedManual = { command: Manual; eventKey: string; targetKey: string | null; commandKey: string };

const kinds = new Set<Kind>(['vacancy', 'application', 'recruiter-message', 'mail']);
const directions = new Set(['incoming', 'outgoing', 'unknown']);
const proofKinds = new Set(['source-reference', 'thread-hint']);

function lexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string or null`);
  return value;
}

function scopeKey(scope: Scope, projectId: string, label: string): string {
  if (!scope || typeof scope !== 'object') throw new TypeError(`${label} scope is required`);
  const project = requiredString(scope.projectId, `${label} projectId`);
  const source = requiredString(scope.sourceId, `${label} sourceId`);
  const account = requiredString(scope.accountId, `${label} accountId`);
  const stream = requiredString(scope.streamId, `${label} streamId`);
  if (project !== projectId) throw new TypeError(`${label} belongs to a different project`);
  return canonicalStreamKey(project, source, account, stream);
}

function targetKey(target: Target, projectId: string, label: string): string {
  if (!target || typeof target !== 'object') throw new TypeError(`${label} target is required`);
  const stream = scopeKey(target.scope, projectId, label);
  const id = requiredString(target.id, `${label} id`);
  return JSON.stringify([stream, id]);
}

function eventKey(scope: Scope, id: string, projectId: string, label: string): string {
  return JSON.stringify([scopeKey(scope, projectId, label), requiredString(id, `${label} id`)]);
}

function validDate(value: string | null): string | null {
  if (value === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new TypeError('updatedAt must be a canonical UTC timestamp with milliseconds');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError('updatedAt must be a calendar-valid canonical UTC timestamp');
  }
  return value;
}

function normalizeProof(proof: Proof, projectId: string, label: string): Proof {
  if (!proof || typeof proof !== 'object') throw new TypeError(`${label} proof is required`);
  if (!proofKinds.has(proof.kind)) throw new TypeError(`${label} proof kind is invalid`);
  const evidenceId = requiredString(proof.evidenceId, `${label} evidenceId`);
  targetKey(proof.target, projectId, label);
  return {
    target: { scope: { ...proof.target.scope }, id: proof.target.id },
    kind: proof.kind,
    evidenceId,
  };
}

function proofKey(proof: Proof, projectId: string): string {
  return JSON.stringify([targetKey(proof.target, projectId, 'Proof'), proof.kind, proof.evidenceId]);
}

function normalizeProofs(value: readonly Proof[], projectId: string, label: string, confirmed: boolean): Proof[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  const byKey = new Map<string, Proof>();
  for (const raw of value) {
    const proof = normalizeProof(raw, projectId, label);
    if (confirmed && proof.kind !== 'source-reference') {
      throw new TypeError('Confirmed links must use source-reference evidence');
    }
    byKey.set(proofKey(proof, projectId), proof);
  }
  return [...byKey.entries()].sort(([left], [right]) => lexical(left, right)).map(([, proof]) => proof);
}

function normalizeFacts(value: Facts, projectId: string): NormalizedFacts {
  if (!value || typeof value !== 'object' || !kinds.has(value.kind)) throw new TypeError('Event kind is invalid');
  if (value.direction !== undefined && !directions.has(value.direction)) throw new TypeError('Event direction is invalid');
  if (value.kind === 'vacancy' && value.direction !== undefined) throw new TypeError('Vacancies do not have a message direction');
  return {
    kind: value.kind,
    direction: value.kind === 'vacancy' ? undefined : (value.direction ?? 'unknown'),
    url: optionalString(value.url, 'url'),
    title: optionalString(value.title, 'title'),
    company: optionalString(value.company, 'company'),
    contact: optionalString(value.contact, 'contact'),
    updatedAt: validDate(optionalString(value.updatedAt, 'updatedAt')),
    confirmed: normalizeProofs(value.confirmed, projectId, 'confirmed', true),
    candidates: normalizeProofs(value.candidates, projectId, 'candidates', false),
  };
}

function normalizedFactsKey(facts: NormalizedFacts): string {
  return JSON.stringify([
    facts.kind,
    facts.direction ?? null,
    facts.url,
    facts.title,
    facts.company,
    facts.contact,
    facts.updatedAt,
    facts.confirmed.map((proof) => [
      proof.target.scope.projectId,
      proof.target.scope.sourceId,
      proof.target.scope.accountId,
      proof.target.scope.streamId,
      proof.target.id,
      proof.kind,
      proof.evidenceId,
    ]),
    facts.candidates.map((proof) => [
      proof.target.scope.projectId,
      proof.target.scope.sourceId,
      proof.target.scope.accountId,
      proof.target.scope.streamId,
      proof.target.id,
      proof.kind,
      proof.evidenceId,
    ]),
  ]);
}

function normalizeEvent(event: Event, projectId: string): Indexed {
  if (!event || typeof event !== 'object' || !event.record || typeof event.record !== 'object')
    throw new TypeError('Event record is required');
  const key = eventKey(event.scope, event.record.id, projectId, 'Event');
  const version = requiredString(event.record.version, 'Event version');
  const facts = normalizeFacts(event.record.value, projectId);
  const normalized: Event = {
    scope: { ...event.scope },
    record: { id: event.record.id, version, value: facts },
  };
  return { event: normalized, eventKey: key, facts, factKey: normalizedFactsKey(facts) };
}

function normalizeManual(command: Manual, projectId: string): NormalizedManual {
  if (!command || typeof command !== 'object' || !Number.isSafeInteger(command.seq) || command.seq <= 0) {
    throw new TypeError('Manual sequence must be a positive safe integer');
  }
  const eventIdentity = targetKey(command.event, projectId, 'Manual event');
  const version = requiredString(command.version, 'Manual version');
  const reason = requiredString(command.reason, 'Manual reason');
  let target: string | null = null;
  if (command.action === 'link') target = targetKey(command.target, projectId, 'Manual link');
  else if (command.action !== 'unlink') throw new TypeError('Manual action is invalid');
  const commandKey = JSON.stringify([command.seq, eventIdentity, version, command.action, target, reason]);
  return { command, eventKey: eventIdentity, targetKey: target, commandKey };
}

function compareTargets(left: Target, right: Target): number {
  return lexical(targetKey(left, left.scope.projectId, 'Target'), targetKey(right, right.scope.projectId, 'Target'));
}

function maxTimestamp(values: readonly (string | null)[]): string | null {
  let latest: string | null = null;
  for (const value of values) if (value !== null && (latest === null || lexical(value, latest) > 0)) latest = value;
  return latest;
}

export function projectJobQueue(input: Input): JobQueueProjection {
  if (!input || typeof input !== 'object') throw new TypeError('Input is required');
  const projectId = requiredString(input.projectId, 'projectId');
  const ruleVersion = requiredString(input.ruleVersion, 'ruleVersion');
  if (!Array.isArray(input.events) || !Array.isArray(input.rules) || !Array.isArray(input.manual)) {
    throw new TypeError('Events, rules, and manual decisions must be arrays');
  }

  const rules = new Map<string, Rule>();
  for (const rule of input.rules) {
    if (!rule || typeof rule !== 'object') throw new TypeError('Rule is required');
    const id = requiredString(rule.id, 'Rule id');
    if (rules.has(id)) throw new TypeError(`Duplicate rule id: ${id}`);
    if (!kinds.has(rule.kind)) throw new TypeError(`Rule kind is invalid: ${id}`);
    requiredString(rule.category, 'Rule category');
    if (rule.status !== undefined) optionalString(rule.status, 'Rule status');
    if (rule.nextStep !== undefined) optionalString(rule.nextStep, 'Rule nextStep');
    rules.set(id, rule);
  }

  const byEvent = new Map<string, Indexed>();
  for (const event of input.events) {
    const normalized = normalizeEvent(event, projectId);
    const existing = byEvent.get(normalized.eventKey);
    if (existing) {
      if (existing.event.record.version !== normalized.event.record.version) {
        throw new TypeError('Logical event has multiple versions in one projection');
      }
      if (existing.factKey !== normalized.factKey) throw new TypeError('Conflicting facts for an event version');
      continue;
    }
    byEvent.set(normalized.eventKey, normalized);
  }

  const events = [...byEvent.values()].sort((left, right) => lexical(left.eventKey, right.eventKey));
  const currentByKey = new Map(events.map((item) => [item.eventKey, item]));
  const vacanciesByTarget = new Map<string, Indexed>();
  for (const item of events) {
    if (item.facts.kind !== 'vacancy') continue;
    const target: Target = { scope: item.event.scope, id: item.event.record.id };
    vacanciesByTarget.set(targetKey(target, projectId, 'Vacancy'), item);
  }
  for (const item of events) {
    for (const proof of [...item.facts.confirmed, ...item.facts.candidates]) {
      const key = targetKey(proof.target, projectId, 'Evidence');
      const existing = currentByKey.get(key);
      if (existing && existing.facts.kind !== 'vacancy') {
        throw new TypeError('Evidence target resolves to a non-vacancy event');
      }
    }
  }

  const manualBySeq = new Map<number, NormalizedManual>();
  for (const raw of input.manual) {
    const command = normalizeManual(raw, projectId);
    const prior = manualBySeq.get(command.command.seq);
    if (prior && prior.commandKey !== command.commandKey) throw new TypeError('Conflicting manual commands share a sequence');
    manualBySeq.set(command.command.seq, command);
  }
  const manualByEvent = new Map<string, NormalizedManual[]>();
  for (const command of [...manualBySeq.values()].sort((left, right) => left.command.seq - right.command.seq)) {
    const eventItem = currentByKey.get(command.eventKey);
    if (eventItem && eventItem.event.record.version === command.command.version && command.targetKey !== null) {
      const target = command.command.action === 'link' ? command.command.target : null;
      const targetItem = target ? vacanciesByTarget.get(command.targetKey) : undefined;
      if (!targetItem) throw new TypeError('Current manual link target must be an existing vacancy');
    }
    const list = manualByEvent.get(command.eventKey) ?? [];
    list.push(command);
    manualByEvent.set(command.eventKey, list);
  }

  const decisions = events.map((item): Decision => {
    const fact = item.facts;
    const rule = [...rules.values()].find((candidate) => candidate.kind === fact.kind);
    const category = rule?.category ?? null;
    const status = rule?.status ?? null;
    const nextStep = rule?.nextStep ?? null;
    const classificationReason = rule ? `rule:${rule.id}` : 'no-rule';
    const targetProofs = fact.confirmed;
    const uniqueConfirmedTargets = new Map<string, Proof[]>();
    for (const proof of targetProofs) {
      const key = targetKey(proof.target, projectId, 'Confirmed link');
      const list = uniqueConfirmedTargets.get(key) ?? [];
      list.push(proof);
      uniqueConfirmedTargets.set(key, list);
    }
    const unresolvedTargets = [...uniqueConfirmedTargets.keys()].filter((key) => !vacanciesByTarget.has(key));
    const candidateProofs = [...fact.candidates];
    const choices = [...uniqueConfirmedTargets.values()]
      .flat()
      .sort((left, right) => lexical(proofKey(left, projectId), proofKey(right, projectId)));
    let linkedTo: Target | null = null;
    let linkReason: Decision['linkReason'] = 'unlinked';
    let appliedManual: NormalizedManual | undefined;

    const matchingManual = manualByEvent.get(item.eventKey)?.filter((entry) => entry.command.version === item.event.record.version) ?? [];
    if (matchingManual.length) {
      appliedManual = matchingManual[matchingManual.length - 1];
      if (appliedManual.command.action === 'link') {
        linkedTo = appliedManual.command.target;
        linkReason = 'manual';
      } else {
        linkReason = 'manual-unlink';
      }
    } else if (fact.kind === 'vacancy') {
      linkedTo = { scope: item.event.scope, id: item.event.record.id };
      linkReason = 'vacancy';
    } else if (uniqueConfirmedTargets.size > 1) {
      linkReason = 'ambiguous';
      candidateProofs.push(...choices);
    } else if (unresolvedTargets.length === 1) {
      linkReason = 'unresolved';
      candidateProofs.push(...choices);
    } else if (uniqueConfirmedTargets.size === 1) {
      const [key, proofs] = [...uniqueConfirmedTargets.entries()][0]!;
      const target = proofs[0]!.target;
      if (vacanciesByTarget.has(key)) {
        linkedTo = target;
        linkReason = 'source';
      }
    }

    const normalizedCandidates = normalizeProofs(candidateProofs, projectId, 'Output candidates', false);
    return {
      event: item.event,
      version: item.event.record.version,
      kind: fact.kind,
      direction: fact.direction ?? null,
      category,
      status,
      nextStep,
      ruleId: rule?.id ?? null,
      ruleVersion: rule ? ruleVersion : null,
      classificationReason,
      linkReason,
      linkedTo,
      evidence: fact.confirmed,
      candidates: normalizedCandidates,
      manual: appliedManual ? { seq: appliedManual.command.seq, reason: appliedManual.command.reason } : null,
    };
  });

  const decisionsByEvent = new Map(
    decisions.map((decision) => [eventKey(decision.event.scope, decision.event.record.id, projectId, 'Decision'), decision]),
  );
  const cards = events
    .filter((item) => item.facts.kind === 'vacancy')
    .map((item): JobCard => {
      const ownDecision = decisionsByEvent.get(item.eventKey)!;
      const target: Target = { scope: item.event.scope, id: item.event.record.id };
      const cardKey = targetKey(target, projectId, 'Card');
      const linked = decisions.filter(
        (decision) => decision.linkedTo !== null && targetKey(decision.linkedTo, projectId, 'Linked target') === cardKey,
      );
      const messages = linked
        .filter((decision) => decision.kind === 'recruiter-message' || decision.kind === 'mail')
        .map((decision): Message => ({
          event: decision.event,
          version: decision.version,
          direction: decision.direction ?? 'unknown',
          updatedAt: decision.event.record.value.updatedAt ?? null,
          evidence: decision.evidence,
        }))
        .sort((left, right) => {
          const time = lexical(left.updatedAt ?? '', right.updatedAt ?? '');
          if (time !== 0) return time;
          const leftKey = eventKey(left.event.scope, left.event.record.id, projectId, 'Message');
          const rightKey = eventKey(right.event.scope, right.event.record.id, projectId, 'Message');
          return lexical(leftKey, rightKey) || lexical(left.version, right.version);
        });
      const updatedAt = maxTimestamp([item.facts.updatedAt, ...linked.map((decision) => decision.event.record.value.updatedAt ?? null)]);
      return {
        target,
        version: item.event.record.version,
        url: item.facts.url,
        title: item.facts.title,
        company: item.facts.company,
        contact: item.facts.contact,
        updatedAt,
        status: ownDecision.status,
        nextStep: ownDecision.nextStep,
        classificationReason: ownDecision.classificationReason,
        messages,
      };
    })
    .sort((left, right) => compareTargets(left.target, right.target));

  return { cards, decisions };
}
