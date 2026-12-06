import { createHash } from 'node:crypto';
import { canonical } from '../adapters/schema.js';
import { validateWirePage } from '../background/pages.js';
import type { Json } from '../model/adapters.js';
import type { WirePage } from '../model/background.js';
import type { JobSourcePage } from '../model/job-search-sources.js';

/** Same record representation as SitePageWriter; transport stdout is not an alternate page authority.
 * Keep the original normalized source page (including coverage) in the existing command for replay. */
export function jobSourcePageToWire(page: JobSourcePage): WirePage {
  const wire: WirePage = {
    records: page.items.map((item) => ({
      id: item.id,
      version: item.revision,
      value: { ...item.fields, kind: item.kind, confirmed: item.fields.confirmed ?? [], candidates: item.fields.candidates ?? [] },
    })),
    nextCursor: page.next,
    done: page.next === null,
  };
  validateWirePage(wire);
  return wire;
}

/** Digest shared with the trusted 02 completed-result hook. Stream and seq are Core authority,
 * not provider fields. Schema/proof/permission validation remains mandatory at commit. */
export function jobSourcePageDigest(page: JobSourcePage): string {
  jobSourcePageToWire(page);
  if (!['partial', 'complete'].includes(page.coverage)) throw new TypeError('Invalid source page coverage');
  return createHash('sha256')
    .update(canonical({ items: page.items, next: page.next, coverage: page.coverage } as unknown as Json))
    .digest('hex');
}
