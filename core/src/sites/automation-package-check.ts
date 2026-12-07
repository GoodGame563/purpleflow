import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { parseManifest, parseUniqueJson } from '../adapters/manifest.js';
import type { SiteTaskInput } from '../model/site-automation-tasks.js';
import type { SiteScriptEffect, SiteScriptRoute } from '../model/site-script.js';
import { compileSiteTask, hashSiteTaskValue, siteTaskObject } from './automation-task-plan.js';
import { parseSiteScript } from './script.js';

export type SitePackageFile = Readonly<{ path: string; bytes: Uint8Array }>;
export type SiteProposedBound = Readonly<{
  operation: string;
  access: SiteScriptEffect;
  capability: string;
  origin: string;
  path: string;
  method: SiteScriptRoute['method'];
  effect: SiteScriptEffect;
}>;
/** Semantic candidate only. Neither this type nor its hashes grant operation authority. */
export interface SiteCodeCandidate {
  readonly kind: 'site-code-candidate';
  readonly directory: string;
  readonly inputHash: string;
  readonly adapter: Readonly<{ id: string; version: string }>;
  readonly files: readonly Readonly<{ path: string; sha256: string }>[];
  readonly bundleHash: string;
  readonly proposedBounds: readonly SiteProposedBound[];
  readonly boundsHash: string;
}
export class SitePackageError extends Error {
  readonly code = 'INVALID_PACKAGE';
  constructor() {
    super('INVALID_PACKAGE');
    this.name = 'SitePackageError';
  }
}
const fail = (): never => {
  throw new SitePackageError();
};
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
function portable(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    !value
      .split('/')
      .every((part) => /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
  )
    return fail();
  return value;
}
const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

/** The host supplies captured bytes, then independently proves actual tests and committed Git blobs.
 * This function has no file/network/model/entrypoint execution and accepts no success flag. */
export function checkSitePackage(input: SiteTaskInput, files: readonly SitePackageFile[]): SiteCodeCandidate {
  try {
    const plan = compileSiteTask(input);
    if (!Array.isArray(files) || files.length < 4 || files.length > 259) return fail();
    const owned = new Map<string, Uint8Array>();
    const namespace = new Map<string, { spelling: string; kind: 'file' | 'directory' }>();
    let total = 0;
    for (const file of files) {
      const row = siteTaskObject(file, ['path', 'bytes']);
      const name = portable(row.path);
      if (!(row.bytes instanceof Uint8Array)) return fail();
      const parts = name.split('/');
      for (let index = 0; index < parts.length; index++) {
        const spelling = parts.slice(0, index + 1).join('/');
        const key = spelling.toLowerCase();
        const kind = index === parts.length - 1 ? 'file' : 'directory';
        const prior = namespace.get(key);
        if (prior && (prior.spelling !== spelling || prior.kind !== kind || kind === 'file')) return fail();
        if (!prior) namespace.set(key, { spelling, kind });
      }
      total += row.bytes.byteLength;
      if (total > 64 * 1024 * 1024) return fail();
      owned.set(name, Uint8Array.from(row.bytes));
    }
    const read = (name: string): Uint8Array => owned.get(name) ?? fail();
    const manifest = parseManifest(read('adapter.json'));
    const descriptorBytes = read('site-automation.json');
    if (descriptorBytes.byteLength > 65_536) return fail();
    const descriptor = siteTaskObject(parseUniqueJson(decode(descriptorBytes)), ['version', 'inputHash', 'operations']);
    if (
      descriptor.version !== 1 ||
      descriptor.inputHash !== plan.inputHash ||
      !Array.isArray(descriptor.operations) ||
      descriptor.operations.length !== plan.input.operations.length ||
      manifest.operations.length !== plan.input.operations.length
    )
      return fail();
    const paths = [...new Set(['adapter.json', 'source.test.cjs', ...manifest.files])].sort();
    if (!manifest.files.includes('site-automation.json') || paths.length !== owned.size || paths.some((name) => !owned.has(name)))
      return fail();
    const mapped = new Set<string>();
    for (const raw of descriptor.operations) {
      const operation = siteTaskObject(raw, ['id', 'script']);
      if (
        typeof operation.id !== 'string' ||
        !plan.input.operations.some((op) => op.id === operation.id) ||
        mapped.has(operation.id) ||
        operation.script !== `sites/${operation.id}.json` ||
        !manifest.files.includes(operation.script)
      )
        return fail();
      mapped.add(operation.id);
    }
    const bounds: SiteProposedBound[] = [];
    for (const requested of plan.input.operations) {
      const operation = manifest.operations.find((op) => op.id === requested.id);
      const parsed = parseSiteScript(decode(read(`sites/${requested.id}.json`)));
      if (
        !operation ||
        operation.access !== requested.access ||
        !parsed.ok ||
        parsed.script.operation !== requested.id ||
        parsed.script.access !== requested.access ||
        parsed.script.capability !== operation.capability
      )
        return fail();
      for (const route of parsed.script.routes)
        bounds.push(
          Object.freeze({
            operation: requested.id,
            access: requested.access,
            capability: operation.capability,
            origin: route.origin,
            path: route.path,
            method: route.method,
            effect: route.effect,
          }),
        );
    }
    bounds.sort((a, b) => {
      const left = JSON.stringify(a),
        right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const hashes = Object.freeze(paths.map((name) => Object.freeze({ path: name, sha256: sha256(read(name)) })));
    return Object.freeze({
      kind: 'site-code-candidate',
      directory: plan.directory,
      inputHash: plan.inputHash,
      adapter: Object.freeze({ id: manifest.id, version: manifest.version }),
      files: hashes,
      bundleHash: hashSiteTaskValue(hashes),
      proposedBounds: Object.freeze(bounds),
      boundsHash: hashSiteTaskValue(bounds),
    });
  } catch {
    return fail();
  }
}
