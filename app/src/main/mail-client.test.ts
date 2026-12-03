import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import tls from 'node:tls';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after, before } from 'node:test';
import { startImapFixture, type ImapFixture } from './testing/imap-server.js';
import type { MailStart } from './mail-page.js';
import type { MailLogin } from './mail-client.js';
import { selectPlainTextPart } from './mail-mime.js';

const openssl = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
const worker = fileURLToPath(new URL('./testing/mail-reader-worker.ts', import.meta.url));
const fakeUser = 'reader@example.test';
const fakePassword = 'fake-app-secret-canary-123456';
const fakeToken = 'fake-access-token-canary-987654';

type WorkerRequest = {
  mode: 'list' | 'page';
  endpoint: { account: string; host: string; port: number; user: string };
  login: { kind: 'app-password' | 'access-token'; value: string };
  folder?: string;
  start?: MailStart;
  abortAfterMs?: number;
};

let temporaryRoot = '';
let caPath = '';
let sessionTimeoutHook = '';
let correctFixture: ImapFixture;
let wrongNameFixture: ImapFixture;

function runOpenSsl(args: string[], cwd: string): void {
  const result = spawnSync(openssl, args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.error, undefined, 'OpenSSL command could not start');
  assert.equal(result.status, 0, 'OpenSSL could not create the private TLS fixture');
}

async function createCertificates(): Promise<{
  ca: Buffer;
  correctKey: Buffer;
  correctCert: Buffer;
  wrongNameKey: Buffer;
  wrongNameCert: Buffer;
}> {
  assert.ok(resolve(openssl).toLowerCase().startsWith('c:\\program files\\git\\'), 'unexpected OpenSSL executable');
  const directory = await mkdtemp(join(tmpdir(), 'harness-mail-private-'));
  temporaryRoot = await realpath(directory);
  await writeFile(join(temporaryRoot, '.mail-test-private'), 'owned test fixture');
  sessionTimeoutHook = join(temporaryRoot, 'session-timeout-hook.mjs');
  // This child-only hook shortens the production timeout in isolated workers; production code stays at 60 seconds.
  await writeFile(
    sessionTimeoutHook,
    'const realSetTimeout = globalThis.setTimeout; globalThis.setTimeout = (callback, delay, ...args) => realSetTimeout(callback, delay === 60000 ? 3000 : delay, ...args);\n',
  );
  await writeFile(
    join(temporaryRoot, 'ca.cnf'),
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=v3_ca\n[dn]\nCN=Harness-Mail-Fixture-CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n',
  );
  runOpenSsl(
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'ca.cnf', '-keyout', 'ca.key', '-out', 'ca.pem'],
    temporaryRoot,
  );
  runOpenSsl(
    ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', 'server.key', '-out', 'server.csr'],
    temporaryRoot,
  );
  await writeFile(
    join(temporaryRoot, 'server.ext'),
    'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n',
  );
  runOpenSsl(
    [
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      'server.pem',
      '-days',
      '1',
      '-sha256',
      '-extfile',
      'server.ext',
    ],
    temporaryRoot,
  );
  runOpenSsl(
    ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=wrong.example', '-keyout', 'wrong-name.key', '-out', 'wrong-name.csr'],
    temporaryRoot,
  );
  await writeFile(
    join(temporaryRoot, 'wrong-name.ext'),
    'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:wrong.example\n',
  );
  runOpenSsl(
    [
      'x509',
      '-req',
      '-in',
      'wrong-name.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      'wrong-name.pem',
      '-days',
      '1',
      '-sha256',
      '-extfile',
      'wrong-name.ext',
    ],
    temporaryRoot,
  );

  caPath = join(temporaryRoot, 'ca.pem');
  const certificateCheck = spawnSync(openssl, ['verify', '-CAfile', 'ca.pem', 'server.pem'], {
    cwd: temporaryRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(certificateCheck.status, 0, 'OpenSSL rejected the generated loopback certificate');
  return {
    ca: await readFile(caPath),
    correctKey: await readFile(join(temporaryRoot, 'server.key')),
    correctCert: await readFile(join(temporaryRoot, 'server.pem')),
    wrongNameKey: await readFile(join(temporaryRoot, 'wrong-name.key')),
    wrongNameCert: await readFile(join(temporaryRoot, 'wrong-name.pem')),
  };
}

async function runWorker(
  fixture: ImapFixture,
  request: Omit<WorkerRequest, 'endpoint'> & { endpoint?: Partial<WorkerRequest['endpoint']> },
  trust = true,
  killAfterMs = 8000,
  shortenSessionTimer = false,
): Promise<{ result: Record<string, unknown>; stdout: string; stderr: string; elapsedMs: number }> {
  const input: WorkerRequest = {
    ...request,
    endpoint: {
      account: 'mail-account-test',
      host: '127.0.0.1',
      port: fixture.port,
      user: fakeUser,
      ...request.endpoint,
    },
  } as WorkerRequest;
  const env = { ...process.env };
  if (trust) env.NODE_EXTRA_CA_CERTS = caPath;
  else delete env.NODE_EXTRA_CA_CERTS;
  if (shortenSessionTimer) env.NODE_OPTIONS = `--import=${pathToFileURL(sessionTimeoutHook).href}`;

  const child = spawn(process.execPath, ['--import', 'tsx', worker], {
    cwd: process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  const killTimer = setTimeout(() => child.kill(), killAfterMs);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const started = Date.now();
  child.stdin.end(JSON.stringify(input));
  let status: number | null;
  try {
    [status] = (await once(child, 'close')) as [number | null];
  } finally {
    clearTimeout(killTimer);
  }
  const elapsedMs = Date.now() - started;
  assert.equal(status, 0, `private worker exited unsuccessfully (stderr length ${stderr.length})`);
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    assert.fail(`private worker did not return JSON (stdout length ${stdout.length})`);
  }
  return { result, stdout, stderr, elapsedMs };
}

async function taggedCommand(socket: tls.TLSSocket, tag: string, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = '';
    const timer = setTimeout(() => finish(new Error(`fixture-command-timeout-${tag}`)), 3000);
    const onData = (chunk: Buffer): void => {
      response += chunk.toString('utf8');
      if (response.startsWith(`${tag} `) || response.includes(`\r\n${tag} `)) finish();
    };
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      if (error) reject(error);
      else resolve(response);
    };
    socket.on('data', onData);
    socket.write(`${tag} ${command}\r\n`);
  });
}

async function runMutationWorker(fixture: ImapFixture): Promise<Record<string, unknown>> {
  const script = [
    "import { createInterface } from 'node:readline';",
    "import { mailReader } from './app/src/main/mail-client.ts';",
    'const lines=createInterface({input:process.stdin}); const iterator=lines[Symbol.asyncIterator]();',
    'const request=JSON.parse((await iterator.next()).value); const controller=new AbortController();',
    "const pending=mailReader.page(request.endpoint,request.login,'INBOX',request.start,controller.signal);",
    "process.stdout.write('READY\\n'); await iterator.next(); lines.close();",
    "request.endpoint.account='changed-account'; request.endpoint.user='changed-user@example.test';",
    "request.login.value='changed-secret'; request.start.kind='continue'; request.start.cursor={account:'changed-account',folder:'INBOX',validity:'1',through:0,nextUid:1};",
    "const result=await pending; process.stdout.write('RESULT:'+JSON.stringify(result));",
  ].join('\n');
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: caPath };
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  const killTimer = setTimeout(() => child.kill(), 8000);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.write(
    JSON.stringify({
      endpoint: { account: 'original-account', host: '127.0.0.1', port: fixture.port, user: fakeUser },
      login: { kind: 'app-password', value: fakePassword },
      start: { kind: 'full' },
    }) + '\n',
  );
  const started = Date.now();
  while (!stdout.includes('READY\n')) {
    if (Date.now() - started > 6000) throw new Error(`mutation-worker-not-ready; stderr length ${stderr.length}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  await fixture.waitForBarrier('greeting');
  child.stdin.end('mutate\n');
  fixture.releaseBarrier('greeting');
  const [status] = (await once(child, 'close')) as [number | null];
  clearTimeout(killTimer);
  assert.equal(status, 0, `private mutation worker failed (stderr length ${stderr.length})`);
  const match = stdout.match(/RESULT:(\{.*\})$/su);
  assert.ok(match, `private mutation worker returned no result (stdout length ${stdout.length})`);
  return JSON.parse(match[1]!) as Record<string, unknown>;
}

function valueOf<T>(result: Record<string, unknown>): T {
  assert.equal(result.ok, true, `reader returned ${String(result.code ?? 'unknown')}`);
  return result.value as T;
}

before(async () => {
  const certs = await createCertificates();
  correctFixture = await startImapFixture({
    key: certs.correctKey,
    cert: certs.correctCert,
    password: fakePassword,
  });
  wrongNameFixture = await startImapFixture({
    key: certs.wrongNameKey,
    cert: certs.wrongNameCert,
    password: fakePassword,
  });
});

after(async () => {
  await Promise.all([correctFixture?.close(), wrongNameFixture?.close()]);
  if (temporaryRoot) {
    const markerPath = join(temporaryRoot, '.mail-test-private');
    const resolved = await realpath(temporaryRoot);
    const expectedParent = await realpath(tmpdir());
    assert.ok(resolved.startsWith(`${expectedParent}${process.platform === 'win32' ? '\\' : '/'}`));
    assert.equal(await readFile(markerPath, 'utf8'), 'owned test fixture');
    await rm(resolved, { recursive: true, force: false });
  }
});

test('real TLS IMAP list and page use read-only UID windows and decode text safely', async () => {
  const listed = await runWorker(correctFixture, {
    mode: 'list',
    login: { kind: 'app-password', value: fakePassword },
  });
  assert.equal(listed.result.ok, true, `list returned ${String(listed.result.code)}; stderr=${listed.stderr}`);
  const folders = valueOf<Array<{ path: string; selectable: boolean }>>(listed.result);
  assert.deepEqual(folders, [{ path: 'INBOX', selectable: true }]);

  const read = await runWorker(correctFixture, {
    mode: 'page',
    folder: 'inbox',
    start: { kind: 'full' },
    login: { kind: 'app-password', value: fakePassword },
  });
  const page = valueOf<{
    account: string;
    folder: string;
    validity: string;
    through: number;
    scanned: { lo: number; hi: number } | null;
    items: Array<{
      uid: number;
      subject: string;
      from: string[];
      plain: string | null;
      body: string;
      messageId: string | null;
      references: string[];
    }>;
    next: unknown;
    reset: boolean;
  }>(read.result);
  assert.equal(page.folder, 'INBOX');
  assert.equal(page.validity, '17');
  assert.equal(page.through, 1);
  assert.deepEqual(page.scanned, { lo: 1, hi: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.subject, 'Привет');
  assert.deepEqual(page.items[0]?.from, ['sender@example.test']);
  assert.equal(page.items[0]?.plain, 'Привет, мир!\n');
  assert.equal(page.items[0]?.body, 'text');
  assert.equal(page.items[0]?.messageId, '<fixture-1@example.test>');
  assert.deepEqual(page.items[0]?.references, ['<root@example.test>', '<parent@example.test>']);
  assert.equal(page.items[0]?.uid, 1);
  assert.equal(read.stdout.includes(fakePassword), false);
  assert.equal(read.stderr.includes(fakePassword), false);
  assert.deepEqual(correctFixture.mutated, []);
  assert.ok(correctFixture.authenticationMethods.includes('PLAIN'));
  assert.ok(correctFixture.fetchCategories.some((category) => category.split('+').includes('STRUCTURE')));
  assert.ok(correctFixture.fetchCategories.some((category) => category.split('+').includes('HEADERS')));
  assert.ok(correctFixture.fetchCategories.some((category) => category.split('+').includes('TEXT_PART')));
  assert.ok(correctFixture.fetchCategories.every((category) => !category.includes('SOURCE')));
  assert.ok(correctFixture.bodyRequestModes.length > 0);
  assert.ok(correctFixture.bodyRequestModes.every((mode) => mode === 'PEEK'));
  assert.deepEqual(correctFixture.seenMutations, []);
  assert.deepEqual(correctFixture.requestedBodyParts, ['1']);
});

test('access tokens use XOAUTH2 and duplicate Message-ID values remain separate UIDs', async () => {
  const fixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakeToken,
    messages: [
      {
        uid: 3,
        headers: 'Message-ID: <duplicate@example.test>\r\nSubject: First\r\n\r\n',
        bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 5 1)',
        bodyParts: { '1': Buffer.from('first') },
      },
      {
        uid: 7,
        headers: 'Message-ID: <duplicate@example.test>\r\nSubject: Second\r\n\r\n',
        bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 6 1)',
        bodyParts: { '1': Buffer.from('second') },
      },
    ],
    uidNext: 8,
  });
  try {
    const read = await runWorker(fixture, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'access-token', value: fakeToken },
    });
    const page = valueOf<{ items: Array<{ id: string; uid: number; messageId: string | null }> }>(read.result);
    assert.deepEqual(
      page.items.map(({ uid }) => uid),
      [3, 7],
    );
    assert.notEqual(page.items[0]?.id, page.items[1]?.id);
    assert.equal(page.items[0]?.messageId, page.items[1]?.messageId);
    assert.ok(fixture.authenticationMethods.includes('XOAUTH2'));
    assert.deepEqual(fixture.mutated, []);
  } finally {
    await fixture.close();
  }
});

test('untrusted CA and trusted certificate with the wrong IP SAN fail before AUTH', async () => {
  const commandCount = correctFixture.commands.length;
  const untrusted = await runWorker(
    correctFixture,
    {
      mode: 'list',
      login: { kind: 'app-password', value: fakePassword },
    },
    false,
  );
  assert.deepEqual(untrusted.result, { ok: false, code: 'TLS' });
  assert.equal(correctFixture.commands.length, commandCount);

  const wrongNameCommandCount = wrongNameFixture.commands.length;
  const wrongName = await runWorker(
    wrongNameFixture,
    {
      mode: 'list',
      login: { kind: 'app-password', value: fakePassword },
    },
    true,
  );
  assert.deepEqual(wrongName.result, { ok: false, code: 'TLS' });
  assert.equal(wrongNameFixture.commands.length, wrongNameCommandCount);
});

test('abort during a stalled TLS handshake closes the connection before IMAP authentication', async () => {
  const fixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    handshakeDelayMs: 4000,
  });
  try {
    const aborted = await runWorker(
      fixture,
      {
        mode: 'list',
        login: { kind: 'app-password', value: fakePassword },
        endpoint: { host: 'localhost' },
        abortAfterMs: 100,
      },
      true,
    );
    assert.deepEqual(aborted.result, { ok: false, code: 'CANCELLED' });
    assert.ok(aborted.elapsedMs < 3000);
    assert.deepEqual(fixture.commands, []);
    assert.deepEqual(fixture.authenticationMethods, []);
  } finally {
    await fixture.close();
  }
});

test('authentication refusal remains an AUTH fault and a session byte flood is bounded', async () => {
  const rejected = await runWorker(correctFixture, {
    mode: 'list',
    login: { kind: 'app-password', value: 'wrong-fake-password-canary-123' },
  });
  assert.deepEqual(rejected.result, { ok: false, code: 'AUTH' });
  assert.equal(rejected.stdout.includes('wrong-fake-password-canary-123'), false);
  assert.equal(rejected.stderr.includes('wrong-fake-password-canary-123'), false);

  const flood = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    responseFloodBytes: 8 * 1024 * 1024 + 4096,
  });
  try {
    const result = await runWorker(flood, {
      mode: 'list',
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.deepEqual(result.result, { ok: false, code: 'LIMIT' });
    assert.ok(result.elapsedMs < 8000);
  } finally {
    await flood.close();
  }
});

test('empty UID snapshot avoids FETCH and changed UIDVALIDITY resets the cursor', async () => {
  const empty = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    uidNext: 1,
    messages: [],
  });
  try {
    const read = await runWorker(empty, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    const page = valueOf<{ scanned: unknown; items: unknown[] }>(read.result);
    assert.equal(page.scanned, null);
    assert.deepEqual(page.items, []);
    assert.equal(empty.fetchCategories.length, 0);
  } finally {
    await empty.close();
  }

  const changedEmpty = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    uidNext: 1,
    uidValidityAfterSecondExamine: 18,
    messages: [],
  });
  try {
    const read = await runWorker(changedEmpty, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.deepEqual(read.result, { ok: false, code: 'CHANGED' });
    assert.equal(changedEmpty.commands.filter((command) => command === 'EXAMINE').length, 2);
    assert.equal(changedEmpty.fetchCategories.length, 0);
  } finally {
    await changedEmpty.close();
  }

  const resetFixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    uidValidity: 18,
    uidNext: 3,
    messages: [],
  });
  try {
    const reset = await runWorker(resetFixture, {
      mode: 'page',
      folder: 'INBOX',
      start: {
        kind: 'continue',
        cursor: {
          account: 'mail-account-test',
          folder: 'INBOX',
          validity: '17',
          through: 90,
          nextUid: 33,
        },
      },
      login: { kind: 'app-password', value: fakePassword },
    });
    const page = valueOf<{
      validity: string;
      through: number;
      scanned: { lo: number; hi: number } | null;
      reset: boolean;
    }>(reset.result);
    assert.equal(page.validity, '18');
    assert.equal(page.through, 2);
    assert.deepEqual(page.scanned, { lo: 1, hi: 2 });
    assert.equal(page.reset, true);
  } finally {
    await resetFixture.close();
  }
});

test('known oversized text returns metadata and skips the body request', async () => {
  const fixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    messages: [
      {
        uid: 1,
        headers: 'Message-ID: <large@example.test>\r\nSubject: Large\r\n\r\n',
        bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 65537 1)',
        bodyParts: {},
      },
    ],
    uidNext: 2,
  });
  try {
    const read = await runWorker(fixture, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    const page = valueOf<{ items: Array<{ body: string; plain: string | null }> }>(read.result);
    assert.deepEqual(
      page.items.map(({ body, plain }) => ({ body, plain })),
      [{ body: 'too-large', plain: null }],
    );
    assert.equal(fixture.requestedBodyParts.length, 0);
  } finally {
    await fixture.close();
  }
});

test('page rejects metadata drift, changed mailbox generation, and mismatched body size', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  const cases: Array<{ options: Partial<Parameters<typeof startImapFixture>[0]>; expected?: string; bodyRequest?: boolean }> = [
    { options: { changeFlagsAfterSummary: true }, expected: 'CHANGED' },
    { options: { uidValidityAfterSecondExamine: 18 }, expected: 'CHANGED', bodyRequest: true },
    {
      options: {
        bodyStructureAfterSummary: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 12 1)',
      },
      expected: 'CHANGED',
    },
    {
      options: {
        uidNext: 2,
        messages: [
          {
            uid: 1,
            headers: 'Subject: Size mismatch\r\n\r\n',
            bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 6 1)',
            bodyParts: { '1': Buffer.from('short') },
          },
        ],
      },
      expected: 'CHANGED',
      bodyRequest: true,
    },
    {
      options: {
        uidNext: 2,
        messages: [
          {
            uid: 1,
            headers: 'Subject: Size mismatch\r\n\r\n',
            bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 4 1)',
            bodyParts: { '1': Buffer.from('short') },
          },
        ],
      },
      expected: 'CHANGED',
      bodyRequest: true,
    },
  ];
  for (const scenario of cases) {
    const fixture = await startImapFixture({ ...certificate, password: fakePassword, ...scenario.options });
    try {
      const read = await runWorker(fixture, {
        mode: 'page',
        folder: 'INBOX',
        start: { kind: 'full' },
        login: { kind: 'app-password', value: fakePassword },
      });
      assert.deepEqual(read.result, { ok: false, code: scenario.expected });
      assert.deepEqual(fixture.seenMutations, []);
      assert.equal(fixture.requestedBodyParts.length, scenario.bodyRequest ? 1 : 0, JSON.stringify(scenario.options));
    } finally {
      await fixture.close();
    }
  }
});

test('flag ordering is normalized but changed UID disappearance rejects the page', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  const reordered = await startImapFixture({
    ...certificate,
    password: fakePassword,
    messages: [
      {
        uid: 1,
        flags: ['\\Seen', '\\Answered'],
        headers: 'Subject: Flags\r\n\r\n',
        bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 4 1)',
        bodyParts: { '1': Buffer.from('same') },
      },
    ],
    flagsAfterSummary: ['\\Answered', '\\Seen'],
  });
  try {
    const read = await runWorker(reordered, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    const page = valueOf<{ items: Array<{ flags: string[] }> }>(read.result);
    assert.deepEqual(page.items[0]?.flags, ['\\Answered', '\\Seen']);
  } finally {
    await reordered.close();
  }

  const vanished = await startImapFixture({
    ...certificate,
    password: fakePassword,
    vanishedUid: 1,
  });
  try {
    const read = await runWorker(vanished, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.equal(read.result.ok, false);
    assert.deepEqual(vanished.seenMutations, []);
  } finally {
    await vanished.close();
  }
});

test('named MIME branches are skipped while a neighboring unlabelled text part is read', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  const fixture = await startImapFixture({
    ...certificate,
    password: fakePassword,
    messages: [
      {
        uid: 1,
        headers: 'Subject: MIME names\r\n\r\n',
        bodyStructure:
          '(("TEXT" "PLAIN" ("CHARSET" "UTF-8" "FILENAME" "named.txt") NIL NIL "8BIT" 5 1)("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 5 2) "MIXED" ("BOUNDARY" "n") NIL NIL)',
        bodyParts: { '1': Buffer.from('named'), '2': Buffer.from('clean') },
      },
    ],
  });
  try {
    const read = await runWorker(fixture, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    const page = valueOf<{ items: Array<{ plain: string | null }> }>(read.result);
    assert.equal(page.items[0]?.plain?.trim(), 'clean');
    assert.deepEqual(fixture.requestedBodyParts, ['2']);
  } finally {
    await fixture.close();
  }

  for (const bodyStructure of [
    '(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 5 1) "MIXED" ("FILENAME" "parent.txt") NIL NIL)',
    '(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 5 1) "MIXED" NIL ("INLINE" ("NAME" "parent.txt")) NIL NIL)',
  ]) {
    const parentNamed = await startImapFixture({
      ...certificate,
      password: fakePassword,
      messages: [
        {
          uid: 1,
          headers: 'Subject: Parent name\r\n\r\n',
          bodyStructure,
          bodyParts: { '1': Buffer.from('hidden') },
        },
      ],
    });
    try {
      const read = await runWorker(parentNamed, {
        mode: 'page',
        folder: 'INBOX',
        start: { kind: 'full' },
        login: { kind: 'app-password', value: fakePassword },
      });
      const page = valueOf<{ items: Array<{ body: string }> }>(read.result);
      assert.equal(page.items[0]?.body, 'no-plain');
      assert.deepEqual(parentNamed.requestedBodyParts, []);
    } finally {
      await parentNamed.close();
    }
  }
});

test('tagged body rejection and mid-literal disconnect publish no partial result', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  for (const options of [{ failBodyPart: true }, { truncateBodyPart: true }]) {
    const fixture = await startImapFixture({ ...certificate, password: fakePassword, ...options });
    try {
      const read = await runWorker(fixture, {
        mode: 'page',
        folder: 'INBOX',
        start: { kind: 'full' },
        login: { kind: 'app-password', value: fakePassword },
      });
      assert.equal(read.result.ok, false);
      assert.notEqual(read.result.code, undefined);
      assert.equal(read.stdout.includes(fakePassword), false);
      assert.equal(read.stderr.includes(fakePassword), false);
      assert.equal(read.stderr.includes('uncaughtException'), false);
      assert.equal(read.stderr.includes('unhandledRejection'), false);
      assert.deepEqual(fixture.seenMutations, []);
    } finally {
      await fixture.close();
    }
  }
});

test('headers beyond the response budget fail with LIMIT and publish no page', async () => {
  const fixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    messages: [
      {
        uid: 1,
        headers: `Subject: ${'x'.repeat(17 * 1024)}\r\n\r\n`,
        bodyStructure: '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 1 1)',
        bodyParts: { '1': Buffer.from('x') },
      },
    ],
    uidNext: 2,
  });
  try {
    const read = await runWorker(fixture, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.deepEqual(read.result, { ok: false, code: 'LIMIT' });
    assert.equal(fixture.requestedBodyParts.length, 0);
  } finally {
    await fixture.close();
  }
});

test('abort closes a stalled greeting or FETCH without returning partial data', async () => {
  const greetingFixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    greetingDelayMs: 4000,
  });
  try {
    const aborted = await runWorker(greetingFixture, {
      mode: 'list',
      login: { kind: 'app-password', value: fakePassword },
      abortAfterMs: 100,
    });
    assert.deepEqual(aborted.result, { ok: false, code: 'CANCELLED' });
    assert.ok(aborted.elapsedMs < 3000);
  } finally {
    await greetingFixture.close();
  }

  const fetchFixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    fetchDelayMs: 4000,
  });
  try {
    const aborted = await runWorker(fetchFixture, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
      abortAfterMs: 500,
    });
    assert.deepEqual(aborted.result, { ok: false, code: 'CANCELLED' });
    assert.ok(aborted.elapsedMs < 3000);
    assert.deepEqual(fetchFixture.mutated, []);
  } finally {
    await fetchFixture.close();
  }
});

test('abort at handshake, greeting, and FETCH barriers closes both peers before returning', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  for (const stage of ['handshake', 'greeting', 'fetch'] as const) {
    const fixture = await startImapFixture({ ...certificate, password: fakePassword, barriers: [stage] });
    try {
      const readPromise = runWorker(fixture, {
        mode: stage === 'fetch' ? 'page' : 'list',
        folder: 'INBOX',
        start: { kind: 'full' },
        login: { kind: 'app-password', value: fakePassword },
        endpoint: stage === 'handshake' ? { host: 'localhost' } : undefined,
        abortAfterMs: stage === 'fetch' ? 5000 : 500,
      });
      await fixture.waitForBarrier(stage);
      const read = await readPromise;
      assert.deepEqual(read.result, { ok: false, code: 'CANCELLED' });
      const commandsAtReturn = fixture.commands.length;
      fixture.releaseBarrier(stage);
      await fixture.waitForClosed();
      assert.equal(fixture.closeCount, 1);
      assert.equal(fixture.commands.length, commandsAtReturn);
    } finally {
      fixture.releaseBarrier(stage);
      await fixture.close();
    }
  }
});

test('session timeout at handshake, greeting, and FETCH barriers closes both peers', { timeout: 20_000 }, async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  for (const stage of ['handshake', 'greeting', 'fetch'] as const) {
    const fixture = await startImapFixture({ ...certificate, password: fakePassword, barriers: [stage] });
    try {
      const started = Date.now();
      const readPromise = runWorker(
        fixture,
        {
          mode: stage === 'fetch' ? 'page' : 'list',
          folder: 'INBOX',
          start: { kind: 'full' },
          login: { kind: 'app-password', value: fakePassword },
          endpoint: stage === 'handshake' ? { host: 'localhost' } : undefined,
        },
        true,
        8000,
        true,
      );
      await fixture.waitForBarrier(stage);
      const read = await readPromise;
      assert.deepEqual(read.result, { ok: false, code: 'TIMEOUT' });
      assert.ok(Date.now() - started >= 2500);
      const commandsAtReturn = fixture.commands.length;
      fixture.releaseBarrier(stage);
      await fixture.waitForClosed();
      assert.equal(fixture.closeCount, 1);
      assert.equal(fixture.commands.length, commandsAtReturn);
    } finally {
      fixture.releaseBarrier(stage);
      await fixture.close();
    }
  }
});

test('credential echo in a server folder is rejected and omitted from child output', async () => {
  const echoFixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    folder: fakePassword,
  });
  try {
    const echoed = await runWorker(echoFixture, {
      mode: 'list',
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.deepEqual(echoed.result, { ok: false, code: 'PROTOCOL' });
    assert.equal(echoed.stdout.includes(fakePassword), false);
    assert.equal(echoed.stderr.includes(fakePassword), false);
  } finally {
    await echoFixture.close();
  }
});

test('real PLAIN, XOAUTH2, and OAUTHBEARER payload echoes are rejected while clean auth passes', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  const cases: Array<{
    mechanism: 'PLAIN' | 'XOAUTH2' | 'OAUTHBEARER';
    kind: 'app-password' | 'access-token';
    secret: string;
    user?: string;
  }> = [
    { mechanism: 'PLAIN', kind: 'app-password', secret: fakePassword },
    { mechanism: 'XOAUTH2', kind: 'access-token', secret: fakeToken },
    { mechanism: 'OAUTHBEARER', kind: 'access-token', secret: fakeToken, user: 'reader,=quoted@example.test' },
  ];
  for (const scenario of cases) {
    const user = scenario.user ?? fakeUser;
    const login: MailLogin = { kind: scenario.kind, value: scenario.secret };
    const clean = await startImapFixture({ ...certificate, password: scenario.secret, user, authMechanism: scenario.mechanism });
    try {
      const read = await runWorker(clean, {
        mode: 'list',
        endpoint: { user },
        login,
      });
      assert.equal(read.result.ok, true);
      assert.equal(read.stdout.includes(scenario.secret), false);
      assert.equal(read.stderr.includes(scenario.secret), false);
    } finally {
      await clean.close();
    }

    const echo = await startImapFixture({
      ...certificate,
      password: scenario.secret,
      user,
      authMechanism: scenario.mechanism,
      echoAuthPayload: true,
    });
    try {
      const read = await runWorker(echo, { mode: 'list', endpoint: { user }, login });
      assert.deepEqual(read.result, { ok: false, code: 'PROTOCOL' });
      assert.equal(read.stdout.includes(scenario.secret), false);
      assert.equal(read.stderr.includes(scenario.secret), false);
      assert.ok(echo.authenticationMethods.includes(scenario.mechanism));
    } finally {
      await echo.close();
    }
  }
});

test('raw and base64 echoes of a short password and an escaped LOGIN value are rejected', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  const cases = [
    { secret: 'abc', echoFolder: 'abc', authMechanism: undefined as 'NONE' | undefined },
    { secret: 'abc', echoFolder: Buffer.from('abc').toString('base64'), authMechanism: undefined as 'NONE' | undefined },
    {
      secret: 'quoted"\\secret',
      echoFolder: 'quoted\\"\\\\secret',
      authMechanism: 'NONE' as const,
    },
  ];
  for (const scenario of cases) {
    const fixture = await startImapFixture({
      ...certificate,
      password: scenario.secret,
      echoFolder: scenario.echoFolder,
      authMechanism: scenario.authMechanism,
    });
    try {
      const read = await runWorker(fixture, {
        mode: 'list',
        login: { kind: 'app-password', value: scenario.secret },
      });
      assert.deepEqual(read.result, { ok: false, code: 'PROTOCOL' });
      assert.equal(read.stdout.includes(scenario.secret), false);
      assert.equal(read.stderr.includes(scenario.secret), false);
    } finally {
      await fixture.close();
    }
  }
});

test('MIME selector excludes every case-insensitive name parameter and rejects missing sizes', () => {
  const contentTypeParams: Array<Record<string, string>> = [{ filename: 'leaf.txt' }, { FILENAME: 'leaf.txt' }, { Name: 'leaf.txt' }];
  for (const parameters of contentTypeParams) {
    assert.deepEqual(selectPlainTextPart({ type: 'text/plain', part: '1', parameters, size: 4 }), { kind: 'none' });
  }
  const dispositionParams: Array<Record<string, string>> = [{ filename: 'leaf.txt' }, { NAME: 'leaf.txt' }];
  for (const dispositionParameters of dispositionParams) {
    assert.deepEqual(selectPlainTextPart({ type: 'text/plain', part: '1', dispositionParameters, size: 4 }), { kind: 'none' });
  }
  assert.deepEqual(
    selectPlainTextPart({
      type: 'multipart/mixed',
      parameters: { filename: 'parent.txt' },
      childNodes: [{ type: 'text/plain', part: '1.1', size: 4 }],
    }),
    { kind: 'none' },
  );
  assert.deepEqual(selectPlainTextPart({ type: 'text/plain', part: '1' }), { kind: 'invalid' });
  assert.deepEqual(selectPlainTextPart({ type: 'text/plain', part: '1', size: 1.5 }), { kind: 'invalid' });
});

test('caller mutation after greeting cannot change the captured credentials, account, or cursor', async () => {
  const fixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    barriers: ['greeting'],
  });
  try {
    const result = await runMutationWorker(fixture);
    assert.equal(result.ok, true);
    const page = valueOf<{ account: string; items: Array<{ id: string }> }>(result);
    assert.equal(page.account, 'original-account');
    assert.equal(page.items[0]?.id.startsWith('["original-account"'), true);
    assert.ok(fixture.authenticationMethods.includes('PLAIN'));
    await fixture.waitForClosed();
    assert.equal(fixture.closeCount, 1);
  } finally {
    fixture.releaseBarrier('greeting');
    await fixture.close();
  }
});

test('LIST enforces 256 folders in list and page before EXAMINE', async () => {
  const certificate = {
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
  };
  const folders256 = ['INBOX', ...Array.from({ length: 255 }, (_, index) => `Folder ${index}`)];
  const allowed = await startImapFixture({ ...certificate, password: fakePassword, folders: folders256 });
  try {
    const listed = await runWorker(allowed, { mode: 'list', login: { kind: 'app-password', value: fakePassword } });
    assert.equal(listed.result.ok, true);
    const page = await runWorker(allowed, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.equal(page.result.ok, true);
    assert.equal(allowed.commands.filter((command) => command === 'EXAMINE').length, 2);
  } finally {
    await allowed.close();
  }

  const denied = await startImapFixture({
    ...certificate,
    password: fakePassword,
    folders: ['INBOX', ...Array.from({ length: 256 }, (_, index) => `Folder ${index}`)],
  });
  try {
    const listed = await runWorker(denied, { mode: 'list', login: { kind: 'app-password', value: fakePassword } });
    assert.deepEqual(listed.result, { ok: false, code: 'LIMIT' });
    const page = await runWorker(denied, {
      mode: 'page',
      folder: 'INBOX',
      start: { kind: 'full' },
      login: { kind: 'app-password', value: fakePassword },
    });
    assert.deepEqual(page.result, { ok: false, code: 'LIMIT' });
    assert.equal(denied.commands.includes('EXAMINE'), false);
  } finally {
    await denied.close();
  }
});

test('a non-PEEK BODY request is rejected by the loopback protocol oracle', async () => {
  const fixture = await startImapFixture({
    key: await readFile(join(temporaryRoot, 'server.key')),
    cert: await readFile(join(temporaryRoot, 'server.pem')),
    password: fakePassword,
    preselectedOracle: true,
  });
  const socket = tls.connect({ host: '127.0.0.1', port: fixture.port, ca: await readFile(caPath), rejectUnauthorized: true });
  try {
    await once(socket, 'secureConnect');
    const rejected = await taggedCommand(socket, 'A1', 'UID FETCH 1 (UID BODY[1])').catch(() => {
      throw new Error(`fixture-oracle-no-reply:${JSON.stringify(fixture.commands)}:${JSON.stringify(fixture.seenMutations)}`);
    });
    assert.match(rejected, /A1 NO fixture rejects non-PEEK body fetch/u);
    assert.deepEqual(fixture.bodyRequestModes, ['BODY']);
    assert.deepEqual(fixture.seenMutations, ['Seen']);
  } finally {
    const closed = once(socket, 'close');
    socket.destroy();
    await closed;
    await fixture.waitForClosed();
    await fixture.close();
  }
});
