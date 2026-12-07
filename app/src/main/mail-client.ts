import { isIP } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import { Duplex, type DuplexOptions } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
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
  validUid,
  validValidity,
} from './mail-page.js';
import { decodeMailHeaders, decodePlainTextPart, MAIL_MAX_BODY_BYTES, MAIL_MAX_HEADER_BYTES, selectPlainTextPart } from './mail-mime.js';
import { fetchUidMetadata, fetchUidWindow } from './mail-fetch.js';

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
  private resolveClosed!: () => void;
  readonly closeCompleted: Promise<void>;

  constructor(raw: TLSSocket, onConnect: () => void, options?: DuplexOptions) {
    super(options);
    this.raw = raw;
    this.onConnect = onConnect;
    this.closeCompleted = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    raw.pause();
    raw.on('secureConnect', this.onSecureConnect);
    raw.on('data', this.onData);
    raw.on('end', this.onEnd);
    raw.on('error', this.onError);
    raw.on('close', this.onClose);
    raw.on('timeout', this.onTimeout);
  }

  private readonly onSecureConnect = (): void => {
    if (this.destroyed || this.fault) return;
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
    if (this.destroyed || this.fault) return;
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
    this.raw.off('error', this.onError);
    this.raw.off('timeout', this.onTimeout);
    this.raw.off('close', this.onClose);
    this.resolveClosed();
    if (!this.destroyed) this.destroy();
  };

  private readonly onTimeout = (): void => {
    if (this.destroyed || this.fault) return;
    this.fault = 'TIMEOUT';
    this.destroy(new Error('TIMEOUT'));
  };

  private fail(fault: 'TLS' | 'LIMIT'): void {
    if (this.fault || this.destroyed) return;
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

function snapshotStart(value: unknown): MailStart | null {
  try {
    if (typeof value !== 'object' || value === null) return null;
    const start = value as MailStart;
    if (start.kind === 'full') return { kind: 'full' };
    if (start.kind === 'delta') {
      const since = start.since;
      if (!since || typeof since !== 'object') return null;
      return {
        kind: 'delta',
        since: { account: since.account, folder: since.folder, validity: since.validity, through: since.through },
      };
    }
    if (start.kind === 'continue') {
      const cursor = start.cursor;
      if (!cursor || typeof cursor !== 'object') return null;
      return {
        kind: 'continue',
        cursor: {
          account: cursor.account,
          folder: cursor.folder,
          validity: cursor.validity,
          through: cursor.through,
          nextUid: cursor.nextUid,
        },
      };
    }
  } catch {
    return null;
  }
  return null;
}

function validStartSnapshot(value: MailStart, scope: MailScope): boolean {
  if (value.kind === 'full') return true;
  if (value.kind === 'delta') {
    const since = value.since;
    return Boolean(
      since &&
      validFolder(since.folder) &&
      typeof since.account === 'string' &&
      since.account.length > 0 &&
      since.account.length <= 256 &&
      validValidity(since.validity) &&
      validUid(since.through, true) &&
      since.account === scope.account &&
      sameFolder(since.folder, scope.folder),
    );
  }
  const cursor = value.cursor;
  return Boolean(
    cursor &&
    validFolder(cursor.folder) &&
    typeof cursor.account === 'string' &&
    cursor.account.length > 0 &&
    cursor.account.length <= 256 &&
    validValidity(cursor.validity) &&
    validUid(cursor.through, true) &&
    validUid(cursor.nextUid) &&
    cursor.nextUid <= cursor.through + 1 &&
    cursor.account === scope.account &&
    sameFolder(cursor.folder, scope.folder),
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

function secretForms(login: MailLogin, user: string, host: string, port: number): string[] {
  const raw = login.value;
  const plain = Buffer.from(`\u0000${user}\u0000${raw}`, 'utf8').toString('base64');
  const xoauth = Buffer.from(`user=${user}\u0001auth=Bearer ${raw}\u0001\u0001`, 'utf8').toString('base64');
  const escapedUser = user.replaceAll('=', '=3D').replaceAll(',', '=2C');
  const oauthbearer = Buffer.from(
    `n,a=${escapedUser},\u0001host=${host}\u0001port=${port}\u0001auth=Bearer ${raw}\u0001\u0001`,
    'utf8',
  ).toString('base64');
  const escapedLogin = raw.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const forms = [raw, escapedLogin, Buffer.from(raw, 'utf8').toString('base64'), plain, xoauth, oauthbearer];
  return [...new Set(forms)];
}

function validMessageDate(value: unknown): boolean {
  return messageDate(value) !== null;
}

function normalizeFlags(flags: readonly string[]): string[] {
  return [...flags].sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()));
}

function sameFlags(left: readonly string[], right: readonly string[]): boolean {
  return isDeepStrictEqual(
    normalizeFlags(left).map((flag) => flag.toLowerCase()),
    normalizeFlags(right).map((flag) => flag.toLowerCase()),
  );
}

function validParameters(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, parameter]) => key.length <= 256 && typeof parameter === 'string' && parameter.length <= 4096);
}

function validBodyStructure(value: unknown): value is MessageStructureObject {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current.node !== 'object' || current.node === null || Array.isArray(current.node)) return false;
    visited += 1;
    if (visited > 128 || current.depth > 12) return false;
    const node = current.node as Record<string, unknown>;
    if (
      typeof node.type !== 'string' ||
      node.type.length === 0 ||
      node.type.length > 128 ||
      (node.part !== undefined && (typeof node.part !== 'string' || !/^\d+(?:\.\d+)*$/u.test(node.part))) ||
      (node.encoding !== undefined && (typeof node.encoding !== 'string' || node.encoding.length > 40)) ||
      (node.disposition !== undefined && (typeof node.disposition !== 'string' || node.disposition.length > 128)) ||
      (node.size !== undefined && (!Number.isSafeInteger(node.size) || (node.size as number) < 0)) ||
      !validParameters(node.parameters) ||
      !validParameters(node.dispositionParameters)
    )
      return false;
    if (node.childNodes !== undefined) {
      if (!Array.isArray(node.childNodes) || node.childNodes.length + visited > 128) return false;
      for (const child of node.childNodes) stack.push({ node: child, depth: current.depth + 1 });
    }
  }
  return true;
}

async function listFolders(client: ImapFlow, assertLive: () => void, inspect: (value: unknown) => void): Promise<MailFolder[]> {
  const folders = await client.list();
  assertLive();
  inspect(folders);
  if (!Array.isArray(folders) || folders.length > MAX_FOLDERS) throw new MailProtocolError('LIMIT');
  for (const folder of folders) if (!folder || !validFolder(folder.path)) throw new MailProtocolError('PROTOCOL');
  return folders.map((folder) => ({ path: folder.path, selectable: listFolderSelectable(folder) }));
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
    operation: (
      client: ImapFlow,
      endpoint: MailEndpoint,
      login: MailLogin,
      assertLive: () => void,
      inspect: (value: unknown) => void,
    ) => Promise<T>,
  ): Promise<MailResult<T>> {
    let requestEndpoint: MailEndpoint;
    let requestLogin: MailLogin;
    try {
      requestEndpoint = { account: endpoint.account, host: endpoint.host, port: endpoint.port, user: endpoint.user };
      requestLogin = { kind: login.kind, value: login.value } as MailLogin;
    } catch {
      return { ok: false, code: 'INPUT' };
    }
    if (!validEndpoint(requestEndpoint) || !validLogin(requestLogin) || !(signal instanceof AbortSignal)) {
      return { ok: false, code: 'INPUT' };
    }
    if (signal.aborted) return { ok: false, code: 'CANCELLED' };

    const forms = secretForms(requestLogin, requestEndpoint.user, requestEndpoint.host, requestEndpoint.port);

    const transportState: { socket: MeteredTlsDuplex | null } = { socket: null };
    const client = new ImapFlow({
      host: requestEndpoint.host,
      port: requestEndpoint.port,
      secure: true,
      auth: {
        user: requestEndpoint.user,
        ...(requestLogin.kind === 'app-password' ? { pass: requestLogin.value } : { accessToken: requestLogin.value }),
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
    let sessionFault: MailFault | null = null;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancellation = (fault) => {
        if (sessionFault) return;
        sessionFault = fault;
        try {
          client.close();
        } catch {
          // Keep the first fixed fault; the transport is destroyed below.
        }
        if (transportState.socket && !transportState.socket.destroyed) {
          transportState.socket.destroy(new Error(fault));
        }
        reject(fault);
      };
    });
    const onClientError = (error: Error): void => {
      rejectCancellation?.(safeFault(error, transportState.socket?.fault ?? null));
    };
    client.on('error', onClientError);
    const assertLive = (): void => {
      if (sessionFault) throw sessionFault;
    };
    const inspect = (value: unknown): void => {
      if (containsSecret(value, forms)) throw new MailProtocolError('PROTOCOL');
      assertLive();
    };
    const onAbort = (): void => rejectCancellation?.('CANCELLED');
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => rejectCancellation?.('TIMEOUT'), MAX_SESSION_MS);
    timer.unref?.();

    const pending = client.connect().then(() => {
      assertLive();
      return operation(client, requestEndpoint, requestLogin, assertLive, inspect);
    });
    pending.catch(() => undefined);
    try {
      const value = await Promise.race([pending, cancelled]);
      inspect(value);
      return { ok: true, value };
    } catch (error) {
      const fault = typeof error === 'string' && isMailFault(error) ? error : null;
      return { ok: false, code: fault ?? safeFault(error, transportState.socket?.fault ?? null) };
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      try {
        client.close();
      } catch {
        // Closing the dedicated transport is authoritative.
      }
      if (transportState.socket && !transportState.socket.destroyed) transportState.socket.destroy();
      await pending.then(
        () => undefined,
        () => undefined,
      );
      if (transportState.socket) await transportState.socket.closeCompleted;
      client.off('error', onClientError);
    }
  }

  return {
    list(endpoint, login, signal) {
      return run(endpoint, login, signal, async (client, _ep, _login, assertLive, inspect) => {
        return listFolders(client, assertLive, inspect);
      });
    },

    page(endpoint, login, folder, start, signal) {
      let requestEndpoint: MailEndpoint;
      let requestLogin: MailLogin;
      try {
        requestEndpoint = { account: endpoint.account, host: endpoint.host, port: endpoint.port, user: endpoint.user };
        requestLogin = { kind: login.kind, value: login.value } as MailLogin;
      } catch {
        return Promise.resolve({ ok: false, code: 'INPUT' });
      }
      const requestStart = snapshotStart(start);
      const requestFolder = folder;
      if (
        !validEndpoint(requestEndpoint) ||
        !validLogin(requestLogin) ||
        !validFolder(requestFolder) ||
        !requestStart ||
        !validStartSnapshot(requestStart, { account: requestEndpoint.account, folder: requestFolder })
      )
        return Promise.resolve({ ok: false, code: 'INPUT' });
      return run(requestEndpoint, requestLogin, signal, async (client, requestEndpoint, _login, assertLive, inspect) => {
        const folders = await listFolders(client, assertLive, inspect);
        const selectedFolder = folders.find((entry) => sameFolder(entry.path, requestFolder));
        if (!selectedFolder || !selectedFolder.selectable) throw new MailProtocolError('NO_ACCESS');
        const selectedScope: MailScope = { account: requestEndpoint.account, folder: selectedFolder.path };

        const mailbox = await client.mailboxOpen(selectedFolder.path, { readOnly: true });
        assertLive();
        inspect(mailbox);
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
        const initialReadOnly = mailbox.readOnly;
        const initialUidNext = mailbox.uidNext;
        const initialExists = mailbox.exists;

        let changed = false;
        const onChanged = (): void => {
          changed = true;
        };
        client.on('expunge', onChanged);
        client.on('exists', onChanged);
        client.on('flags', onChanged);
        try {
          const window = calculateMailWindow(selectedScope, requestStart, initialValidity, initialUidNext);
          if (!window.ok) throw new MailProtocolError(window.code);
          const { through, scanned, next, reset } = window.value;
          const items: MailItem[] = [];
          if (scanned) {
            const listed = await fetchUidWindow(client, mailbox, scanned.lo, scanned.hi, assertLive, inspect);
            if (!listed.ok) throw new MailProtocolError(listed.code);
            if (listed.rows.length > MAX_MESSAGES_PER_PAGE) throw new MailProtocolError('LIMIT');

            const candidates: Array<{
              full: (typeof listed.rows)[number];
              metadata: Awaited<ReturnType<typeof decodeMailHeaders>>;
              selection: ReturnType<typeof selectPlainTextPart>;
            }> = [];
            const seen = new Set<number>();
            for (const summaryRow of listed.rows) {
              assertLive();
              const summary = summaryRow.message;
              inspect(summary);
              if (!Number.isInteger(summary.uid) || summary.uid < scanned.lo || summary.uid > scanned.hi) {
                throw new MailProtocolError('PROTOCOL');
              }
              const summaryFlags = flagsFrom(summary.flags);
              if (!summaryFlags || !validMessageDate(summary.internalDate) || !validBodyStructure(summary.bodyStructure)) {
                throw new MailProtocolError('PROTOCOL');
              }
              const summarySelection = selectPlainTextPart(summary.bodyStructure);
              if (summarySelection.kind === 'invalid') throw new MailProtocolError('PROTOCOL');
              if (summarySelection.kind === 'selected') {
                const summaryRawSize = summaryRow.rawSizes.get(summarySelection.part.key);
                if (summaryRawSize === null || summaryRawSize === undefined || summaryRawSize !== summarySelection.part.size) {
                  throw new MailProtocolError('PROTOCOL');
                }
              }
              if (seen.has(summary.uid)) throw new MailProtocolError('PROTOCOL');
              seen.add(summary.uid);

              const fullRows = await fetchUidMetadata(client, mailbox, summary.uid, assertLive, inspect);
              if (!fullRows.ok) throw new MailProtocolError(fullRows.code);
              const fullRow = fullRows.rows[0];
              if (!fullRow) throw new MailProtocolError('CHANGED');
              const full = fullRow.message;
              const fullFlags = flagsFrom(full.flags);
              if (
                full.uid !== summary.uid ||
                !fullFlags ||
                !validMessageDate(full.internalDate) ||
                !validBodyStructure(full.bodyStructure)
              ) {
                throw new MailProtocolError('PROTOCOL');
              }
              const selection = selectPlainTextPart(full.bodyStructure);
              if (selection.kind === 'invalid') throw new MailProtocolError('PROTOCOL');
              if (selection.kind === 'selected') {
                const rawSize = fullRow.rawSizes.get(selection.part.key);
                const summaryRawSize = summaryRow.rawSizes.get(selection.part.key);
                if (rawSize === null || rawSize === undefined || summaryRawSize === null || summaryRawSize === undefined) {
                  throw new MailProtocolError('PROTOCOL');
                }
                if (rawSize !== selection.part.size) throw new MailProtocolError('PROTOCOL');
                if (summaryRawSize !== rawSize) throw new MailProtocolError('CHANGED');
              }
              if (
                !sameFlags(summaryFlags, fullFlags) ||
                !isDeepStrictEqual(summary.bodyStructure, full.bodyStructure) ||
                messageDate(summary.internalDate) !== messageDate(full.internalDate)
              ) {
                throw new MailProtocolError('CHANGED');
              }
              if (!Buffer.isBuffer(full.headers)) throw new MailProtocolError('PROTOCOL');
              if (full.headers.byteLength > MAIL_MAX_HEADER_BYTES) throw new MailProtocolError('LIMIT');

              let metadata: Awaited<ReturnType<typeof decodeMailHeaders>>;
              try {
                metadata = await decodeMailHeaders(full.headers);
                assertLive();
                inspect(metadata);
              } catch {
                throw new MailProtocolError('PROTOCOL');
              }
              candidates.push({ full: fullRow, metadata, selection });
            }

            // All rows and both metadata phases are validated before the first MIME part is read.
            for (const candidate of candidates) {
              assertLive();
              const { full: fullRow, metadata, selection } = candidate;
              const full = fullRow.message;
              const uid = full.uid;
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
                    uid,
                    {
                      uid: true,
                      bodyParts: [{ key: selectedPart.key, maxLength: MAIL_MAX_BODY_BYTES }],
                    },
                    { uid: true },
                  );
                  assertLive();
                  inspect(partFetch);
                  if (partFetch === false || partFetch.uid !== uid) {
                    throw new MailProtocolError('CHANGED');
                  }
                  const encoded = partFetch.bodyParts?.get(selectedPart.key);
                  if (!Buffer.isBuffer(encoded)) throw new MailProtocolError('PROTOCOL');
                  if (encoded.byteLength !== selectedPart.size) {
                    throw new MailProtocolError('CHANGED');
                  }
                  const decoded = await decodePlainTextPart(selectedPart, encoded);
                  assertLive();
                  inspect(decoded);
                  body = decoded.body;
                  plain = decoded.plain;
                }
              }

              const flags = flagsFrom(full.flags);
              if (!flags) throw new MailProtocolError('PROTOCOL');
              items.push({
                id: mailId(requestEndpoint.account, { folder: selectedFolder.path, validity: initialValidity, uid }),
                uid,
                flags: normalizeFlags(flags),
                ...metadata,
                date: metadata.date ?? messageDate(full.internalDate),
                plain,
                body,
              });
            }
          }

          if (changed || !unchangedMailbox(client, initialValidity, initialExists)) throw new MailProtocolError('CHANGED');
          const confirmation = await client.mailboxOpen(selectedFolder.path, { readOnly: true });
          assertLive();
          inspect(confirmation);
          if (
            changed ||
            confirmation.readOnly !== initialReadOnly ||
            confirmation.readOnly !== true ||
            canonicalUidValidity(confirmation.uidValidity) !== initialValidity ||
            confirmation.exists !== initialExists ||
            !validUidNext(confirmation.uidNext) ||
            confirmation.uidNext < initialUidNext ||
            !unchangedMailbox(client, initialValidity, initialExists)
          ) {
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

export const mailReader: MailReader = makeReader();

export type { MailCursor, MailWatermark };
