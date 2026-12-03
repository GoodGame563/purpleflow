import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../store.js';
import type { AdapterConnectionRight, AdapterMode, Json } from '../model/adapters.js';
import { canonical } from './schema.js';

export type AdapterPolicyScope = AdapterConnectionRight;
export interface TradeScenarioPolicy {
  account: string;
  instruments: string[];
  maxOrderAmount: { value: string; currency: string };
  submit: AdapterMode;
  cancel: AdapterMode;
  marginOptIn: boolean;
}
export interface ProjectAdapterPolicy {
  version: 1;
  epoch: number;
  git: Partial<Record<'push' | 'pr' | 'ci' | 'merge', AdapterMode>>;
  trade: TradeScenarioPolicy[];
}
export interface PolicyDecision {
  mode: AdapterMode;
  epoch: string;
  allowed: boolean;
  code?: 'POLICY_MISSING' | 'INPUT_NOT_ALLOWED' | 'POLICY_FORBIDDEN';
}

export const adapterModeIntersection = (modes: AdapterMode[]): AdapterMode => {
  if (modes.includes('forbidden')) return 'forbidden';
  if (modes.includes('ask')) return 'ask';
  return 'automatic';
};
const projectHash = (project: string) => createHash('sha256').update(project, 'utf8').digest('hex');
function parsePolicy(value: unknown): ProjectAdapterPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('POLICY_CORRUPT');
  const p = value as Partial<ProjectAdapterPolicy>;
  if (
    p.version !== 1 ||
    !Number.isSafeInteger(p.epoch) ||
    (p.epoch ?? 0) < 0 ||
    !p.git ||
    typeof p.git !== 'object' ||
    Array.isArray(p.git) ||
    !Array.isArray(p.trade)
  )
    throw new Error('POLICY_CORRUPT');
  const modes = new Set(['forbidden', 'ask', 'automatic']);
  const gitKeys = new Set(['push', 'pr', 'ci', 'merge']);
  if (Object.keys(p.git).some((key) => !gitKeys.has(key))) throw new Error('POLICY_CORRUPT');
  for (const mode of Object.values(p.git)) if (!modes.has(mode)) throw new Error('POLICY_CORRUPT');
  for (const rule of p.trade) {
    if (
      !rule ||
      typeof rule.account !== 'string' ||
      !rule.account ||
      !Array.isArray(rule.instruments) ||
      rule.instruments.length === 0 ||
      rule.instruments.some((instrument) => typeof instrument !== 'string' || !instrument) ||
      new Set(rule.instruments).size !== rule.instruments.length ||
      !rule.maxOrderAmount ||
      typeof rule.maxOrderAmount.value !== 'string' ||
      !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(rule.maxOrderAmount.value) ||
      typeof rule.maxOrderAmount.currency !== 'string' ||
      !rule.maxOrderAmount.currency ||
      !modes.has(rule.submit) ||
      !modes.has(rule.cancel) ||
      typeof rule.marginOptIn !== 'boolean'
    )
      throw new Error('POLICY_CORRUPT');
  }
  const scenarios = new Set<string>();
  for (const rule of p.trade) {
    for (const instrument of rule.instruments) {
      const key = canonical([rule.account, instrument]);
      if (scenarios.has(key)) throw new Error('POLICY_CORRUPT');
      scenarios.add(key);
    }
  }
  return value as ProjectAdapterPolicy;
}

/** Durable policy store; missing project policy is a closed scope, never an implicit grant. */
export class AdapterPolicyStore {
  private readonly dir: string;
  constructor(profileDir: string) {
    this.dir = path.join(path.resolve(profileDir), 'adapters', 'policies');
  }

  private file(project: string): string {
    return path.join(this.dir, `${projectHash(project)}.json`);
  }

  read(project: string): ProjectAdapterPolicy | null {
    const file = this.file(project);
    try {
      return parsePolicy(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('POLICY_CORRUPT', { cause: error });
    }
  }

  write(project: string, value: ProjectAdapterPolicy): void {
    const policy = parsePolicy(value);
    const current = this.read(project);
    if (current && policy.epoch <= current.epoch) throw new Error('POLICY_EPOCH');
    const profileDir = path.resolve(this.dir, '..', '..');
    const adaptersDir = path.dirname(this.dir);
    for (const dir of [profileDir, adaptersDir, this.dir]) {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        path.resolve(fs.realpathSync(dir)).toLowerCase() !== path.resolve(dir).toLowerCase()
      )
        throw new Error('POLICY_CORRUPT');
    }
    writeAtomic(this.file(project), JSON.stringify(policy));
  }

  evaluate(
    project: string,
    rights: AdapterPolicyScope[],
    scope: Omit<AdapterPolicyScope, 'mode' | 'allowedInputs'>,
    domainMode?: AdapterMode,
    input?: Json,
  ): PolicyDecision {
    const policy = this.read(project);
    const matches = rights.filter(
      (item) =>
        item.connectionId === scope.connectionId &&
        item.revision === scope.revision &&
        item.destination === scope.destination &&
        item.operation === scope.operation &&
        item.capability === scope.capability,
    );
    if (!matches.length) return { mode: 'forbidden', epoch: String(policy?.epoch ?? 0), allowed: false, code: 'POLICY_MISSING' };
    if (
      matches.some(
        (item) =>
          item.allowedInputs !== undefined && !item.allowedInputs.some((allowed) => canonical(allowed) === canonical(input ?? null)),
      )
    )
      return { mode: 'forbidden', epoch: String(policy?.epoch ?? 0), allowed: false, code: 'INPUT_NOT_ALLOWED' };
    const mode = adapterModeIntersection([...matches.map((item) => item.mode), ...(domainMode ? [domainMode] : [])]);
    return {
      mode,
      epoch: createHash('sha256')
        .update(canonical({ epoch: policy?.epoch ?? 0, matches, domainMode } as unknown as Json))
        .digest('hex'),
      allowed: mode !== 'forbidden',
      ...(mode === 'forbidden' ? { code: 'POLICY_FORBIDDEN' as const } : {}),
    };
  }
}
