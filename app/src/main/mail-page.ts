export type MailScope = { account: string; folder: string };

export type MailPosition = {
  folder: string;
  validity: string;
  uid: number;
};

export type MailCursor = MailScope & {
  validity: string;
  through: number;
  nextUid: number;
};

export type MailWatermark = MailScope & {
  validity: string;
  through: number;
};

export type MailStart = { kind: 'full' } | { kind: 'delta'; since: MailWatermark } | { kind: 'continue'; cursor: MailCursor };

export type MailItem = {
  id: string;
  uid: number;
  flags: string[];
  date: string | null;
  from: string[];
  subject: string;
  messageId: string | null;
  references: string[];
  inReplyTo: string | null;
  plain: string | null;
  body: 'text' | 'no-plain' | 'too-large' | 'unsupported';
};

export type MailPage = MailScope & {
  validity: string;
  through: number;
  scanned: { lo: number; hi: number } | null;
  items: MailItem[];
  next: MailCursor | null;
  reset: boolean;
};

export type MailFault = 'INPUT' | 'TLS' | 'AUTH' | 'NO_ACCESS' | 'PROTOCOL' | 'LIMIT' | 'CHANGED' | 'CANCELLED' | 'TIMEOUT' | 'UNAVAILABLE';

export type MailResult<T> = { ok: true; value: T } | { ok: false; code: MailFault };

export type MailWindow = {
  validity: string;
  through: number;
  scanned: { lo: number; hi: number } | null;
  next: MailCursor | null;
  reset: boolean;
};

const MAX_UID = 0xffff_ffff;
const PAGE_SIZE = 32;
const MAX_ACCOUNT_LENGTH = 256;
const MAX_FOLDER_LENGTH = 1024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

export function mailId(account: string, position: MailPosition): string {
  return JSON.stringify([account, position.folder, position.validity, position.uid]);
}

export function validMailboxName(value: unknown, account = false): value is string {
  const maxLength = account ? MAX_ACCOUNT_LENGTH : MAX_FOLDER_LENGTH;
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !CONTROL_CHARACTERS.test(value);
}

export function validUid(value: unknown, allowZero = false): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= (allowZero ? 0 : 1) && value <= MAX_UID;
}

export function validValidity(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/u.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed <= BigInt(MAX_UID) && parsed.toString() === value;
  } catch {
    return false;
  }
}

function sameFolder(left: string, right: string): boolean {
  return left.toUpperCase() === 'INBOX' && right.toUpperCase() === 'INBOX' ? true : left === right;
}

function validScope(scope: MailScope): boolean {
  return validMailboxName(scope.account, true) && validMailboxName(scope.folder);
}

function validWatermark(value: unknown): value is MailWatermark {
  if (typeof value !== 'object' || value === null) return false;
  const watermark = value as MailWatermark;
  return validScope(watermark) && validValidity(watermark.validity) && validUid(watermark.through, true);
}

function validCursor(value: unknown): value is MailCursor {
  if (typeof value !== 'object' || value === null) return false;
  const cursor = value as MailCursor;
  return validWatermark(cursor) && validUid(cursor.nextUid) && cursor.nextUid <= cursor.through + 1;
}

export function calculateMailWindow(scope: MailScope, start: MailStart, validity: string, uidNext: number): MailResult<MailWindow> {
  if (
    !validScope(scope) ||
    typeof start !== 'object' ||
    start === null ||
    !validValidity(validity) ||
    !validUid(uidNext) ||
    uidNext > MAX_UID
  ) {
    return { ok: false, code: 'INPUT' };
  }

  const through = uidNext - 1;
  let lo = 1;
  let reset = false;

  if (start.kind === 'delta') {
    if (!validWatermark(start.since)) return { ok: false, code: 'INPUT' };
    if (start.since.account !== scope.account || !sameFolder(start.since.folder, scope.folder)) {
      return { ok: false, code: 'INPUT' };
    }
    if (start.since.validity !== validity) {
      reset = true;
    } else {
      if (through < start.since.through) return { ok: false, code: 'CHANGED' };
      lo = start.since.through + 1;
    }
  } else if (start.kind === 'continue') {
    if (!validCursor(start.cursor)) return { ok: false, code: 'INPUT' };
    if (start.cursor.account !== scope.account || !sameFolder(start.cursor.folder, scope.folder)) {
      return { ok: false, code: 'INPUT' };
    }
    if (start.cursor.validity !== validity) {
      reset = true;
    } else {
      if (through < start.cursor.through) return { ok: false, code: 'CHANGED' };
      lo = start.cursor.nextUid;
      return makeWindow(scope, validity, start.cursor.through, lo, false);
    }
  } else if (start.kind !== 'full') {
    return { ok: false, code: 'INPUT' };
  }

  return makeWindow(scope, validity, through, lo, reset);
}

function makeWindow(scope: MailScope, validity: string, through: number, lo: number, reset: boolean): MailResult<MailWindow> {
  if (lo > through) {
    return { ok: true, value: { validity, through, scanned: null, next: null, reset } };
  }

  const hi = Math.min(through, lo + PAGE_SIZE - 1);
  const next = hi < through ? { ...scope, validity, through, nextUid: hi + 1 } : null;
  return { ok: true, value: { validity, through, scanned: { lo, hi }, next, reset } };
}

export function normalizeMailItems(
  scope: MailScope,
  validity: string,
  scanned: { lo: number; hi: number } | null,
  items: readonly MailItem[],
): MailResult<MailItem[]> {
  if (!validScope(scope) || !validValidity(validity)) {
    return { ok: false, code: 'INPUT' };
  }
  if (scanned && (!validUid(scanned.lo) || !validUid(scanned.hi) || scanned.hi < scanned.lo)) {
    return { ok: false, code: 'INPUT' };
  }
  if (!scanned && items.length > 0) return { ok: false, code: 'PROTOCOL' };

  const byUid = new Map<number, MailItem>();
  for (const item of items) {
    if (
      !item ||
      !validUid(item.uid) ||
      !Array.isArray(item.flags) ||
      !Array.isArray(item.from) ||
      !Array.isArray(item.references) ||
      typeof item.subject !== 'string' ||
      !['text', 'no-plain', 'too-large', 'unsupported'].includes(item.body) ||
      (item.date !== null && typeof item.date !== 'string') ||
      (item.messageId !== null && typeof item.messageId !== 'string') ||
      (item.inReplyTo !== null && typeof item.inReplyTo !== 'string') ||
      (item.plain !== null && typeof item.plain !== 'string') ||
      (item.body === 'text' ? typeof item.plain !== 'string' : item.plain !== null) ||
      item.id !== mailId(scope.account, { folder: scope.folder, validity, uid: item.uid }) ||
      !item.flags.every((flag) => typeof flag === 'string') ||
      !item.from.every((address) => typeof address === 'string') ||
      !item.references.every((reference) => typeof reference === 'string')
    ) {
      return { ok: false, code: 'PROTOCOL' };
    }
    if (!scanned || item.uid < scanned.lo || item.uid > scanned.hi) {
      return { ok: false, code: 'PROTOCOL' };
    }
    const normalized: MailItem = {
      ...item,
      flags: [...new Set(item.flags)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      from: [...item.from],
      references: [...item.references],
    };
    const previous = byUid.get(item.uid);
    if (previous && JSON.stringify(previous) !== JSON.stringify(normalized)) {
      return { ok: false, code: 'PROTOCOL' };
    }
    byUid.set(item.uid, normalized);
  }

  return {
    ok: true,
    value: [...byUid.values()].sort((a, b) => a.uid - b.uid),
  };
}
