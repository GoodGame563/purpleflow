import tls, { type TLSSocket } from 'node:tls';
import { once } from 'node:events';
import { Buffer } from 'node:buffer';
import type { AddressInfo } from 'node:net';

export type FixtureMessage = {
  uid: number;
  flags?: string[];
  headers: string;
  bodyStructure: string;
  bodyParts: Record<string, Buffer>;
};

export type ImapFixtureOptions = {
  key: Buffer;
  cert: Buffer;
  password: string;
  user?: string;
  folder?: string;
  uidValidity?: number;
  uidNext?: number;
  messages?: FixtureMessage[];
  greetingDelayMs?: number;
  handshakeDelayMs?: number;
  fetchDelayMs?: number;
  responseFloodBytes?: number;
};

export type ImapFixture = {
  readonly port: number;
  readonly commands: string[];
  readonly mutated: string[];
  readonly authenticationMethods: string[];
  readonly fetchCategories: string[];
  readonly requestedBodyParts: string[];
  close(): Promise<void>;
};

const DEFAULT_HEADERS = [
  'Message-ID: <fixture-1@example.test>',
  'References: <root@example.test> <parent@example.test>',
  'In-Reply-To: <parent@example.test>',
  'From: =?UTF-8?B?0JrQsNC30L3QsA==?= <sender@example.test>',
  'Subject: =?UTF-8?B?0J/RgNC40LLQtdGC?=',
  'Date: Wed, 02 Dec 2026 12:34:56 +0000',
  '',
  '',
].join('\r\n');

function quote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export async function startImapFixture(options: ImapFixtureOptions): Promise<ImapFixture> {
  const commands: string[] = [];
  const mutated: string[] = [];
  const authenticationMethods: string[] = [];
  const fetchCategories: string[] = [];
  const requestedBodyParts: string[] = [];
  const messages = options.messages ?? [
    {
      uid: 1,
      flags: [],
      headers: DEFAULT_HEADERS,
      bodyStructure: `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${Buffer.byteLength('Привет, мир!')} 2)("APPLICATION" "OCTET-STREAM" ("NAME" "fixture.bin") NIL NIL "BASE64" 8) "MIXED" ("BOUNDARY" "fixture") NIL NIL)`,
      bodyParts: { '1': Buffer.from('Привет, мир!', 'utf8'), '2': Buffer.from('attachment') },
    },
  ];
  const fixtureUser = options.user ?? 'reader@example.test';
  const server = tls.createServer(
    {
      key: options.key,
      cert: options.cert,
      ...(options.handshakeDelayMs
        ? {
            SNICallback: (_servername, callback) => {
              const context = tls.createSecureContext({ key: options.key, cert: options.cert });
              setTimeout(() => callback(null, context), options.handshakeDelayMs).unref?.();
            },
          }
        : {}),
    },
    (socket) => {
      handleConnection(
        socket,
        options,
        fixtureUser,
        messages,
        commands,
        mutated,
        authenticationMethods,
        fetchCategories,
        requestedBodyParts,
      );
    },
  );
  server.on('tlsClientError', () => undefined);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;

  return {
    port: address.port,
    commands,
    mutated,
    authenticationMethods,
    fetchCategories,
    requestedBodyParts,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function handleConnection(
  socket: TLSSocket,
  options: ImapFixtureOptions,
  user: string,
  messages: FixtureMessage[],
  commands: string[],
  mutated: string[],
  authenticationMethods: string[],
  fetchCategories: string[],
  requestedBodyParts: string[],
): void {
  let authenticated = false;
  let selected = false;
  let challengeHandler: ((response: string) => void) | null = null;
  let buffer = Buffer.alloc(0);
  const folder = options.folder ?? 'INBOX';
  setTimeout(() => {
    if (!socket.destroyed) {
      socket.write('* OK loopback IMAP fixture ready\r\n');
      if (options.responseFloodBytes && options.responseFloodBytes > 0) {
        const line = '* 0 RECENT\r\n';
        const repeated = line.repeat(Math.ceil(options.responseFloodBytes / Buffer.byteLength(line)));
        socket.write(repeated.slice(0, options.responseFloodBytes));
      }
    }
  }, options.greetingDelayMs ?? 0).unref?.();

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const end = buffer.indexOf('\r\n');
      if (end < 0) return;
      const line = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 2);
      if (challengeHandler) {
        const accept = challengeHandler;
        challengeHandler = null;
        accept(line);
        continue;
      }
      const parts = line.match(/^(\S+)\s+(.*)$/u);
      if (!parts) {
        socket.destroy();
        return;
      }
      const tag = parts[1] ?? '';
      const rest = parts[2] ?? '';
      const commandMatch = rest.match(/^([A-Za-z]+)(?:\s+(.*))?$/u);
      const command = (commandMatch?.[1] ?? '').toUpperCase();
      const args = commandMatch?.[2] ?? '';
      commands.push(command);
      handleCommand(socket, tag, command, args, {
        options,
        user,
        folder,
        messages,
        commands,
        mutated,
        authenticationMethods,
        fetchCategories,
        requestedBodyParts,
        isAuthenticated: () => authenticated,
        setAuthenticated: (value) => {
          authenticated = value;
        },
        isSelected: () => selected,
        setSelected: (value) => {
          selected = value;
        },
        setChallengeHandler: (handler) => {
          challengeHandler = handler;
        },
      });
    }
  });
}

function handleCommand(
  socket: TLSSocket,
  tag: string,
  command: string,
  args: string,
  state: {
    options: ImapFixtureOptions;
    user: string;
    folder: string;
    messages: FixtureMessage[];
    commands: string[];
    mutated: string[];
    authenticationMethods: string[];
    fetchCategories: string[];
    requestedBodyParts: string[];
    isAuthenticated(): boolean;
    setAuthenticated(value: boolean): void;
    isSelected(): boolean;
    setSelected(value: boolean): void;
    setChallengeHandler(handler: ((response: string) => void) | null): void;
  },
): void {
  const send = (line: string): void => {
    socket.write(`${line}\r\n`);
  };
  const okay = (text = 'OK'): void => send(`${tag} ${text}`);
  const no = (text = 'NO'): void => send(`${tag} ${text}`);
  const quotedFolder = quote(state.folder);

  switch (command) {
    case 'CAPABILITY':
      send('* CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=XOAUTH2');
      okay('OK CAPABILITY completed');
      return;
    case 'AUTHENTICATE': {
      const [mechanism, initial] = args.split(/\s+/u);
      state.authenticationMethods.push(mechanism?.toUpperCase() ?? 'UNKNOWN');
      if (mechanism?.toUpperCase() === 'PLAIN') {
        if (initial) {
          if (verifyPlain(initial, state.user, state.options.password)) state.setAuthenticated(true);
          okay(state.isAuthenticated() ? 'OK AUTHENTICATE completed' : 'NO authentication failed');
          return;
        }
        send('+');
        state.setChallengeHandler((response) => {
          if (verifyPlain(response, state.user, state.options.password)) state.setAuthenticated(true);
          okay(state.isAuthenticated() ? 'OK AUTHENTICATE completed' : 'NO authentication failed');
        });
        return;
      }
      if (mechanism?.toUpperCase() === 'XOAUTH2') {
        send('+');
        state.setChallengeHandler((response) => {
          const decoded = Buffer.from(response.trim(), 'base64').toString('utf8');
          const expected = `user=${state.user}\u0001auth=Bearer ${state.options.password}\u0001\u0001`;
          if (decoded === expected) state.setAuthenticated(true);
          okay(state.isAuthenticated() ? 'OK AUTHENTICATE completed' : 'NO authentication failed');
        });
        return;
      }
      no('NO unsupported authentication');
      return;
    }
    case 'LOGIN': {
      state.authenticationMethods.push('LOGIN');
      const fields = args.match(/^"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"$/u);
      const loginUser = fields?.[1]?.replaceAll('\\"', '"').replaceAll('\\\\', '\\');
      const password = fields?.[2]?.replaceAll('\\"', '"').replaceAll('\\\\', '\\');
      if (loginUser === state.user && password === state.options.password) state.setAuthenticated(true);
      okay(state.isAuthenticated() ? 'OK LOGIN completed' : 'NO authentication failed');
      return;
    }
    case 'LIST':
    case 'LSUB':
      if (!state.isAuthenticated()) {
        no('NO authentication required');
        return;
      }
      send(`* ${command} (\\HasNoChildren) "/" ${quotedFolder}`);
      okay(`OK ${command} completed`);
      return;
    case 'EXAMINE':
      if (!state.isAuthenticated()) {
        no('NO authentication required');
        return;
      }
      if (!args.toUpperCase().includes(state.folder.toUpperCase())) {
        no('NO folder unavailable');
        return;
      }
      state.setSelected(true);
      send('* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)');
      send('* OK [PERMANENTFLAGS ()] read-only fixture');
      send(`* ${state.messages.length} EXISTS`);
      send('* 0 RECENT');
      send(`* OK [UIDVALIDITY ${state.options.uidValidity ?? 17}] UIDs valid`);
      send(`* OK [UIDNEXT ${state.options.uidNext ?? 2}] predicted next UID`);
      okay('OK [READ-ONLY] EXAMINE completed');
      return;
    case 'UID':
      if (!state.isSelected() || !state.isAuthenticated()) {
        no('NO mailbox not selected');
        return;
      }
      if (/^FETCH\b/iu.test(args)) {
        const query = args.toUpperCase();
        const categories = [
          query.includes('BODYSTRUCTURE') ? 'STRUCTURE' : '',
          query.includes('HEADER.FIELDS') ? 'HEADERS' : '',
          /BODY(?:\.PEEK)?\[\d/u.test(query) ? 'TEXT_PART' : '',
          query.includes('BODY[]') || query.includes('SOURCE') ? 'SOURCE' : '',
        ].filter(Boolean);
        state.fetchCategories.push(categories.join('+'));
        setTimeout(() => {
          if (!socket.destroyed) {
            handleFetch(socket, tag, args.replace(/^FETCH\s+/iu, ''), state, send, okay, no);
          }
        }, state.options.fetchDelayMs ?? 0).unref?.();
        return;
      }
      no('NO unsupported UID operation');
      return;
    case 'CLOSE':
    case 'STORE':
    case 'EXPUNGE':
    case 'APPEND':
    case 'COPY':
    case 'MOVE':
    case 'SEARCH':
      state.mutated.push(command);
      no('NO mutation forbidden');
      return;
    case 'LOGOUT':
      send('* BYE closing fixture');
      okay('OK LOGOUT completed');
      socket.end();
      return;
    default:
      no('NO unsupported command');
  }
}

function verifyPlain(encoded: string, user: string, password: string): boolean {
  try {
    const [authzid, authcid, secret] = Buffer.from(encoded, 'base64').toString('utf8').split('\u0000');
    return authzid === '' && authcid === user && secret === password;
  } catch {
    return false;
  }
}

function handleFetch(
  socket: TLSSocket,
  tag: string,
  args: string,
  state: {
    folder: string;
    messages: FixtureMessage[];
    requestedBodyParts: string[];
  },
  send: (line: string) => void,
  okay: (text?: string) => void,
  no: (text?: string) => void,
): void {
  const range = args.match(/^([^\s]+)\s+\((.*)\)$/u);
  if (!range) {
    no('NO malformed FETCH');
    return;
  }
  const query = range[2] ?? '';
  const uidRange = (range[1] ?? '').split(':').map(Number);
  const lo = Math.min(...uidRange);
  const hi = Math.max(...uidRange);
  const entries = state.messages.filter((message) => message.uid >= lo && message.uid <= hi);
  const hasBodyStructure = /BODYSTRUCTURE/iu.test(query);
  const headersRequest = /HEADER\.FIELDS\s*\(([^)]*)\)/iu.exec(query);
  const partRequest = /BODY(?:\.PEEK)?\[([\d.]+)\]/iu.exec(query);

  for (const message of entries) {
    let fields = `UID ${message.uid}`;
    if (/\bFLAGS\b/iu.test(query)) fields += ` FLAGS (${(message.flags ?? []).join(' ')})`;
    if (/INTERNALDATE/iu.test(query)) fields += ' INTERNALDATE "02-Dec-2026 12:34:56 +0000"';
    if (hasBodyStructure) fields += ` BODYSTRUCTURE ${message.bodyStructure}`;

    if (headersRequest) {
      const requested = (headersRequest[1] ?? '').toLowerCase().split(/\s+/u).filter(Boolean);
      const selectedHeaders = message.headers.split('\r\n').filter((line) => {
        const field = line.split(':', 1)[0]?.toLowerCase();
        return field && requested.includes(field);
      });
      const headerBytes = Buffer.from(`${selectedHeaders.join('\r\n')}\r\n\r\n`, 'utf8');
      fields += ` BODY[HEADER.FIELDS (${requested.map((name) => name.toUpperCase()).join(' ')})] {${headerBytes.byteLength}}`;
      send(`* ${message.uid} FETCH (${fields}`);
      socket.write(headerBytes);
      socket.write(')\r\n');
      continue;
    }

    if (partRequest) {
      const part = partRequest[1] ?? '';
      state.requestedBodyParts.push(part);
      const body = message.bodyParts[part];
      if (!body) {
        no('NO missing body section');
        return;
      }
      fields += ` BODY[${part}] {${body.byteLength}}`;
      send(`* ${message.uid} FETCH (${fields}`);
      socket.write(body);
      socket.write(')\r\n');
      continue;
    }

    send(`* ${message.uid} FETCH (${fields})`);
  }
  okay('OK FETCH completed');
}
