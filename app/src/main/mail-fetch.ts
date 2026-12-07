import { formatMessageResponse } from 'imapflow/lib/tools.js';
import type {
  FetchMessageObject,
  ImapAttribute,
  ImapAttributeList,
  ImapAttributeNode,
  ImapFlow,
  ImapResponse,
  MailboxObject,
  MessageStructureObject,
} from 'imapflow';
import { MAIL_HEADER_FIELDS } from './mail-mime.js';
import type { MailFault } from './mail-page.js';

export type MailFetchRow = { message: FetchMessageObject; rawSizes: Map<string, number | null> };
export type MailFetchResult = { ok: true; rows: MailFetchRow[] } | { ok: false; code: MailFault };

type CompileNode = ImapAttributeNode | ImapAttributeList;
type Completion = { response: ImapResponse; next: () => void };
type ExecOptions = { untagged: { FETCH: (response: ImapResponse) => Promise<void> } };
type PrivateExec = (command: 'UID FETCH', attributes: CompileNode[], options: ExecOptions) => Promise<Completion>;
type PrivateClient = ImapFlow & { exec?: PrivateExec };

const METADATA = ['UID', 'FLAGS', 'INTERNALDATE', 'BODYSTRUCTURE'] as const;
const MAX_ROWS = 32;
const MAX_NODES = 128;
const MAX_DEPTH = 12;

function node(value: string, type = 'ATOM'): ImapAttributeNode {
  return { type, value };
}

function rawSize(value: ImapAttribute): number | null {
  if (!value || Array.isArray(value) || value.type !== 'ATOM' || typeof value.value !== 'string' || !/^[0-9]+$/u.test(value.value))
    return null;
  const digits = value.value.replace(/^0+/u, '') || '0';
  const max = String(Number.MAX_SAFE_INTEGER);
  if (digits.length > max.length || (digits.length === max.length && digits > max)) return null;
  return Number(digits);
}

function atom(value: ImapAttribute | undefined): string | null {
  if (!value || Array.isArray(value)) return null;
  return value.type === 'ATOM' && typeof value.value === 'string' ? value.value : null;
}

function tokenText(value: ImapAttribute | undefined): string | null {
  if (!value || Array.isArray(value)) return null;
  return (value.type === 'ATOM' || value.type === 'STRING') && typeof value.value === 'string' ? value.value : null;
}

function bodySizeMap(body: ImapAttribute): Map<string, number | null> | null {
  const sizes = new Map<string, number | null>();
  let visited = 0;
  const visit = (part: ImapAttribute, key: string, depth: number): boolean => {
    if (!Array.isArray(part) || depth > MAX_DEPTH || ++visited > MAX_NODES) return false;
    if (Array.isArray(part[0])) {
      let child = 0;
      for (const entry of part) {
        if (!Array.isArray(entry)) break;
        child += 1;
        const childKey = depth === 0 ? String(child) : `${key}.${child}`;
        if (!visit(entry, childKey, depth + 1)) return false;
      }
      return child > 0;
    }
    const first = tokenText(part[0]);
    if (first === null) return false;
    if (part.length < 7) return false;
    const mediaType = first.toLowerCase();
    if (mediaType === 'text') {
      // RFC 3501 requires the TEXT lines field immediately after octets.
      if (part.length < 8 || rawSize(part[7]!) === null) return false;
    }
    sizes.set(key, rawSize(part[6]!));
    return true;
  };
  return visit(body, '1', 0) ? sizes : null;
}

function fetchFields(headers: readonly string[] | null): ImapAttributeList {
  const fields: ImapAttributeList = METADATA.map((value) => node(value));
  if (headers) {
    fields.push({
      type: 'ATOM',
      value: 'BODY.PEEK',
      section: [node('HEADER.FIELDS'), headers.map((value) => node(value))],
    });
  }
  return fields;
}

async function fetchRows(
  client: PrivateClient,
  mailbox: MailboxObject,
  range: string,
  expectedUid: number | null,
  headers: readonly string[] | null,
  assertLive: () => void,
  inspect: (value: unknown) => void,
): Promise<MailFetchResult> {
  const method = client.exec;
  if (typeof method !== 'function') return { ok: false, code: 'PROTOCOL' };
  const rows: MailFetchRow[] = [];
  let fault: MailFault | null = null;
  const seen = new Set<number>();
  const receive = async (response: ImapResponse): Promise<void> => {
    if (fault) return;
    try {
      assertLive();
      if (response.tag !== '*' || !/^\d+$/u.test(response.command ?? '') || response.attributes?.[0]?.value !== 'FETCH') {
        throw 'PROTOCOL';
      }
      if (
        response.truncatedAttributes?.some((key) => {
          const canonical = key.toUpperCase();
          return ['UID', 'FLAGS', 'INTERNALDATE', 'BODYSTRUCTURE'].includes(canonical) || canonical.includes('HEADER.FIELDS');
        })
      ) {
        throw 'PROTOCOL';
      }
      const list = response.attributes?.[1];
      if (!Array.isArray(list) || list.length % 2 !== 0) throw 'PROTOCOL';
      const values = new Map<string, ImapAttribute>();
      for (let index = 0; index < list.length; index += 2) {
        const key = atom(list[index]);
        if (!key) throw 'PROTOCOL';
        const canonical = key.toUpperCase();
        if (values.has(canonical)) throw 'PROTOCOL';
        values.set(canonical, list[index + 1] ?? null);
      }
      const uidToken = atom(values.get('UID'));
      if (!uidToken || !/^[0-9]+$/u.test(uidToken)) throw 'PROTOCOL';
      const uid = Number(uidToken);
      if (!Number.isSafeInteger(uid) || uid < 1 || seen.has(uid)) throw 'PROTOCOL';
      if (expectedUid !== null ? uid !== expectedUid : !rangeContains(range, uid)) throw 'PROTOCOL';
      const structure = values.get('BODYSTRUCTURE');
      if (!structure || !Array.isArray(structure)) throw 'PROTOCOL';
      const rawSizes = bodySizeMap(structure);
      if (!rawSizes) throw 'PROTOCOL';
      const formatted = await formatMessageResponse(response, mailbox, client.idHashAlgorithm, client);
      assertLive();
      inspect(formatted);
      if (formatted.uid !== uid || !formatted.bodyStructure || !validStructure(formatted.bodyStructure)) throw 'PROTOCOL';
      if (headers && !Buffer.isBuffer(formatted.headers)) throw 'PROTOCOL';
      for (const [part, size] of rawSizes) {
        const normalized = findPart(formatted.bodyStructure, part)?.size;
        if (size !== null && normalized !== size) throw 'PROTOCOL';
      }
      seen.add(uid);
      rows.push({ message: formatted, rawSizes });
      if (rows.length > MAX_ROWS) throw 'LIMIT';
    } catch (error) {
      fault = isFault(error) ? error : 'PROTOCOL';
    }
  };
  try {
    assertLive();
    const completed = await method.call(client, 'UID FETCH', [node(range, 'SEQUENCE'), fetchFields(headers)], {
      untagged: { FETCH: receive },
    });
    try {
      assertLive();
      if (!fault && expectedUid !== null && !seen.has(expectedUid)) fault = 'CHANGED';
      if (!fault && !completed.response) fault = 'PROTOCOL';
    } catch (error) {
      fault = isFault(error) ? error : 'PROTOCOL';
    } finally {
      completed.next();
    }
    if (fault) return { ok: false, code: fault };
    return { ok: true, rows };
  } catch (error) {
    return { ok: false, code: isFault(error) ? error : 'PROTOCOL' };
  }
}

function rangeContains(range: string, uid: number): boolean {
  const [low, high] = range.split(':').map(Number);
  return Number.isInteger(low) && Number.isInteger(high) && uid >= low! && uid <= high!;
}

function isFault(value: unknown): value is MailFault {
  return (
    typeof value === 'string' &&
    ['INPUT', 'TLS', 'AUTH', 'NO_ACCESS', 'PROTOCOL', 'LIMIT', 'TIMEOUT', 'CANCELLED', 'CHANGED', 'UNAVAILABLE'].includes(value)
  );
}

function validStructure(root: MessageStructureObject): boolean {
  const stack: Array<{ value: MessageStructureObject; depth: number }> = [{ value: root, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (++count > MAX_NODES || current.depth > MAX_DEPTH || !current.value.type) return false;
    for (const child of current.value.childNodes ?? []) stack.push({ value: child, depth: current.depth + 1 });
  }
  return true;
}

function findPart(root: MessageStructureObject, key: string): MessageStructureObject | undefined {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    const forwarded = current.type.toLowerCase() === 'message/rfc822';
    const currentPart = current.part ?? (forwarded || !current.childNodes ? '1' : '');
    if (currentPart === key) return current;
    if (!forwarded) stack.push(...(current.childNodes ?? []));
  }
  return undefined;
}

export function fetchUidWindow(
  client: object,
  mailbox: MailboxObject,
  low: number,
  high: number,
  assertLive: () => void,
  inspect: (value: unknown) => void,
): Promise<MailFetchResult> {
  if (!Number.isInteger(low) || !Number.isInteger(high) || low < 1 || high < low || high > 0xffff_ffff)
    return Promise.resolve({ ok: false, code: 'PROTOCOL' });
  return fetchRows(client as PrivateClient, mailbox, `${low}:${high}`, null, null, assertLive, inspect);
}

export function fetchUidMetadata(
  client: object,
  mailbox: MailboxObject,
  uid: number,
  assertLive: () => void,
  inspect: (value: unknown) => void,
): Promise<MailFetchResult> {
  if (!Number.isInteger(uid) || uid < 1 || uid > 0xffff_ffff) return Promise.resolve({ ok: false, code: 'PROTOCOL' });
  return fetchRows(client as PrivateClient, mailbox, String(uid), uid, MAIL_HEADER_FIELDS, assertLive, inspect);
}
