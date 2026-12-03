import { isIP } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import { Duplex, type DuplexOptions } from 'node:stream';
import { ImapFlow, type ImapTransport, type ImapTransportConnectOptions, type MailboxObject, type MessageStructureObject } from 'imapflow';
import {
  calculateMailWindow,
  mailId,
  normalizeMailItems,
  type MailCursor,
  type MailFault,
  type MailItem,
  type MailPage,
  type MailResult,
  type MailScope,
  type MailStart,
  type MailWatermark,
} from './mail-page.js';
import {
  decodeMailHeaders,
  decodePlainTextPart,
  MAIL_HEADER_FIELDS,
  MAIL_MAX_BODY_BYTES,
  MAIL_MAX_HEADER_BYTES,
  selectPlainTextPart,
} from './mail-mime.js';

export type MailLogin = { kind: 'app-password'; value: string } | { kind: 'access-token'; value: string };

export type MailEndpoint = {
  account: string;
  host: string;
  port: number;
  user: string;
};

export type MailFolder = { path: string; selectable: boolean };

export interface MailReader {
  list(endpoint: MailEndpoint, login: MailLogin, signal: AbortSignal): Promise<MailResult<MailFolder[]>>;
  page(endpoint: MailEndpoint, login: MailLogin, folder: string, start: MailStart, signal: AbortSignal): Promise<MailResult<MailPage>>;
}

const MAX_SESSION_MS = 60_000;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_FOLDERS = 256;
const MAX_MESSAGES_PER_PAGE = 32;
const MAX_LOGIN_BYTES = 4096;
const MAX_USER_LENGTH = 1024;
const MAX_HOST_LENGTH = 253;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

type TransportFault = 'TLS' | 'LIMIT' | 'TIMEOUT' | 'CANCELLED' | null;

class MeteredTlsDuplex extends Duplex {
  readonly raw: TLSSocket;
  authorized = false;
  fault: TransportFault = null;
  private incomingBytes = 0;
  private connected = false;
  private readonly onConnect: () => void;

  constructor(raw: TLSSocket, onConnect: () => void, options?: DuplexOptions) {
    super(options);
    this.raw = raw;
    this.onConnect = onConnect;
    raw.pause();
    raw.on('secureConnect', this.onSecureConnect);
    raw.on('data', this.onData);
    raw.on('end', this.onEnd);
    raw.on('error', this.onError);
    raw.on('close', this.onClose);
    raw.on('timeout', this.onTimeout);
  }

  private readonly onSecureConnect = (): void => {
    this.authorized = this.raw.authorized;
    if (!this.authorized) {
      this.fail('TLS');
      return;
    }
    this.connected = true;
    this.onConnect();
  };

  private readonly onData = (chunk: Buffer): void => {
    this.incomingBytes += chunk.byteLength;
    if (this.incomingBytes > MAX_SESSION_BYTES) {
      this.fail('LIMIT');
      return;
    }
    if (!this.push(chunk)) this.raw.pause();
  };

  private readonly onEnd = (): void => {
    this.push(null);
  };

  private readonly onError = (error: NodeJS.ErrnoException): void => {
    if (!this.connected) {
      const code = error.code?.toUpperCase() ?? '';
      if (
        code.startsWith('ERR_TLS') ||
        code.startsWith('ERR_SSL') ||
        code.startsWith('ERR_OSSL') ||
        code.startsWith('CERT_') ||
        code.startsWith('SELF_SIGNED') ||
        code.startsWith('UNABLE_TO_VERIFY') ||
        code.startsWith('DEPTH_ZERO')
      ) {
        this.fault = 'TLS';
      } else if (code.includes('TIMEOUT')) {
        this.fault = 'TIMEOUT';
      }
    }
    if (!this.destroyed) this.destroy(new Error(this.fault ?? 'UNAVAILABLE'));
  };

  private readonly onClose = (): void => {
    if (!this.destroyed) this.destroy();
  };

  private readonly onTimeout = (): void => {
    this.fault = 'TIMEOUT';
    this.destroy(new Error('TIMEOUT'));
  };

  private fail(fault: 'TLS' | 'LIMIT'): void {
    this.fault = fault;
    this.raw.destroy();
    if (!this.destroyed) this.destroy(new Error(fault));
  }

  _read(): void {
    this.raw.resume();
  }

  _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (!this.connected || this.raw.destroyed) {
      callback(new Error('UNAVAILABLE'));
      return;
    }
    this.raw.write(chunk, encoding, callback);
  }

  _final(callback: (error?: Error | null) => void): void {
    this.raw.end(callback);
  }

  _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.raw.destroyed) this.raw.destroy();
    this.raw.off('secureConnect', this.onSecureConnect);
    this.raw.off('data', this.onData);
    this.raw.off('end', this.onEnd);
    this.raw.off('error', this.onError);
    this.raw.off('close', this.onClose);
    this.raw.off('timeout', this.onTimeout);
    callback(error);
  }

  setTimeout(milliseconds: number): this {
    this.raw.setTimeout(milliseconds);
    return this;
  }

  getCipher(): ReturnType<TLSSocket['getCipher']> {
    return this.raw.getCipher();
  }
}

function makeTlsTransport(state: { socket: MeteredTlsDuplex | null }): ImapTransport {
  return {
    connect(options: ImapTransportConnectOptions, onConnect) {
      if (!options.secure || options.tls || !validHost(options.host) || !validPort(options.port)) {
        throw new Error('TLS');
      }
      const socket = tls.connect({
        host: options.host,
        port: options.port,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ...(isIP(options.host) === 0 ? { servername: options.servername ?? options.host } : {}),
      });
      const wrapped = new MeteredTlsDuplex(socket, onConnect);
      state.socket = wrapped;
      return wrapped;
    },
  };
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function validHost(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_HOST_LENGTH ||
    CONTROL_CHARACTERS.test(value) ||
    /[\s/@?#\\]/u.test(value)
  ) {
    return false;
  }
  if (isIP(value) !== 0) return true;
  return value.split('.').every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u.test(label));
}

function validLogin(login: MailLogin): boolean {
  return (
    (login.kind === 'app-password' || login.kind === 'access-token') &&
    typeof login.value === 'string' &&
    Buffer.byteLength(login.value, 'utf8') > 0 &&
    Buffer.byteLength(login.value, 'utf8') <= MAX_LOGIN_BYTES &&
    !CONTROL_CHARACTERS.test(login.value)
  );
}

function validEndpoint(endpoint: MailEndpoint): boolean {
  return (
    typeof endpoint === 'object' &&
    endpoint !== null &&
    typeof endpoint.account === 'string' &&
    endpoint.account.length > 0 &&
    endpoint.account.length <= 256 &&
    !CONTROL_CHARACTERS.test(endpoint.account) &&
    typeof endpoint.user === 'string' &&
    endpoint.user.length > 0 &&
    endpoint.user.length <= MAX_USER_LENGTH &&
    !CONTROL_CHARACTERS.test(endpoint.user) &&
    validHost(endpoint.host) &&
    validPort(endpoint.port)
  );
}

function validFolder(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !CONTROL_CHARACTERS.test(value);
}

function sameFolder(left: string, right: string): boolean {
  return left.toUpperCase() === 'INBOX' && right.toUpperCase() === 'INBOX' ? true : left === right;
}

function safeFault(error: unknown, transportFault: TransportFault): MailFault {
  if (error instanceof MailProtocolError) return error.code;
  if (transportFault) return transportFault;
  if (typeof error === 'object' && error !== null) {
    const imapError = error as {
      authenticationFailed?: boolean;
      tlsFailed?: boolean;
      serverResponseCode?: string;
      responseStatus?: string;
      command?: string;
    };
    if (imapError.authenticationFailed || imapError.serverResponseCode === 'AUTHENTICATIONFAILED') return 'AUTH';
    if (imapError.tlsFailed) return 'TLS';
    if (imapError.responseStatus === 'NO' && ['LIST', 'LSUB', 'EXAMINE', 'SELECT'].includes(imapError.command?.toUpperCase() ?? '')) {
      return 'NO_ACCESS';
    }
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String((error as { code?: unknown }).code).toUpperCase();
    if (code.includes('AUTHENTICATION') || code === 'AUTH') return 'AUTH';
    if (code === 'MAILBOX_NOT_FOUND' || code === 'NONEXISTENT' || code === 'NOTFOUND') return 'NO_ACCESS';
    if (
      code.includes('LIMIT') ||
      code.includes('TOOLARGE') ||
      code.includes('TOO_LARGE') ||
      code.includes('LITERALTOOLARGE') ||
      code.includes('RESPONSETOOLARGE')
    ) {
      return 'LIMIT';
    }
    if (code.includes('TIMEOUT')) return 'TIMEOUT';
    if (code.startsWith('PARSERERROR') || code.includes('INVALIDRESPONSE') || code.includes('BODYSTRUCTURE')) {
      return 'PROTOCOL';
    }
  }
  return 'UNAVAILABLE';
}

function canonicalUidValidity(value: unknown): string | null {
  try {
    const parsed = typeof value === 'bigint' ? value : BigInt(String(value));
    if (parsed < 1n || parsed > 0xffff_ffffn) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function validUidNext(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xffff_ffff;
}

function listFolderSelectable(folder: { path: string; flags?: Set<string> }): boolean {
  return ![...(folder.flags ?? [])].some((flag) => flag.toLowerCase() === '\\noselect');
}

function messageDate(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value.length <= 256) return value;
  return null;
}

function flagsFrom(value: unknown): string[] | null {
  if (!(value instanceof Set)) return null;
  const flags = [...value];
  if (flags.some((flag) => typeof flag !== 'string' || flag.length > 256)) return null;
  return flags;
}

function containsSecret(value: unknown, secrets: readonly string[], seen = new Set<object>()): boolean {
  if (typeof value === 'string') {
    return secrets.some((secret) => value.includes(secret));
  }
  if (Buffer.isBuffer(value)) {
    return containsSecret(value.toString('utf8'), secrets);
  }
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Map) {
    for (const [key, nested] of value) {
      if (containsSecret(key, secrets, seen) || containsSecret(nested, secrets, seen)) return true;
    }
    return false;
  }
  if (value instanceof Set) {
    for (const nested of value) if (containsSecret(nested, secrets, seen)) return true;
    return false;
  }
  return Object.values(value).some((nested) => containsSecret(nested, secrets, seen));
}

function secretForms(login: MailLogin, user: string): string[] {
  const raw = login.value;
  const xoauth = Buffer.from(`user=${user}\u0001auth=Bearer ${raw}\u0001\u0001`, 'utf8').toString('base64');
  const forms = [raw, Buffer.from(raw, 'utf8').toString('base64'), xoauth];
  return [...new Set(forms.filter((value) => value.length >= 8))];
}

function metadataStructure(value: unknown): value is MessageStructureObject {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  return typeof (value as MessageStructureObject).type === 'string';
}

function unchangedMailbox(client: ImapFlow, initialValidity: string, initialExists: number): boolean {
  const mailbox = client.mailbox as MailboxObject | false | undefined;
  return Boolean(mailbox && canonicalUidValidity(mailbox.uidValidity) === initialValidity && mailbox.exists === initialExists);
}

function makeReader(): MailReader {
  async function run<T>(
    endpoint: MailEndpoint,
    login: MailLogin,
    signal: AbortSignal,
    operation: (client: ImapFlow) => Promise<T>,
  ): Promise<MailResult<T>> {
    if (!validEndpoint(endpoint) || !validLogin(login) || !(signal instanceof AbortSignal)) {
      return { ok: false, code: 'INPUT' };
    }
    if (signal.aborted) return { ok: false, code: 'CANCELLED' };

    const transportState: { socket: MeteredTlsDuplex | null } = { socket: null };
    const client = new ImapFlow({
      host: endpoint.host,
      port: endpoint.port,
      secure: true,
      auth: {
        user: endpoint.user,
        ...(login.kind === 'app-password' ? { pass: login.value } : { accessToken: login.value }),
      },
      logger: false,
      logRaw: false,
      emitLogs: false,
      disableCompression: true,
      disableAutoIdle: true,
      disableBinary: true,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      maxLineLength: 65_536,
      maxLiteralSize: 65_536,
      maxResponseSize: 262_144,
      maxResponseTokens: 8192,
      transport: makeTlsTransport(transportState),
    });

    let rejectCancellation: ((fault: MailFault) => void) | null = null;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancellation = (fault) => {
        client.close();
        transportState.socket?.destroy(new Error(fault));
        reject(fault);
      };
    });
    const onAbort = (): void => rejectCancellation?.('CANCELLED');
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => rejectCancellation?.('TIMEOUT'), MAX_SESSION_MS);
    timer.unref?.();

    const pending = client.connect().then(() => operation(client));
    pending.catch(() => undefined);
    try {
      const value = await Promise.race([pending, cancelled]);
      if (containsSecret(value, secretForms(login, endpoint.user))) {
        return { ok: false, code: 'PROTOCOL' };
      }
      return { ok: true, value };
    } catch (error) {
      const fault = typeof error === 'string' && isMailFault(error) ? error : null;
      return { ok: false, code: fault ?? safeFault(error, transportState.socket?.fault ?? null) };
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      client.close();
      transportState.socket?.destroy();
      await settleWithin(pending, 1000);
    }
  }

  return {
    list(endpoint, login, signal) {
      return run(endpoint, login, signal, async (client) => {
        const folders = await client.list();
        if (folders.length > MAX_FOLDERS) throw new MailProtocolError('LIMIT');
        return folders.map((folder) => {
          if (!validFolder(folder.path)) throw new MailProtocolError('PROTOCOL');
          return { path: folder.path, selectable: listFolderSelectable(folder) };
        });
      });
    },

    page(endpoint, login, folder, start, signal) {
      if (!validEndpoint(endpoint) || !validLogin(login)) {
        return Promise.resolve({ ok: false, code: 'INPUT' });
      }
      if (!validFolder(folder)) return Promise.resolve({ ok: false, code: 'INPUT' });
      return run(endpoint, login, signal, async (client) => {
        const folders = await client.list();
        const selectedFolder = folders.find((entry) => validFolder(entry.path) && sameFolder(entry.path, folder));
        if (!selectedFolder || !listFolderSelectable(selectedFolder)) throw new MailProtocolError('NO_ACCESS');
        const selectedScope: MailScope = { account: endpoint.account, folder: selectedFolder.path };

        const mailbox = await client.mailboxOpen(selectedFolder.path, { readOnly: true });
        const initialValidity = canonicalUidValidity(mailbox.uidValidity);
        if (
          mailbox.readOnly !== true ||
          !initialValidity ||
          !validUidNext(mailbox.uidNext) ||
          !Number.isInteger(mailbox.exists) ||
          mailbox.exists < 0
        ) {
          throw new MailProtocolError('PROTOCOL');
        }

        let changed = false;
        const onChanged = (): void => {
          changed = true;
        };
        client.on('expunge', onChanged);
        client.on('exists', onChanged);
        client.on('flags', onChanged);
        try {
          const window = calculateMailWindow(selectedScope, start, initialValidity, mailbox.uidNext);
          if (!window.ok) throw new MailProtocolError(window.code);
          const { through, scanned, next, reset } = window.value;
          if (!scanned) {
            if (changed || !unchangedMailbox(client, initialValidity, mailbox.exists)) {
              throw new MailProtocolError('CHANGED');
            }
            return {
              ...selectedScope,
              validity: initialValidity,
              through,
              scanned: null,
              items: [],
              next: null,
              reset,
            } satisfies MailPage;
          }

          const listed = await client.fetchAll(
            `${scanned.lo}:${scanned.hi}`,
            { uid: true, flags: true, internalDate: true, bodyStructure: true },
            { uid: true },
          );
          if (listed.length > MAX_MESSAGES_PER_PAGE) throw new MailProtocolError('LIMIT');

          const items: MailItem[] = [];
          const seen = new Set<number>();
          for (const summary of listed) {
            if (!Number.isInteger(summary.uid) || summary.uid < scanned.lo || summary.uid > scanned.hi) {
              throw new MailProtocolError('PROTOCOL');
            }
            if (seen.has(summary.uid)) throw new MailProtocolError('PROTOCOL');
            seen.add(summary.uid);

            const full = await client.fetchOne(
              summary.uid,
              {
                uid: true,
                flags: true,
                internalDate: true,
                bodyStructure: true,
                headers: MAIL_HEADER_FIELDS,
              },
              { uid: true },
            );
            if (full === false) throw new MailProtocolError('CHANGED');
            if (full.uid !== summary.uid || !flagsFrom(full.flags) || !metadataStructure(full.bodyStructure)) {
              throw new MailProtocolError('PROTOCOL');
            }
            if (!Buffer.isBuffer(full.headers)) throw new MailProtocolError('PROTOCOL');
            if (full.headers.byteLength > MAIL_MAX_HEADER_BYTES) throw new MailProtocolError('LIMIT');

            let metadata: Awaited<ReturnType<typeof decodeMailHeaders>>;
            try {
              metadata = await decodeMailHeaders(full.headers);
            } catch {
              throw new MailProtocolError('PROTOCOL');
            }
            const selection = selectPlainTextPart(full.bodyStructure);
            let body: MailItem['body'] = 'no-plain';
            let plain: string | null = null;
            if (selection.kind === 'unsupported') {
              body = 'unsupported';
            } else if (selection.kind === 'selected') {
              const selectedPart = selection.part;
              if (selectedPart.size !== null && selectedPart.size > MAIL_MAX_BODY_BYTES) {
                body = 'too-large';
              } else {
                const partFetch = await client.fetchOne(
                  summary.uid,
                  {
                    uid: true,
                    bodyParts: [{ key: selectedPart.key, maxLength: MAIL_MAX_BODY_BYTES }],
                  },
                  { uid: true },
                );
                if (partFetch === false || partFetch.uid !== summary.uid) {
                  throw new MailProtocolError('CHANGED');
                }
                const encoded = partFetch.bodyParts?.get(selectedPart.key);
                if (!Buffer.isBuffer(encoded)) throw new MailProtocolError('PROTOCOL');
                if (selectedPart.size !== null && encoded.byteLength < selectedPart.size) {
                  throw new MailProtocolError('CHANGED');
                }
                if (selectedPart.size === null && encoded.byteLength >= MAIL_MAX_BODY_BYTES) {
                  body = 'too-large';
                } else {
                  const decoded = await decodePlainTextPart(selectedPart, encoded);
                  body = decoded.body;
                  plain = decoded.plain;
                }
              }
            }

            const flags = flagsFrom(full.flags);
            if (!flags) throw new MailProtocolError('PROTOCOL');
            items.push({
              id: mailId(endpoint.account, { folder: selectedFolder.path, validity: initialValidity, uid: summary.uid }),
              uid: summary.uid,
              flags,
              ...metadata,
              date: metadata.date ?? messageDate(full.internalDate),
              plain,
              body,
            });
            if (changed) throw new MailProtocolError('CHANGED');
          }

          if (changed || !unchangedMailbox(client, initialValidity, mailbox.exists)) {
            throw new MailProtocolError('CHANGED');
          }
          const normalized = normalizeMailItems(selectedScope, initialValidity, scanned, items);
          if (!normalized.ok) throw new MailProtocolError(normalized.code);
          return {
            ...selectedScope,
            validity: initialValidity,
            through,
            scanned,
            items: normalized.value,
            next,
            reset,
          } satisfies MailPage;
        } finally {
          client.off('expunge', onChanged);
          client.off('exists', onChanged);
          client.off('flags', onChanged);
        }
      });
    },
  };
}

class MailProtocolError extends Error {
  constructor(readonly code: MailFault) {
    super(code);
  }
}

function isMailFault(value: string): value is MailFault {
  return ['INPUT', 'TLS', 'AUTH', 'NO_ACCESS', 'PROTOCOL', 'LIMIT', 'CHANGED', 'CANCELLED', 'TIMEOUT', 'UNAVAILABLE'].includes(value);
}

async function settleWithin(pending: Promise<unknown>, milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      resolve();
    }
    pending.then(finish, finish);
  });
}

export const mailReader: MailReader = makeReader();

export type { MailCursor, MailWatermark };
