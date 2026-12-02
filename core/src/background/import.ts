import type { BackgroundPage } from '../model/background.js';

/** Stable JSON-array encoding for project, source, account and stream IDs. */
export function canonicalStreamKey(projectId: string, sourceId: string, accountId: string, streamId: string): string {
  const parts = [projectId, sourceId, accountId, streamId];
  if (parts.some((part) => typeof part !== 'string' || part.length === 0))
    throw new TypeError('Stream identifiers must be non-empty strings');
  return JSON.stringify(parts);
}

export function validatePage(page: BackgroundPage): void {
  if (!page || !Array.isArray(page.records) || typeof page.done !== 'boolean') throw new TypeError('Malformed import page');
  if (page.nextCursor !== null && typeof page.nextCursor !== 'string') throw new TypeError('Malformed import cursor');
  if (page.done && page.nextCursor !== null) throw new TypeError('A final page must not have a next cursor');
  if (!page.done && page.nextCursor === null) throw new TypeError('A non-final page must include a next cursor');
}
