import type { ParsedSiteScript, SiteScript, SiteScriptIssue, SiteScriptRoute, SiteScriptStep } from '../model/site-script.js';

const MAX_SOURCE_LENGTH = 65_536;
const MAX_ROUTES = 16;
const MAX_STEPS = 64;
const IDENTIFIER = /^[a-z][a-z0-9-]{0,63}$/;
const RESERVED_IDENTIFIERS = new Set(['constructor', 'prototype']);
const ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const HALT_REASONS = new Set(['login', 'otp', 'captcha', 'drift', 'unsupported']);

type Problem = { code: SiteScriptIssue; path: string };
type DataflowState = { observed: boolean; checked: boolean; extracted: boolean };
type RecordValue = Record<string, unknown>;

const problem = (code: SiteScriptIssue, path: string): Problem => ({ code, path });

const isRecord = (value: unknown): value is RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value);

const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && IDENTIFIER.test(value) && !RESERVED_IDENTIFIERS.has(value);

const hasExactKeys = (value: RecordValue, keys: readonly string[], path: string): Problem | null => {
  if (Object.keys(value).some((key) => !keys.includes(key))) return problem('SHAPE', path);
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) return problem('SHAPE', `${path}.${key}`);
  }
  return null;
};

const isOrigin = (value: string): boolean => {
  if (!value.startsWith('https://')) return false;
  const hostname = value.slice('https://'.length);
  if (hostname.length > 253 || hostname.length === 0) return false;

  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  if (labels.some((label) => label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    return false;
  }
  const suffix = labels.at(-1)!;
  if (!/^[a-z]+$/.test(suffix) || ['localhost', 'local', 'internal'].includes(suffix)) return false;

  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
};

const isRoutePath = (value: string): boolean => value.length <= 512 && /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(value);

const shapeStep = (value: unknown, path: string): Problem | null => {
  if (!isRecord(value) || typeof value.kind !== 'string') return problem('SHAPE', path);

  let keys: readonly string[];
  switch (value.kind) {
    case 'request':
    case 'navigate':
      keys = ['kind', 'route', 'next'];
      break;
    case 'extract':
      keys = ['kind', 'field', 'next'];
      break;
    case 'fill':
      keys = ['kind', 'field', 'param', 'next'];
      break;
    case 'assert':
      keys = ['kind', 'check', 'next'];
      break;
    case 'branch':
      keys = ['kind', 'check', 'yes', 'no'];
      break;
    case 'next':
      keys = ['kind', 'cursor'];
      break;
    case 'submit':
      keys = ['kind', 'route'];
      break;
    case 'done':
      keys = ['kind'];
      break;
    case 'halt':
      keys = ['kind', 'reason'];
      break;
    default:
      return problem('SHAPE', `${path}.kind`);
  }

  const keyProblem = hasExactKeys(value, keys, path);
  if (keyProblem) return keyProblem;

  for (const name of ['route', 'field', 'param', 'check', 'cursor'] as const) {
    if (Object.hasOwn(value, name) && !isIdentifier(value[name])) return problem('SHAPE', `${path}.${name}`);
  }

  if (Object.hasOwn(value, 'next') && !Number.isSafeInteger(value.next)) {
    return problem('GRAPH', `${path}.next`);
  }
  if (Object.hasOwn(value, 'yes') && !Number.isSafeInteger(value.yes)) {
    return problem('GRAPH', `${path}.yes`);
  }
  if (Object.hasOwn(value, 'no') && !Number.isSafeInteger(value.no)) {
    return problem('GRAPH', `${path}.no`);
  }
  if (value.kind === 'halt' && (typeof value.reason !== 'string' || !HALT_REASONS.has(value.reason))) {
    return problem('SHAPE', `${path}.reason`);
  }

  return null;
};

const shapeScript = (value: unknown): Problem | null => {
  if (!isRecord(value)) return problem('SHAPE', '$');
  const keyProblem = hasExactKeys(value, ['version', 'operation', 'access', 'capability', 'routes', 'steps'], '$');
  if (keyProblem) return keyProblem;

  if (value.version !== 1) return problem('SHAPE', '$.version');
  if (!isIdentifier(value.operation)) return problem('SHAPE', '$.operation');
  if (value.access !== 'read' && value.access !== 'write') return problem('SHAPE', '$.access');
  if (
    typeof value.capability !== 'string' ||
    !isIdentifier(value.capability.slice('site.'.length)) ||
    !value.capability.startsWith('site.')
  ) {
    return problem('SHAPE', '$.capability');
  }
  if (!Array.isArray(value.routes)) return problem('SHAPE', '$.routes');
  if (value.routes.length < 1 || value.routes.length > MAX_ROUTES) return problem('LIMIT', '$.routes');
  if (!Array.isArray(value.steps)) return problem('SHAPE', '$.steps');
  if (value.steps.length < 1 || value.steps.length > MAX_STEPS) return problem('LIMIT', '$.steps');

  for (let index = 0; index < value.routes.length; index += 1) {
    const path = `$.routes[${index}]`;
    const route = value.routes[index];
    if (!isRecord(route)) return problem('SHAPE', path);
    const routeKeys = hasExactKeys(route, ['id', 'origin', 'path', 'method', 'effect'], path);
    if (routeKeys) return routeKeys;
    if (!isIdentifier(route.id)) return problem('ROUTE', `${path}.id`);
    if (typeof route.origin !== 'string' || !isOrigin(route.origin)) return problem('ROUTE', `${path}.origin`);
    if (typeof route.path !== 'string' || !isRoutePath(route.path)) return problem('ROUTE', `${path}.path`);
    if (typeof route.method !== 'string' || !ROUTE_METHODS.has(route.method)) return problem('ROUTE', `${path}.method`);
    if (route.effect !== 'read' && route.effect !== 'write') return problem('ROUTE', `${path}.effect`);
  }

  for (let index = 0; index < value.steps.length; index += 1) {
    const stepProblem = shapeStep(value.steps[index], `$.steps[${index}]`);
    if (stepProblem) return stepProblem;
  }

  return null;
};

const validateRoutesAndEffects = (script: SiteScript): Problem | null => {
  const routesById = new Map<string, SiteScriptRoute>();
  const endpointKeys = new Set<string>();

  for (let index = 0; index < script.routes.length; index += 1) {
    const route = script.routes[index];
    const path = `$.routes[${index}]`;
    if (routesById.has(route.id)) return problem('ROUTE', `${path}.id`);
    routesById.set(route.id, route);

    const endpoint = `${route.origin}\n${route.path}\n${route.method}`;
    if (endpointKeys.has(endpoint)) return problem('ROUTE', path);
    endpointKeys.add(endpoint);

    if (route.effect === 'read' && route.method !== 'GET') return problem('EFFECT', `${path}.method`);
    if (route.effect === 'write' && script.access !== 'write') return problem('EFFECT', `${path}.effect`);
  }

  if (script.access === 'read') {
    if (script.capability !== 'site.read') return problem('EFFECT', '$.capability');
  } else if (script.capability !== `site.${script.operation}` || script.operation === 'read') {
    return problem('EFFECT', '$.capability');
  }

  const usedRoutes = new Set<string>();
  let writeRouteCount = 0;
  let submitCount = 0;

  for (let index = 0; index < script.routes.length; index += 1) {
    if (script.routes[index].effect === 'write') writeRouteCount += 1;
  }

  for (let index = 0; index < script.steps.length; index += 1) {
    const step = script.steps[index];
    const path = `$.steps[${index}]`;
    if (script.access === 'read' && step.kind === 'fill') return problem('EFFECT', path);
    if (step.kind !== 'request' && step.kind !== 'navigate' && step.kind !== 'submit') continue;

    const route = routesById.get(step.route);
    if (!route) return problem('ROUTE', `${path}.route`);
    usedRoutes.add(step.route);
    if (step.kind === 'submit') {
      submitCount += 1;
      if (script.access !== 'write' || route.effect !== 'write') return problem('EFFECT', `${path}.route`);
    } else if (route.effect !== 'read' || route.method !== 'GET') {
      return problem('EFFECT', `${path}.route`);
    }
    if (script.access === 'read' && route.effect === 'write') return problem('EFFECT', `${path}.route`);
  }

  for (let index = 0; index < script.routes.length; index += 1) {
    if (!usedRoutes.has(script.routes[index].id)) return problem('ROUTE', `$.routes[${index}].id`);
  }

  if (script.access === 'read' && (writeRouteCount > 0 || submitCount > 0)) {
    return problem('EFFECT', '$.access');
  }
  if (script.access === 'write' && (writeRouteCount === 0 || submitCount === 0)) {
    return problem('EFFECT', '$.access');
  }

  return null;
};

const targets = (step: SiteScriptStep): number[] => {
  switch (step.kind) {
    case 'request':
    case 'navigate':
    case 'extract':
    case 'fill':
    case 'assert':
      return [step.next];
    case 'branch':
      return [step.yes, step.no];
    case 'next':
    case 'submit':
    case 'done':
    case 'halt':
      return [];
  }
};

const mergeState = (current: DataflowState | null, incoming: DataflowState): DataflowState => {
  if (current === null) return { ...incoming };
  return {
    observed: current.observed && incoming.observed,
    checked: current.checked && incoming.checked,
    extracted: current.extracted && incoming.extracted,
  };
};

const validateGraph = (script: SiteScript): Problem | null => {
  const count = script.steps.length;
  const reachable = Array.from({ length: count }, () => false);
  reachable[0] = true;

  for (let index = 0; index < count; index += 1) {
    const step = script.steps[index];
    const destinations = targets(step);
    if (step.kind === 'branch' && step.yes === step.no) return problem('GRAPH', `$.steps[${index}].no`);
    for (const destination of destinations) {
      if (destination <= index || destination >= count) {
        const field = step.kind === 'branch' ? (destination === step.yes ? 'yes' : 'no') : 'next';
        return problem('GRAPH', `$.steps[${index}].${field}`);
      }
      if (reachable[index]) reachable[destination] = true;
    }
  }

  for (let index = 0; index < count; index += 1) {
    if (!reachable[index]) return problem('GRAPH', `$.steps[${index}]`);
  }

  const incoming: Array<DataflowState | null> = Array.from({ length: count }, () => null);
  incoming[0] = { observed: false, checked: false, extracted: false };
  let successfulTerminal = false;

  for (let index = 0; index < count; index += 1) {
    const step = script.steps[index];
    const state = incoming[index];
    if (state === null) return problem('GRAPH', `$.steps[${index}]`);

    let outgoing = { ...state };
    switch (step.kind) {
      case 'request':
      case 'navigate':
        outgoing = { observed: true, checked: false, extracted: false };
        break;
      case 'assert':
        if (!state.observed) return problem('GRAPH', `$.steps[${index}]`);
        outgoing.checked = true;
        break;
      case 'branch':
        if (!state.observed) return problem('GRAPH', `$.steps[${index}]`);
        break;
      case 'extract':
      case 'fill':
        if (!state.checked) return problem('GRAPH', `$.steps[${index}]`);
        if (step.kind === 'extract') outgoing.extracted = true;
        break;
      case 'done':
        if (script.access !== 'read' || !state.checked) return problem('GRAPH', `$.steps[${index}]`);
        successfulTerminal = true;
        break;
      case 'next':
        if (script.access !== 'read' || !state.checked || !state.extracted) {
          return problem('GRAPH', `$.steps[${index}]`);
        }
        successfulTerminal = true;
        break;
      case 'submit':
        if (script.access !== 'write' || !state.checked) return problem('GRAPH', `$.steps[${index}]`);
        successfulTerminal = true;
        break;
      case 'halt':
        break;
    }

    for (const destination of targets(step)) {
      incoming[destination] = mergeState(incoming[destination], outgoing);
    }
  }

  if (!successfulTerminal) return problem('GRAPH', '$.steps');
  return null;
};

const isCanonicalSource = (source: string, value: unknown): boolean => {
  const normalized = source.replaceAll('\r\n', '\n');
  const body = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  try {
    return body === JSON.stringify(value) || body === JSON.stringify(value, null, 2);
  } catch {
    return false;
  }
};

const freezeScript = (script: SiteScript): SiteScript => {
  for (const route of script.routes) Object.freeze(route);
  for (const step of script.steps) Object.freeze(step);
  Object.freeze(script.routes);
  Object.freeze(script.steps);
  return Object.freeze(script);
};

export const parseSiteScript = (text: string): ParsedSiteScript => {
  if (text.length > MAX_SOURCE_LENGTH || new TextEncoder().encode(text).length > MAX_SOURCE_LENGTH) {
    return { ok: false, ...problem('LIMIT', '$') };
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, ...problem('FORMAT', '$') };
  }

  const shapeProblem = shapeScript(value);
  if (shapeProblem) return { ok: false, ...shapeProblem };

  const script = value as SiteScript;
  const routeProblem = validateRoutesAndEffects(script);
  if (routeProblem) return { ok: false, ...routeProblem };

  const graphProblem = validateGraph(script);
  if (graphProblem) return { ok: false, ...graphProblem };

  if (!isCanonicalSource(text, value)) return { ok: false, ...problem('FORMAT', '$') };

  return { ok: true, script: freezeScript(script) };
};
