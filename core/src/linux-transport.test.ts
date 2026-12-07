import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { spawn, SpawnOptions } from 'node:child_process';
import {
  createLinuxTransport,
  LinuxTransportError,
  verifyLinuxReceipt,
  type LinuxStartSpec,
  type LinuxTerminalReceipt,
} from './isolated/linux-transport.js';

// Every child below is an in-memory protocol fixture. No binary, WSL, CLI, sandbox or OS policy runs.
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  input = '';
  kills = 0;
  constructor() {
    super();
    this.stdin.on('data', (data: Buffer) => {
      this.input += data.toString('utf8');
    });
  }
  kill() {
    this.kills++;
    return true;
  }
  frame(value: unknown) {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }
  async close(code: number | null = 0, signal: NodeJS.Signals | null = null) {
    this.stdout.end();
    this.stderr.end();
    await turn();
    this.emit('close', code, signal);
  }
  controls() {
    return this.input
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const cli = 'd4ecbfd77bf580de8e10c5c6f1044939e85f239338cb47b865bfae282d664dcc';
const digest = '1'.repeat(64);
const identity = (file: string, sha256 = digest) => ({ path: file, dev: 10, ino: 11, uid: 1000, mode: 0o100500, size: 25, sha256 });
function spec(): LinuxStartSpec {
  return {
    protocol: 1,
    kind: 'start',
    runId: 'run-1',
    executionId: 'execution-1',
    cycle: 1,
    nonce: 'random-nonce',
    profileId: 'profile-1',
    attemptId: 'attempt-1',
    ownerId: 'owner-1',
    runtime: {
      codex: identity('/owned/codex', cli),
      bwrap: identity('/owned/bwrap'),
      supervisorSha256: digest,
      closure: [{ source: '/usr/bin/git', target: '/bin/git', identity: identity('/usr/bin/git') }],
    },
    transfer: {
      inputBundle: '/owned/input.bundle',
      outputBundle: '/owned/output.bundle',
      expectedInputSha256: digest,
      leaseDigest: digest,
      expectedBase: 'a'.repeat(40),
      branch: 'codex/assignment',
      access: 'write',
    },
    task: { request: 'Test fixture request', model: 'synthetic', effort: 'medium', instructions: '', tools: ['read'] },
    timeoutMs: 100,
  };
}
function envelope(s: LinuxStartSpec) {
  return {
    protocol: s.protocol,
    runId: s.runId,
    executionId: s.executionId,
    cycle: s.cycle,
    nonce: s.nonce,
    profileId: s.profileId,
    attemptId: s.attemptId,
    ownerId: s.ownerId,
    leaseDigest: s.transfer.leaseDigest,
  };
}
function started(s: LinuxStartSpec) {
  return {
    ...envelope(s),
    kind: 'started',
    supervisor: { pid: 100, startTicks: '1000', pidNamespaceInode: '4026531836', namespacePid: 100 },
    namespaceInit: { pid: 101, startTicks: '1001', pidNamespaceInode: '4026533000', namespacePid: 1 },
    codex: { pid: 102, startTicks: '1002', pidNamespaceInode: '4026533000', namespacePid: 2 },
    cliSha256: cli,
  };
}
function sign<T extends object>(input: T): T & { receiptDigest: string } {
  const unsigned = { ...input } as Record<string, unknown>;
  delete unsigned.receiptDigest;
  // JSON.stringify's recursive key whitelist is independent of the transport's canonical serializer.
  const keys = new Set<string>();
  JSON.stringify(unsigned, (key, value: unknown) => {
    if (key) keys.add(key);
    return value;
  });
  const bytes = JSON.stringify(unsigned, [...keys].sort());
  return { ...input, receiptDigest: createHash('sha256').update(bytes).digest('hex') };
}
function terminal(s: LinuxStartSpec): LinuxTerminalReceipt {
  return sign({
    ...started(s),
    kind: 'terminal' as const,
    reason: 'completed' as const,
    code: 0,
    stop: 'verified' as const,
    namespaceExited: true,
    descendantsGone: true,
    reaped: true,
    streamsEOF: true,
    view: {
      path: '/owned/private/work',
      dev: 10,
      ino: 12,
      branch: s.transfer.branch,
      base: s.transfer.expectedBase,
      oid: 'b'.repeat(40),
      parent: s.transfer.expectedBase,
      tree: 'c'.repeat(40),
    },
    candidateBundle: { path: s.transfer.outputBundle, sha256: digest },
    network: 'shared-host-loopback-unqualified' as const,
    finishedAt: '2026-12-04T12:00:00.000000+00:00',
  });
}
function fixture(graceMs = 20) {
  const children: FakeChild[] = [];
  const calls: { file: string; args: readonly string[]; options: SpawnOptions }[] = [];
  const fakeSpawn = ((file: string, args: readonly string[], options: SpawnOptions) => {
    calls.push({ file, args, options });
    const child = new FakeChild();
    children.push(child);
    return child;
  }) as unknown as typeof spawn;
  const env = { SYSTEMROOT: 'C:\\Windows', ONLY: 'explicit' };
  const transport = createLinuxTransport({
    wslExecutable: 'C:\\Windows\\System32\\wsl.exe',
    distribution: 'Ubuntu',
    supervisorPath: '/owned/supervisor.py',
    env,
    spawn: fakeSpawn,
    graceMs,
  });
  return { transport, children, calls, env };
}
async function admitted(f: ReturnType<typeof fixture>, s = spec(), onEvent = (_stream: string, _text: string) => {}) {
  const result = f.transport.execute(s, onEvent, () => {});
  const child = f.children.at(-1)!;
  child.frame(started(s));
  await turn();
  return { result, child, s };
}
function rejected(result: Promise<unknown>, code: string, stop = 'unverified') {
  return assert.rejects(
    result,
    (error: unknown) => error instanceof LinuxTransportError && error.code === code && error.facts.stop === stop,
  );
}

test('fake transport uses exact trusted argv/env and admits only after callback resolution', async () => {
  const f = fixture();
  const s = spec();
  let admit!: () => void;
  const result = f.transport.execute(
    s,
    () => {},
    () =>
      new Promise<void>((resolve) => {
        admit = resolve;
      }),
  );
  const child = f.children[0];
  assert.deepEqual(child.controls(), [s]);
  assert.equal(child.stdin.writableEnded, false);
  assert.deepEqual(f.calls[0].args, [
    '--distribution',
    'Ubuntu',
    '--exec',
    '/usr/bin/python3',
    '-I',
    '-S',
    '-B',
    '/owned/supervisor.py',
    '--serve',
  ]);
  assert.deepEqual(f.calls[0].options, { env: f.env, shell: false, stdio: 'pipe', windowsHide: true });
  assert.notEqual(f.calls[0].options.env, f.env);
  child.frame(started(s));
  await turn();
  assert.equal(child.controls().length, 1);
  admit();
  await turn();
  assert.deepEqual(child.controls()[1], { protocol: 1, kind: 'admit', executionId: s.executionId, nonce: s.nonce });
  child.frame(terminal(s));
  let done = false;
  void result.then(() => {
    done = true;
  });
  await turn();
  assert.equal(done, false);
  await child.close();
  assert.deepEqual(await result, terminal(s));
});

test('strict JSONL buffers fragmented UTF-8 before dispatching real Unicode fixture text', async () => {
  const f = fixture();
  const events: string[] = [];
  const { result, child, s } = await admitted(f, spec(), (_stream, text) => events.push(text));
  const bytes = Buffer.from(`${JSON.stringify({ ...envelope(s), kind: 'event', stream: 'stdout', text: 'Привет 🌍' })}\n`);
  for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
  child.frame(terminal(s));
  await child.close();
  await result;
  assert.deepEqual(events, ['Привет 🌍']);
});

test('pure receipt verification survives a serialized restart and binds all proof fields', () => {
  const s = spec();
  const receipt = terminal(s);
  assert.equal(verifyLinuxReceipt(s, JSON.parse(JSON.stringify(receipt)) as LinuxTerminalReceipt), true);
  for (const key of ['namespaceExited', 'descendantsGone', 'reaped', 'streamsEOF'] as const) {
    assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, [key]: false })), false, key);
  }
  for (const key of ['runId', 'executionId', 'nonce', 'profileId', 'attemptId', 'ownerId'] as const) {
    assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, [key]: 'other' })), false, key);
  }
  assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, cycle: 2 })), false);
  assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, stop: 'unverified' })), false);
  assert.equal(verifyLinuxReceipt(s, { ...receipt, receiptDigest: 'f'.repeat(64) }), false);
  assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, candidateBundle: { path: '/other.bundle', sha256: digest } })), false);
  assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, view: { ...receipt.view, branch: 'other' } })), false);
  assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, view: { ...receipt.view, parent: 'malformed' } })), false);
  assert.equal(verifyLinuxReceipt(s, sign({ ...receipt, extra: true })), false);
});

for (const [label, change] of [
  [
    'reused host PID',
    (r: LinuxTerminalReceipt) => {
      r.codex.pid = r.namespaceInit.pid;
    },
  ],
  [
    'wrong namespace PID',
    (r: LinuxTerminalReceipt) => {
      r.namespaceInit.namespacePid = 2;
    },
  ],
  [
    'host namespace',
    (r: LinuxTerminalReceipt) => {
      r.codex.pidNamespaceInode = r.supervisor.pidNamespaceInode;
    },
  ],
  [
    'zero start time',
    (r: LinuxTerminalReceipt) => {
      r.codex.startTicks = '0';
    },
  ],
  [
    'unsafe PID',
    (r: LinuxTerminalReceipt) => {
      r.codex.pid = Number.MAX_SAFE_INTEGER + 1;
    },
  ],
  [
    'unpinned CLI',
    (r: LinuxTerminalReceipt) => {
      r.cliSha256 = digest;
    },
  ],
] as const)
  test(`receipt rejects ${label} even with a valid digest`, () => {
    const s = spec();
    const receipt = terminal(s);
    change(receipt);
    assert.equal(verifyLinuxReceipt(s, sign(receipt)), false);
  });

for (const [label, data, code] of [
  ['duplicate key', '{"kind":"event","kind":"event"}\n', 'DUPLICATE_KEY'],
  ['unknown kind', 'unknown', 'KIND'],
  ['wrong binding', 'binding', 'FRAME'],
  ['invalid UTF-8', Buffer.from([0xc3, 0x28, 0x0a]), 'UTF8'],
  ['line limit', Buffer.alloc(1024 * 1024 + 1, 0x61), 'LIMIT'],
] as const)
  test(`fake transport rejects ${label} and requests owned stop`, async () => {
    const f = fixture();
    const { result, child, s } = await admitted(f);
    if (data === 'unknown') child.frame({ ...envelope(s), kind: 'unexpected' });
    else if (data === 'binding') child.frame({ ...envelope(s), nonce: 'other', kind: 'event', stream: 'stdout', text: 'must not publish' });
    else child.stdout.write(data);
    assert.equal(child.controls().at(-1)?.kind, 'stop');
    assert.equal(child.stdin.writableEnded, true);
    await child.close();
    await rejected(result, code);
  });

test('wrapper close without terminal never proves Linux termination', async () => {
  const f = fixture();
  const { result, child } = await admitted(f);
  await child.close();
  await rejected(result, 'UNVERIFIED');
});

test('terminal identity must match the admitted identity, even with valid receipt digest', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  const r = terminal(s);
  r.codex.startTicks = '9999';
  child.frame(sign(r));
  await child.close();
  await rejected(result, 'TERMINAL');
});

test('a duplicate terminal or event after terminal rejects instead of publishing trailing data', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  child.frame(terminal(s));
  child.frame(terminal(s));
  await child.close();
  await rejected(result, 'FRAME', 'verified');
});

test('unverified receipt is retained as secondary evidence without becoming stop proof', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  child.frame(sign({ ...terminal(s), reaped: false }));
  await child.close();
  await assert.rejects(
    result,
    (error: unknown) =>
      error instanceof LinuxTransportError &&
      error.code === 'UNVERIFIED' &&
      error.facts.wrapperClosed &&
      error.facts.receipt?.reaped === false &&
      error.facts.stop === 'unverified',
  );
});

for (const reason of ['stop', 'timeout', 'eof', 'failed'] as const)
  test(`verified ${reason} receipt is returned without converting it to completion`, async () => {
    const f = fixture();
    const { result, child, s } = await admitted(f);
    const r = sign({ ...terminal(s), reason, code: 1, candidateBundle: null });
    child.frame(r);
    await child.close();
    assert.deepEqual(await result, r);
  });

test('stop is shared, sends one frame, closes control, and awaits verified receipt plus wrapper EOF', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  const first = f.transport.stop(s.runId);
  const second = f.transport.stop(s.runId);
  assert.equal(first, second);
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(child.controls().filter((v) => v.kind === 'stop').length, 1);
  child.frame(sign({ ...terminal(s), reason: 'eof' }));
  await child.close();
  await first;
  await result;
  await f.transport.stop(s.runId);
  assert.equal(child.controls().filter((v) => v.kind === 'stop').length, 1);
});

test('bounded stop cannot claim Linux proof by killing its wrapper', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(10);
  const { result, child, s } = await admitted(f);
  const stopped = f.transport.stop(s.runId);
  t.mock.timers.tick(10);
  await rejected(result, 'UNVERIFIED');
  await rejected(stopped, 'UNVERIFIED');
  assert.equal(child.kills, 1);
});

test('Node wall timeout preserves TIMEOUT even if the worker later confirms its owned stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const { result, child, s } = await admitted(f);
  t.mock.timers.tick(s.timeoutMs + 10000);
  assert.equal(child.controls().at(-1)?.kind, 'stop');
  child.frame(sign({ ...terminal(s), reason: 'timeout', code: 1 }));
  await child.close();
  await rejected(result, 'TIMEOUT', 'verified');
});

test('admission rejection never releases the paused CLI and preserves its first cause after verified teardown', async () => {
  const f = fixture();
  const s = spec();
  const result = f.transport.execute(
    s,
    () => {},
    async () => {
      throw new Error('private callback detail');
    },
  );
  const child = f.children[0];
  child.frame(started(s));
  await turn();
  assert.deepEqual(
    child.controls().map((v) => v.kind),
    ['start', 'stop'],
  );
  child.frame(sign({ ...terminal(s), reason: 'stop', code: 1 }));
  await child.close();
  await rejected(result, 'ADMISSION', 'verified');
});

test('stop while admission is pending prevents a late callback from sending admit', async () => {
  const f = fixture();
  const s = spec();
  let admit!: () => void;
  const result = f.transport.execute(
    s,
    () => {},
    () =>
      new Promise<void>((resolve) => {
        admit = resolve;
      }),
  );
  const child = f.children[0];
  child.frame(started(s));
  await turn();
  const stopped = f.transport.stop(s.runId);
  admit();
  await turn();
  assert.deepEqual(
    child.controls().map((v) => v.kind),
    ['start', 'stop'],
  );
  child.frame(sign({ ...terminal(s), reason: 'stop', candidateBundle: null }));
  await child.close();
  await stopped;
  await result;
});

test('event callback failure is bounded and retains first cause on subsequent malformed data', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f, spec(), () => {
    throw new Error('private callback detail');
  });
  child.frame({ ...envelope(s), kind: 'event', stream: 'stderr', text: 'fixture' });
  child.stdout.write('broken\n');
  await child.close();
  await rejected(result, 'CALLBACK');
});

test('events before admission, repeated started and partial terminal lines all fail closed', async () => {
  for (const mode of ['event', 'started', 'truncated'] as const) {
    const f = fixture();
    const s = spec();
    const result = f.transport.execute(
      s,
      () => {},
      () => {},
    );
    const child = f.children[0];
    if (mode === 'event') child.frame({ ...envelope(s), kind: 'event', stream: 'stdout', text: 'fixture' });
    else if (mode === 'started') {
      child.frame(started(s));
      child.frame(started(s));
    } else child.stdout.write('{"kind":');
    await child.close();
    await rejected(result, mode === 'event' ? 'EVENT' : mode === 'started' ? 'STARTED' : 'TRUNCATED');
  }
});

test('request snapshot survives caller mutation; settled run can start a fresh attempt', async () => {
  const f = fixture();
  const s = spec();
  const expected = structuredClone(s);
  const { result, child } = await admitted(f, s);
  s.nonce = 'mutated';
  s.runtime.codex.sha256 = digest;
  child.frame(terminal(expected));
  await child.close();
  await result;
  const next = spec();
  next.nonce = 'fresh';
  const again = await admitted(f, next);
  again.child.frame(terminal(next));
  await again.child.close();
  await again.result;
});

test('duplicate active run and invalid native path are rejected before another spawn', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  await rejected(
    f.transport.execute(
      s,
      () => {},
      () => {},
    ),
    'RUN_ACTIVE',
  );
  assert.equal(f.children.length, 1);
  child.frame(terminal(s));
  await child.close();
  await result;
  s.transfer.inputBundle = 'C:/input.bundle';
  await rejected(
    f.transport.execute(
      s,
      () => {},
      () => {},
    ),
    'SPEC',
  );
  assert.equal(f.children.length, 1);
});

test('valid Linux evidence cannot hide a nonzero wrapper exit', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  child.frame(terminal(s));
  await child.close(7);
  await rejected(result, 'WRAPPER_EXIT', 'verified');
});

test('spawn failure and control errors settle within the same bounded cleanup path', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(10);
  const s = spec();
  const result = f.transport.execute(
    s,
    () => {},
    () => {},
  );
  f.children[0].emit('error', new Error('private spawn detail'));
  t.mock.timers.tick(10);
  await rejected(result, 'SPAWN');
});

test('terminal lease digest, process fields and negative child exit are independently checked', () => {
  const s = spec();
  const r = terminal(s);
  assert.equal(verifyLinuxReceipt(s, sign({ ...r, leaseDigest: 'f'.repeat(64) })), false);
  assert.equal(verifyLinuxReceipt(s, sign({ ...r, reason: 'failed', code: -9 })), true);
  assert.equal(verifyLinuxReceipt(s, sign({ ...r, codex: { ...r.codex, extra: true } })), false);
});

test('escaped duplicate keys and stderr encoding failure use safe fixed diagnostic codes', async () => {
  for (const mode of ['duplicate', 'stderr'] as const) {
    const f = fixture();
    const { result, child } = await admitted(f);
    if (mode === 'duplicate') child.stdout.write('{"kind":"private-secret","k\\u0069nd":"private-secret"}\n');
    else child.stderr.write(Buffer.from([0xc3, 0x28]));
    await child.close();
    await rejected(result, mode === 'duplicate' ? 'DUPLICATE_KEY' : 'STDERR');
  }
});

test('aggregate event bytes, frame count and stderr output are bounded', async () => {
  for (const mode of ['events', 'frames', 'stderr'] as const) {
    const f = fixture();
    const { result, child, s } = await admitted(f);
    if (mode === 'events') {
      for (let i = 0; i < 3; i++) child.frame({ ...envelope(s), kind: 'event', stream: 'stdout', text: 'a'.repeat(400000) });
    } else if (mode === 'frames') {
      const frame = `${JSON.stringify({ ...envelope(s), kind: 'event', stream: 'stdout', text: '' })}\n`;
      child.stdout.write(frame.repeat(16384));
    } else child.stderr.write(Buffer.alloc(1024 * 1024 + 1));
    await child.close();
    await rejected(result, mode === 'stderr' ? 'STDERR' : 'LIMIT');
  }
});

test('an event or completed terminal arriving during pending admission cannot bypass the gate', async () => {
  for (const mode of ['event', 'terminal'] as const) {
    const f = fixture();
    const s = spec();
    const result = f.transport.execute(
      s,
      () => {},
      () => new Promise<void>(() => {}),
    );
    const child = f.children[0];
    child.frame(started(s));
    await turn();
    child.frame(mode === 'event' ? { ...envelope(s), kind: 'event', stream: 'stdout', text: '' } : terminal(s));
    await child.close();
    await rejected(result, mode === 'event' ? 'EVENT' : 'TERMINAL');
    assert.equal(
      child.controls().some((v) => v.kind === 'admit'),
      false,
    );
  }
});

test('ambiguous Linux ownership quarantines the run ID instead of admitting an ordinary retry', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  await child.close();
  await rejected(result, 'UNVERIFIED');
  await rejected(
    f.transport.execute(
      s,
      () => {},
      () => {},
    ),
    'RUN_ACTIVE',
  );
  assert.equal(f.children.length, 1);
  assert.equal(child.stdin.writableEnded, true);
});

test('untrusted malformed JSON diagnostics never echo its text', async () => {
  const f = fixture();
  const { result, child } = await admitted(f);
  child.stdout.write('{"private-secret":"\\x"}\n');
  await child.close();
  await rejected(result, 'JSON');
});

test('an accidentally async event callback cannot leak an unhandled rejection', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f, spec(), async () => {
    throw new Error('private callback detail');
  });
  child.frame({ ...envelope(s), kind: 'event', stream: 'stdout', text: '' });
  await turn();
  child.frame(sign({ ...terminal(s), reason: 'stop' }));
  await child.close();
  await rejected(result, 'CALLBACK', 'verified');
});

test('a rejected complete line cannot hide a valid teardown frame coalesced in the same chunk', async () => {
  const f = fixture();
  const { result, child, s } = await admitted(f);
  child.stdout.write(`${JSON.stringify({ ...envelope(s), kind: 'unknown' })}\n${JSON.stringify(terminal(s))}\n`);
  await child.close();
  await rejected(result, 'KIND', 'verified');
});

test('regression: stop during pending admission cannot publish completed or candidate output', async () => {
  for (const reason of ['completed', 'stop'] as const) {
    const f = fixture();
    const s = spec();
    let release!: () => void;
    const result = f.transport.execute(
      s,
      () => {},
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const child = f.children[0];
    child.frame(started(s));
    await turn();
    const stopped = f.transport.stop(s.runId);
    child.frame(sign({ ...terminal(s), reason }));
    await child.close();
    await rejected(result, 'NOT_ADMITTED', 'verified');
    await stopped;
    release();
    await turn();
    assert.equal(
      child.controls().some((frame) => frame.kind === 'admit'),
      false,
    );
  }
});

test('regression: a Linux receipt without actual wrapper close and both stream EOF cannot finish stop or release run ID', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(10);
  const { result, child, s } = await admitted(f);
  const stopped = f.transport.stop(s.runId);
  child.frame(sign({ ...terminal(s), reason: 'stop', candidateBundle: null }));
  t.mock.timers.tick(10);
  await rejected(result, 'UNVERIFIED', 'verified');
  await assert.rejects(
    stopped,
    (error: unknown) =>
      error instanceof LinuxTransportError &&
      error.facts.stop === 'verified' &&
      !error.facts.wrapperClosed &&
      !error.facts.teardownVerified &&
      !error.facts.stdoutEOF &&
      !error.facts.stderrEOF,
  );
  assert.equal(child.kills, 1);
  await rejected(
    f.transport.execute(
      s,
      () => {},
      () => {},
    ),
    'RUN_ACTIVE',
  );
  assert.equal(f.children.length, 1);
});

test('regression: unchanged and root Git metadata remain honest in verified teardown', async () => {
  for (const parent of ['d'.repeat(40), null]) {
    const f = fixture();
    const s = spec();
    s.transfer.access = 'read';
    const { result, child } = await admitted(f, s);
    const original = terminal(s);
    const r = sign({
      ...original,
      reason: 'stop' as const,
      candidateBundle: null,
      view: { ...original.view, oid: s.transfer.expectedBase, parent },
    });
    child.frame(r);
    await child.close();
    assert.deepEqual(await result, r);
    assert.equal(verifyLinuxReceipt(s, r), true);
  }
});

test('regression: each missing stream or wrapper terminal observation keeps teardown uncertain', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['both-eof-no-close', 'close-stdout-only', 'close-stderr-only', 'close-without-eof', 'nonzero-wrapper'] as const) {
    const f = fixture(10);
    const { result, child, s } = await admitted(f);
    const stopped = f.transport.stop(s.runId);
    child.frame(sign({ ...terminal(s), reason: 'stop', candidateBundle: null }));
    if (mode === 'both-eof-no-close' || mode === 'close-stdout-only') child.stdout.end();
    if (mode === 'both-eof-no-close' || mode === 'close-stderr-only') child.stderr.end();
    await turn();
    if (mode === 'nonzero-wrapper') await child.close(7);
    else if (mode === 'both-eof-no-close') t.mock.timers.tick(10);
    else child.emit('close', 0, null);
    await assert.rejects(
      result,
      (error: unknown) => error instanceof LinuxTransportError && error.facts.stop === 'verified' && !error.facts.teardownVerified,
    );
    await assert.rejects(stopped, (error: unknown) => error instanceof LinuxTransportError && !error.facts.teardownVerified);
    await rejected(
      f.transport.execute(
        s,
        () => {},
        () => {},
      ),
      'RUN_ACTIVE',
    );
  }
});

test('completed without admission is rejected even when it carries no candidate', async () => {
  const f = fixture();
  const s = spec();
  const result = f.transport.execute(
    s,
    () => {},
    () => new Promise<void>(() => {}),
  );
  const child = f.children[0];
  child.frame(started(s));
  await turn();
  const stopped = f.transport.stop(s.runId);
  child.frame(sign({ ...terminal(s), candidateBundle: null }));
  await child.close();
  await rejected(result, 'NOT_ADMITTED', 'verified');
  await stopped;
  assert.equal(
    child.controls().some((frame) => frame.kind === 'admit'),
    false,
  );
});

test('admitted changed commit uses a full parent OID while unchanged root may have no parent', () => {
  const s = spec();
  const r = terminal(s);
  assert.equal(verifyLinuxReceipt(s, r), true);
  for (const parent of [null, '', 'abc', 'z'.repeat(40), 12, ['a'.repeat(40)]]) {
    const changed = sign({ ...r, view: { ...r.view, parent } }) as unknown as LinuxTerminalReceipt;
    assert.equal(verifyLinuxReceipt(s, changed), false, JSON.stringify(parent));
  }
  const unchanged = sign({ ...r, candidateBundle: null, view: { ...r.view, oid: s.transfer.expectedBase, parent: null } });
  assert.equal(verifyLinuxReceipt(s, unchanged), true);
});

test('full observed teardown is distinct from a failed stage and permits a fresh attempt', async () => {
  const f = fixture();
  const s = spec();
  const result = f.transport.execute(
    s,
    () => {},
    () => {
      throw new Error('admission refused');
    },
  );
  const child = f.children[0];
  child.frame(started(s));
  await turn();
  const stopped = f.transport.stop(s.runId);
  child.frame(sign({ ...terminal(s), reason: 'stop', candidateBundle: null }));
  await child.close();
  await assert.rejects(
    result,
    (error: unknown) =>
      error instanceof LinuxTransportError &&
      error.code === 'ADMISSION' &&
      error.facts.stop === 'verified' &&
      error.facts.teardownVerified &&
      error.facts.wrapperClosed &&
      error.facts.stdoutEOF &&
      error.facts.stderrEOF,
  );
  await stopped;
  const next = spec();
  next.nonce = 'fresh-attempt';
  next.attemptId = 'attempt-2';
  const again = await admitted(f, next);
  again.child.frame(terminal(next));
  await again.child.close();
  await again.result;
});

test('wire file identities require full regular st_mode rather than permission bits alone', async () => {
  const f = fixture();
  const s = spec();
  s.runtime.codex.mode = 0o500;
  await rejected(
    f.transport.execute(
      s,
      () => {},
      () => {},
    ),
    'SPEC',
  );
  assert.equal(f.children.length, 0);
  s.runtime.codex.mode = 0o100500;
  const run = await admitted(f, s);
  run.child.frame(terminal(s));
  await run.child.close();
  await run.result;
});

test('many completed run IDs keep awaited stop compatibility without retaining a live session', async () => {
  const f = fixture();
  for (let index = 0; index < 12; index++) {
    const s = spec();
    s.runId = `finished-${index}`;
    s.executionId = `execution-${index}`;
    const { result, child } = await admitted(f, s);
    child.frame(terminal(s));
    await child.close();
    await result;
    await f.transport.stop(s.runId);
    await f.transport.stop(s.runId);
    assert.deepEqual(
      child.controls().map((frame) => frame.kind),
      ['start', 'admit'],
    );
  }
  await f.transport.stop('unknown-run');
  const again = spec();
  again.runId = 'finished-0';
  again.nonce = 'fresh';
  again.attemptId = 'fresh-attempt';
  const { result, child } = await admitted(f, again);
  const stopped = f.transport.stop(again.runId);
  assert.equal(f.transport.stop(again.runId), stopped);
  child.frame(sign({ ...terminal(again), reason: 'stop', candidateBundle: null }));
  await child.close();
  await stopped;
  await result;
});

test('late callbacks and wrapper events from a forgotten session cannot affect a new session with the same ID', async () => {
  for (const disposition of ['resolve', 'reject'] as const) {
    const f = fixture();
    const old = spec();
    let release!: () => void;
    let refuse!: () => void;
    const original = f.transport.execute(
      old,
      () => {},
      () =>
        new Promise<void>((resolve, reject) => {
          release = resolve;
          refuse = () => reject(new Error('late admission refusal'));
        }),
    );
    const oldChild = f.children[0];
    oldChild.frame(started(old));
    await turn();
    const oldStop = f.transport.stop(old.runId);
    oldChild.frame(sign({ ...terminal(old), reason: 'stop', candidateBundle: null }));
    await oldChild.close();
    await oldStop;
    await original;
    const current = spec();
    current.nonce = 'new-session';
    current.executionId = 'new-execution';
    current.attemptId = 'new-attempt';
    const { result, child } = await admitted(f, current);
    if (disposition === 'resolve') release();
    else refuse();
    oldChild.emit('close', 0, null);
    oldChild.emit('error', new Error('late old wrapper event'));
    await turn();
    assert.equal(
      oldChild.controls().some((frame) => frame.kind === 'admit'),
      false,
    );
    assert.deepEqual(
      child.controls().map((frame) => frame.kind),
      ['start', 'admit'],
    );
    const currentStop = f.transport.stop(current.runId);
    assert.equal(f.transport.stop(current.runId), currentStop);
    assert.deepEqual(child.controls().at(-1), { protocol: 1, kind: 'stop', executionId: current.executionId, nonce: current.nonce });
    child.frame(sign({ ...terminal(current), reason: 'stop', candidateBundle: null }));
    await child.close();
    await currentStop;
    await result;
    await oldStop;
    await f.transport.stop(current.runId);
  }
});
