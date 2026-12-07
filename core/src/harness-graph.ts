import type { HarnessEdge, HarnessGraph, HarnessRun, HarnessStageResult } from './model/harness.js';

export interface GraphIndex {
  order: string[];
  /** Return path stage IDs in execution order, from the destination back through the source. */
  loops: Map<string, string[]>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate untrusted graph edges and return their deterministic topological/return index. */
export function compileGraph(g: HarnessGraph): GraphIndex {
  if (!record(g) || g.version !== 2 || !Array.isArray(g.stages) || !Array.isArray(g.edges)) throw new Error('Invalid Harness graph');
  const ids = new Set<string>();
  for (const stage of g.stages) {
    if (!record(stage) || typeof stage.id !== 'string' || ids.has(stage.id)) throw new Error('Invalid or duplicate graph stage ID');
    ids.add(stage.id);
  }
  const keys = new Set<string>();
  const direct: HarnessEdge[] = [];
  const returns: Extract<HarnessEdge, { maxReturns: number }>[] = [];
  for (const raw of g.edges as unknown[]) {
    if (!record(raw)) throw new Error('Invalid graph edge');
    const hasReturns = Object.hasOwn(raw, 'maxReturns');
    const allowed = hasReturns ? ['from', 'to', 'on', 'maxReturns'] : ['from', 'to', 'on'];
    if (
      Object.keys(raw).some((key) => !allowed.includes(key)) ||
      !Object.hasOwn(raw, 'from') ||
      !Object.hasOwn(raw, 'to') ||
      !Object.hasOwn(raw, 'on') ||
      typeof raw.from !== 'string' ||
      typeof raw.to !== 'string' ||
      !ids.has(raw.from) ||
      !ids.has(raw.to) ||
      (raw.on !== 'pass' && raw.on !== 'fail')
    )
      throw new Error('Invalid graph edge');
    const key = JSON.stringify([raw.from, raw.to, raw.on]);
    if (keys.has(key)) throw new Error('Duplicate graph edge');
    keys.add(key);
    if (hasReturns) {
      if (raw.on !== 'fail' || !Number.isSafeInteger(raw.maxReturns) || (raw.maxReturns as number) <= 0)
        throw new Error('Invalid graph return limit');
      returns.push(raw as unknown as Extract<HarnessEdge, { maxReturns: number }>);
    } else direct.push(raw as unknown as HarnessEdge);
  }

  const outgoing = new Map<string, HarnessEdge[]>();
  const incoming = new Map<string, HarnessEdge[]>();
  for (const id of ids) {
    outgoing.set(id, []);
    incoming.set(id, []);
  }
  for (const edge of direct) {
    outgoing.get(edge.from)!.push(edge);
    incoming.get(edge.to)!.push(edge);
  }
  const indegree = new Map([...ids].map((id) => [id, incoming.get(id)!.length]));
  const queue = [...ids].filter((id) => indegree.get(id) === 0);
  const order: string[] = [];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    order.push(id);
    for (const edge of outgoing.get(id)!) {
      const next = indegree.get(edge.to)! - 1;
      indegree.set(edge.to, next);
      if (next === 0) queue.push(edge.to);
    }
  }
  if (order.length !== ids.size) {
    const remainder = [...ids].filter((id) => indegree.get(id)! > 0);
    throw new Error(`Graph contains a direct cycle involving: ${remainder.join(', ')}`);
  }

  const loops = new Map<string, string[]>();
  const occupied = new Set<string>();
  const returnSources = new Set<string>();
  for (const edge of returns) {
    if (returnSources.has(edge.from)) throw new Error(`Return source ${edge.from} must have exactly one fail return`);
    returnSources.add(edge.from);
    const path = [edge.from];
    let current = edge.from;
    const visited = new Set(path);
    while (current !== edge.to) {
      const predecessors = incoming.get(current)!.filter((item) => item.on === 'pass');
      if (predecessors.length !== 1) throw new Error(`Return ${edge.from} → ${edge.to} must follow one continuous pass chain`);
      current = predecessors[0].from;
      if (visited.has(current)) throw new Error(`Invalid return chain for ${edge.from}`);
      visited.add(current);
      path.push(current);
    }
    path.reverse();
    // Every interior stage must have exactly the path's sole pass successor. The source
    // may branch after a successful pass, while its fail exit is exclusively this return.
    for (let i = 0; i < path.length; i++) {
      const id = path[i];
      const passOut = outgoing.get(id)!.filter((item) => item.on === 'pass');
      const failOut = outgoing.get(id)!.filter((item) => item.on === 'fail');
      if (i > 0 && incoming.get(id)!.length !== 1) throw new Error(`Return path has multiple direct inputs at ${id}`);
      if (i < path.length - 1 && (passOut.length !== 1 || passOut[0].to !== path[i + 1])) throw new Error(`Return path branches at ${id}`);
      // The return itself is not part of the direct edge index. Any other fail
      // exit would let a failed node bypass the contiguous retry segment.
      if (failOut.length !== 0) throw new Error(`Return path has an alternate fail exit at ${id}`);
      if (occupied.has(id)) throw new Error(`Return paths overlap at ${id}`);
    }
    for (const id of path) occupied.add(id);
    loops.set(edge.from, path);
  }
  return { order, loops };
}

const terminal = new Set(['passed', 'failed', 'skipped']);

/** Compute ready and newly skipped nodes without mutating persisted stage rows. */
export function frontier(g: HarnessGraph, rows: HarnessStageResult[]): { ready: string[]; skipped: string[] } {
  const { order } = compileGraph(g);
  const states = new Map(rows.map((row) => [row.stageId, row.status]));
  const direct = g.edges.filter((edge) => !Object.hasOwn(edge, 'maxReturns'));
  const ready: string[] = [];
  const skipped: string[] = [];
  for (const id of order) {
    if (states.get(id) !== 'pending') continue;
    const incoming = direct.filter((edge) => edge.to === id);
    if (!incoming.length) {
      ready.push(id);
      continue;
    }
    if (!incoming.every((edge) => terminal.has(states.get(edge.from) ?? ''))) continue;
    const selected = incoming.some((edge) => states.get(edge.from) === (edge.on === 'pass' ? 'passed' : 'failed'));
    if (selected) ready.push(id);
    else {
      skipped.push(id);
      states.set(id, 'skipped');
    }
  }
  return { ready, skipped };
}

/** Return the full retry segment if this run has not consumed its graph-wide allowance. */
export function returnPath(g: HarnessGraph, attempts: HarnessRun['attempts'], source: string): string[] {
  const edge = g.edges.find((item) => item.from === source && Object.hasOwn(item, 'maxReturns'));
  if (!edge || !Object.hasOwn(edge, 'maxReturns') || typeof edge.maxReturns !== 'number') return [];
  const count = attempts.reduce(
    (total, attempt) => total + attempt.stages.filter((row) => row.stageId === source && row.returned).length,
    0,
  );
  if (count >= edge.maxReturns) return [];
  return compileGraph(g).loops.get(source) ?? [];
}
