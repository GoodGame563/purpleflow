import PostalMime, { type Email } from 'postal-mime';
import type { MessageStructureObject } from 'imapflow';
import type { MailItem } from './mail-page.js';

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_REFERENCES = 64;
const HEADER_FIELDS = ['message-id', 'references', 'in-reply-to', 'from', 'subject', 'date'];

export type SelectedTextPart = {
  key: string;
  charset: string;
  encoding: string;
  size: number | null;
};

export type PlainTextSelection =
  | { kind: 'selected'; part: SelectedTextPart }
  | { kind: 'none' }
  | { kind: 'unsupported' }
  | { kind: 'invalid' };

export type MailHeaders = Pick<MailItem, 'date' | 'from' | 'subject' | 'messageId' | 'references' | 'inReplyTo'>;

const parserLimits = {
  maxHeadersSize: MAX_HEADER_BYTES,
  maxPartCount: 4,
  maxNestingDepth: 4,
  maxRfc822NestingDepth: 0,
  attachmentEncoding: 'arraybuffer' as const,
};

function parseHeaderEmail(raw: Buffer): Promise<Email> {
  if (raw.byteLength > MAX_HEADER_BYTES) throw new RangeError('header-limit');
  return PostalMime.parse(raw, parserLimits);
}

function bounded(value: string | undefined, limit: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length <= limit ? trimmed : null;
}

function referencesFrom(value: string | undefined): string[] {
  if (!value) return [];
  const matches = value.match(/<[^<>\r\n]{1,998}>/gu) ?? [];
  return matches.slice(0, MAX_REFERENCES);
}

export async function decodeMailHeaders(raw: Buffer): Promise<MailHeaders> {
  const email = await parseHeaderEmail(raw);
  const from = email.from?.address ? [email.from.address.slice(0, 2048)] : [];
  return {
    date: bounded(email.date, 256),
    from,
    subject: bounded(email.subject, 8192) ?? '',
    messageId: bounded(email.messageId, 2048),
    references: referencesFrom(email.references),
    inReplyTo: bounded(email.inReplyTo, 2048),
  };
}

export function selectPlainTextPart(root: MessageStructureObject): PlainTextSelection {
  const stack: Array<{ node: MessageStructureObject; depth: number; excluded: boolean }> = [{ node: root, depth: 0, excluded: false }];
  let visited = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const { node, depth, excluded } = current;
    visited += 1;
    if (visited > 128 || depth > 12) return { kind: 'unsupported' };

    const disposition = node.disposition?.toLowerCase();
    const hasNameParameter = (parameters: Record<string, string> | undefined): boolean =>
      Object.keys(parameters ?? {}).some((key) => ['filename', 'name'].includes(key.toLowerCase()));
    const named = hasNameParameter(node.parameters) || hasNameParameter(node.dispositionParameters);
    const blocked = excluded || disposition === 'attachment' || named || node.type.toLowerCase() === 'message/rfc822';
    if (blocked) continue;

    if (node.type.toLowerCase() === 'text/plain') {
      if (!Number.isSafeInteger(node.size) || (node.size ?? -1) < 0) return { kind: 'invalid' };
      const key = node.part ?? '1';
      if (!/^\d+(?:\.\d+)*$/u.test(key)) return { kind: 'unsupported' };
      const charset = node.parameters?.charset ?? 'us-ascii';
      const encoding = node.encoding ?? '7bit';
      if (!/^[A-Za-z0-9._-]{1,40}$/u.test(charset)) return { kind: 'unsupported' };
      if (!/^[A-Za-z0-9._-]{1,40}$/u.test(encoding)) return { kind: 'unsupported' };
      return {
        kind: 'selected',
        part: {
          key,
          charset,
          encoding: encoding.toLowerCase(),
          size: node.size!,
        },
      };
    }

    if (node.childNodes) {
      if (node.childNodes.length + visited > 128) return { kind: 'unsupported' };
      for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
        const child = node.childNodes[index];
        if (child) stack.push({ node: child, depth: depth + 1, excluded: blocked });
      }
    }
  }
  return { kind: 'none' };
}

function validCharset(charset: string): boolean {
  try {
    new TextDecoder(charset, { fatal: true });
    return true;
  } catch {
    return false;
  }
}

export async function decodePlainTextPart(
  part: SelectedTextPart,
  encoded: Buffer,
): Promise<{ body: MailItem['body']; plain: string | null }> {
  if (part.size !== null && part.size > MAX_BODY_BYTES) {
    return { body: 'too-large', plain: null };
  }
  if (encoded.byteLength > MAX_BODY_BYTES) return { body: 'too-large', plain: null };
  if (!validCharset(part.charset)) return { body: 'unsupported', plain: null };
  if (!['7bit', '8bit', 'binary', 'base64', 'quoted-printable'].includes(part.encoding)) {
    return { body: 'unsupported', plain: null };
  }

  const headers = Buffer.from(
    `Content-Type: text/plain; charset=${part.charset}\r\nContent-Transfer-Encoding: ${part.encoding}\r\n\r\n`,
    'ascii',
  );
  try {
    const parsed = await PostalMime.parse(Buffer.concat([headers, encoded]), parserLimits);
    if (parsed.html !== undefined || parsed.attachments.length > 0) {
      return { body: 'unsupported', plain: null };
    }
    if (typeof parsed.text !== 'string') return { body: 'unsupported', plain: null };
    if (Buffer.byteLength(parsed.text, 'utf8') > MAX_BODY_BYTES) {
      return { body: 'too-large', plain: null };
    }
    return { body: 'text', plain: parsed.text };
  } catch {
    return { body: 'unsupported', plain: null };
  }
}

export const MAIL_HEADER_FIELDS = HEADER_FIELDS;
export const MAIL_MAX_BODY_BYTES = MAX_BODY_BYTES;
export const MAIL_MAX_HEADER_BYTES = MAX_HEADER_BYTES;
