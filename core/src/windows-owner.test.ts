import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWindowsOwned } from './windows-owner.js';
import { createLocalOwnerPort } from './windows-receipts.js';
import { killGroup, liveCount, run } from './proc.js';

const scratch = new Set<string>();
const fixtures = new Set<ChildProcess>();
after(async () => {
  for (const child of fixtures) {
    if (child.exitCode !== null) continue;
    const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
    child.kill();
    await Promise.race([exited, delay(1000)]);
  }
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

function nodePath(): string {
  return process.execPath;
}

async function fixtureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harness-owner-'));
  scratch.add(dir);
  return dir;
}

function compileCSharp(dir: string, name: string, source: string): string {
  const sourcePath = join(dir, `${name}.cs`);
  const executablePath = join(dir, `${name}.exe`);
  writeFileSync(sourcePath, source, 'utf8');
  const csc = resolve(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const result = spawnSync(csc, ['/nologo', '/platform:x64', '/target:exe', `/out:${executablePath}`, sourcePath], {
    cwd: dir,
    windowsHide: true,
    shell: false,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return executablePath;
}

const protocolFixtureSource = [
  'using System;',
  'using System.Collections.Generic;',
  'using System.IO;',
  'using System.Linq;',
  'using System.Reflection;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Web.Script.Serialization;',
  'class ProtocolFixture {',
  '  static Stream input = Console.OpenStandardInput();',
  '  static Stream output = Console.OpenStandardOutput();',
  '  static JavaScriptSerializer json = new JavaScriptSerializer();',
  '  static byte[] Frame(byte kind, byte[] bytes) { byte[] result = new byte[5 + bytes.Length]; result[0] = kind; Buffer.BlockCopy(BitConverter.GetBytes((uint)bytes.Length),0,result,1,4); Buffer.BlockCopy(bytes,0,result,5,bytes.Length); return result; }',
  '  static void Send(byte kind, byte[] bytes) { byte[] frame = Frame(kind, bytes); output.Write(frame,0,frame.Length); output.Flush(); }',
  '  static byte[] Read(int size) { byte[] bytes = new byte[size]; int offset=0; while(offset<size) { int n=input.Read(bytes,offset,size-offset); if(n==0) throw new EndOfStreamException(); offset+=n; } return bytes; }',
  '  static byte[] ReadFrame() { int kind=input.ReadByte(); if(kind<0) throw new EndOfStreamException(); uint size=BitConverter.ToUInt32(Read(4),0); return new byte[] { (byte)kind }.Concat(Read((int)size)).ToArray(); }',
  '  static byte[] Payload(byte[] frame) { byte[] value=new byte[frame.Length-1]; Buffer.BlockCopy(frame,1,value,0,value.Length); return value; }',
  '  static int Main() {',
  '    Send(4,new byte[]{1});',
  '    byte[] start=ReadFrame(); if(start[0]!=1) return 4;',
  '    var request=json.DeserializeObject(Encoding.UTF8.GetString(Payload(start))) as Dictionary<string,object>;',
  '    string id=(string)request["requestId"];',
  '    byte[] inputFrame=ReadFrame(); if(inputFrame[0]!=2) return 5;',
  '    string mode=File.ReadAllText(Path.ChangeExtension(Assembly.GetExecutingAssembly().Location,".mode"));',
  '    if(mode=="stopNoDone") { File.WriteAllText(Path.ChangeExtension(Assembly.GetExecutingAssembly().Location,".started"),"1"); byte[] stop=ReadFrame(); return stop[0]==3?0:8; }',
  '    string done="{\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"verified\\",\\"code\\":0,\\"exitCode\\":0}";',
  '    if(mode=="callbackNoDoneStdout" || mode=="callbackNoDoneStderr" || mode=="callbackNoDoneLine" || mode=="callbackNoDoneInvalid") {',
  '      if(mode=="callbackNoDoneStdout") { Send(5,Encoding.UTF8.GetBytes("event")); Send(5,Encoding.UTF8.GetBytes("later")); }',
  '      if(mode=="callbackNoDoneStderr") { Send(6,Encoding.UTF8.GetBytes("event")); Send(6,Encoding.UTF8.GetBytes("later")); }',
  '      if(mode=="callbackNoDoneLine") Send(5,Encoding.UTF8.GetBytes("line\\nsecond\\n"));',
  '      if(mode=="callbackNoDoneInvalid") Send(5,new byte[]{255});',
  '      byte[] stop=ReadFrame(); return stop[0]==3?0:8;',
  '    }',
  '    if(mode=="callbackTailDone") { Send(5,Encoding.UTF8.GetBytes("tail")); Send(7,Encoding.UTF8.GetBytes(done)); return 0; }',
  '    if(mode=="outputcap") { Send(5,Encoding.UTF8.GetBytes("ab")); Send(5,Encoding.UTF8.GetBytes("cd")); }',
  '    if(mode=="outputcapstderr") { Send(6,Encoding.UTF8.GetBytes("ab")); Send(6,Encoding.UTF8.GetBytes("cd")); }',
  '    if(mode=="outputboundary") Send(5,Encoding.UTF8.GetBytes("abc"));',
  '    if(mode=="outputmixed") { Send(5,Encoding.UTF8.GetBytes("abc")); Send(6,Encoding.UTF8.GetBytes("def")); }',
  '    byte[] bytes=Encoding.UTF8.GetBytes(done);',
  '    if(mode=="duplicatejson") bytes=Encoding.UTF8.GetBytes("{\\"requestId\\":\\""+id+"\\",\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"verified\\",\\"code\\":0,\\"exitCode\\":0}");',
  '    if(mode=="unknownjson") bytes=Encoding.UTF8.GetBytes("{\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"verified\\",\\"code\\":0,\\"exitCode\\":0,\\"extra\\":1}");',
  '    if(mode=="contradictory") bytes=Encoding.UTF8.GetBytes("{\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"verified\\",\\"code\\":0,\\"exitCode\\":9}");',
  '    if(mode=="serviceerror") bytes=Encoding.UTF8.GetBytes("{\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"unverified\\",\\"code\\":null,\\"exitCode\\":null,\\"errorCode\\":\\"BAD_CWD\\"}");',
  '    if(mode=="padded4096" || mode=="oversized4097") { int target=mode=="padded4096"?4096:4097; Array.Resize(ref bytes,target); for(int i=done.Length;i<bytes.Length;i++) bytes[i]=(byte)\' \'; }',
  '    Send(7,bytes);',
  '    if(mode=="duplicate") Send(7,Encoding.UTF8.GetBytes(done));',
  '    if(mode=="trailing") { output.WriteByte(255); output.Flush(); }',
  '    if(mode=="hang") Thread.Sleep(1500);',
  '    return mode=="serviceerror"?2:(mode=="wrongexit"?9:0);',
  '  }',
  '}',
].join('\n');

function makeFrame(kind: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = kind;
  header.writeUInt32LE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function frameReader(stream: NodeJS.ReadableStream) {
  const iterator = (async function* () {
    for await (const chunk of stream) yield Buffer.from(chunk as Buffer);
  })()[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let available = 0;
  return async (size: number): Promise<Buffer> => {
    while (available < size) {
      const next = await iterator.next();
      if (next.done) throw new Error('test control stream ended early');
      chunks.push(next.value);
      available += next.value.length;
    }
    const result = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const first = chunks[0]!;
      const take = Math.min(first.length, size - offset);
      first.copy(result, offset, 0, take);
      offset += take;
      available -= take;
      if (take === first.length) chunks.shift();
      else chunks[0] = first.subarray(take);
    }
    return result;
  };
}

test(
  'receipt-v1 publishes only a verified local stop and lookup binds every identifier',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const profileDir = await fixtureDir();
    const profileId = 'c61c81c2-a731-48a3-890a-6f22ed3501cc';
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = resolve(repositoryRoot, 'app/native-bin/win32-x64/ProcessOwner.exe');
    assert.ok(existsSync(helperPath), 'build:windows-owner must run before Windows ownership tests');
    const binary = { exe: helperPath, sha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex') };
    const port = createLocalOwnerPort(profileDir, profileId, binary);
    const prepared = port.prepare();
    let admitted = 0;
    const result = await runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: ['-e', 'process.stdout.write("ok")'],
      timeoutMs: 5000,
      maxBytes: 1024,
      owned: {
        ...prepared,
        beforeSpawn: () => {
          admitted++;
        },
      },
    });
    assert.equal(admitted, 1);
    assert.equal(result.requestId, prepared.target.ref.attemptId);
    assert.equal(result.localStop, 'verified');
    assert.equal(port.lookup(prepared.target.ref), 'verified');
    assert.equal(port.lookup({ ...prepared.target.ref, ownerId: randomUUID() }), 'unverified');
    assert.equal(result.stdout.toString('utf8'), 'ok');
    for (const invalidRoot of [
      'relative-SECRET-path',
      '\\Users\\radio\\relative',
      'C:relative',
      '\\\\server\\share',
      '\\\\?\\C:\\device',
    ]) {
      const invalidReceiptArgs = spawnSync(helperPath, ['--receipt-v1', invalidRoot, profileId, prepared.target.ref.ownerId], {
        cwd,
        env: { SystemRoot: process.env.SystemRoot },
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 8192,
      });
      assert.equal(invalidReceiptArgs.status, 2, `invalid root rejected: ${invalidRoot}`);
      assert.equal(invalidReceiptArgs.stdout[0], 7, 'invalid receipt args fail before READY');
      assert.equal(invalidReceiptArgs.stdout.includes(Buffer.from('SECRET')), false, 'invalid arguments are never echoed');
    }
    const unicodeRoot = join(cwd, 'receipt ü with spaces');
    mkdirSync(unicodeRoot, { recursive: true });
    const qualifiedReceiptArgs = spawnSync(helperPath, ['--receipt-v1', unicodeRoot, profileId, prepared.target.ref.ownerId], {
      cwd,
      env: { SystemRoot: process.env.SystemRoot },
      windowsHide: true,
      encoding: 'buffer',
      maxBuffer: 8192,
    });
    assert.equal(qualifiedReceiptArgs.status, 2);
    assert.equal(qualifiedReceiptArgs.stdout[0], 4, 'fully qualified Unicode root reaches READY');
    const conflicted = port.prepare();
    writeFileSync(join(conflicted.target.root, `${conflicted.target.ref.attemptId}.json`), '{}');
    let callbackCalled = false;
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', 'process.exit(0)'],
        timeoutMs: 5000,
        maxBytes: 1024,
        owned: {
          ...conflicted,
          beforeSpawn: () => {
            callbackCalled = true;
          },
        },
      }),
      (error: Error) => error.message === 'OWNER_UNAVAILABLE',
    );
    assert.equal(callbackCalled, false, 'existing final receipt blocks START admission');
    const rejected = port.prepare();
    const neverStarted = join(cwd, 'rejected-gate-started');
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
        timeoutMs: 5000,
        maxBytes: 1024,
        owned: { ...rejected, beforeSpawn: () => Promise.reject(new Error('synthetic-secret')) },
      }),
      (error: Error) => error.message === 'OWNER_CALLBACK_FAILED' && !error.message.includes('synthetic-secret'),
    );
    assert.equal(existsSync(neverStarted), false);
    assert.equal(port.lookup(rejected.target.ref), 'unverified');
    const finalAppearsInGate = port.prepare();
    const gateFinal = join(finalAppearsInGate.target.root, `${finalAppearsInGate.target.ref.attemptId}.json`);
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
        timeoutMs: 5000,
        maxBytes: 1024,
        owned: { ...finalAppearsInGate, beforeSpawn: () => writeFileSync(gateFinal, '{}') },
      }),
      (error: Error) => error.message === 'OWNER_UNAVAILABLE',
    );
    assert.equal(existsSync(neverStarted), false, 'a receipt created in the gate prevents START');
    const rootChanges = port.prepare();
    const alternateRoot = join(cwd, 'alternate-receipts');
    mkdirSync(alternateRoot);
    const mutableTarget = { root: rootChanges.target.root, ref: { ...rootChanges.target.ref } };
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
        timeoutMs: 5000,
        maxBytes: 1024,
        owned: {
          binary: rootChanges.binary,
          target: mutableTarget,
          beforeSpawn: () => {
            mutableTarget.root = alternateRoot;
          },
        },
      }),
      (error: Error) => error.message === 'OWNER_UNAVAILABLE',
    );
    assert.equal(existsSync(neverStarted), false, 'changing the target root in the gate prevents START');
    const cwdChanges = port.prepare();
    const cwdBinding = { value: cwd };
    const cwdOptions = {
      get cwd() {
        return cwdBinding.value;
      },
      executable: nodePath(),
      argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
      timeoutMs: 5000,
      maxBytes: 1024,
      owned: {
        ...cwdChanges,
        beforeSpawn: () => {
          cwdBinding.value = alternateRoot;
        },
      },
    };
    await assert.rejects(runWindowsOwned(cwdOptions), (error: Error) => error.message === 'OWNER_BAD_OPTIONS');
    assert.equal(existsSync(neverStarted), false, 'changing cwd in the gate prevents START');
    const gitAppears = port.prepare();
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
        timeoutMs: 5000,
        maxBytes: 1024,
        owned: { ...gitAppears, beforeSpawn: () => writeFileSync(join(profileDir, '.git'), 'synthetic') },
      }),
      (error: Error) => error.message === 'OWNER_BAD_OPTIONS',
    );
    assert.equal(existsSync(neverStarted), false, 'a Git ancestor introduced in the gate prevents START');
    await rm(join(profileDir, '.git'));
    const changedTrust = port.prepare();
    const changedBinary = { ...changedTrust.binary };
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
        timeoutMs: 5000,
        maxBytes: 1024,
        owned: {
          ...changedTrust,
          binary: changedBinary,
          beforeSpawn: () => {
            changedBinary.sha256 = '0'.repeat(64);
          },
        },
      }),
      (error: Error) => error.message === 'OWNER_UNAVAILABLE',
    );
    assert.equal(existsSync(neverStarted), false, 'changed owner trust blocks START');
    const revoked = port.prepare();
    const revokeController = new AbortController();
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require("fs").writeFileSync(${JSON.stringify(neverStarted)}, "started")`],
        timeoutMs: 5000,
        maxBytes: 1024,
        signal: revokeController.signal,
        owned: { ...revoked, beforeSpawn: () => revokeController.abort() },
      }),
      (error: Error) => error.message === 'OWNER_ABORTED',
    );
    assert.equal(existsSync(neverStarted), false);
    assert.equal(port.lookup(revoked.target.ref), 'unverified');
    const failedReceipt = port.prepare();
    const failedPath = join(failedReceipt.target.root, `${failedReceipt.target.ref.attemptId}.json`);
    const receiptFailure = await runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: ['-e', 'require("fs").writeFileSync(process.argv[1], "{}")', failedPath],
      timeoutMs: 5000,
      maxBytes: 1024,
      owned: { ...failedReceipt, beforeSpawn() {} },
    });
    assert.equal(receiptFailure.errorCode, 'RECEIPT_FAILED');
    assert.equal(receiptFailure.localStop, 'unverified');
    assert.equal(port.lookup(failedReceipt.target.ref), 'unverified');
  },
);

test(
  'Windows process owner preserves argv, allowlisted env, stdin, stdout, and stderr',
  { skip: process.platform !== 'win32' },
  async () => {
    const cwd = await fixtureDir();
    const input = 'stdin Ω from harness';
    const source = [
      "let data='';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', chunk => data += chunk);",
      "process.stdin.on('end', () => {",
      '  process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), allowed: process.env.PYTHONUTF8, forbidden: process.env.HARNESS_PARENT_MARKER ?? null, path: process.env.PATH ?? null, data }));',
      "  process.stderr.write('stderr Ω');",
      '});',
    ].join('');
    const result = await runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: [
        '-e',
        source,
        '',
        'space arg',
        'quotes"and\\tail',
        'trailing slash with space\\',
        '東京',
        'https://host/path?a=b',
        '../data',
        '--output=C:\\data',
        '-e',
      ],
      env: { ...process.env, PYTHONUTF8: '1', HARNESS_PARENT_MARKER: 'must-not-cross-owner' },
      input,
      timeoutMs: 10_000,
    });
    assert.equal(result.localStop, 'verified');
    assert.equal(result.code, 0);
    assert.equal(result.errorCode, undefined);
    assert.equal(result.stderr.toString('utf8'), 'stderr Ω');
    const child = JSON.parse(result.stdout.toString('utf8')) as {
      argv: string[];
      allowed: string;
      forbidden: string | null;
      path: string | null;
      data: string;
    };
    assert.deepEqual(child.argv, [
      '',
      'space arg',
      'quotes"and\\tail',
      'trailing slash with space\\',
      '東京',
      'https://host/path?a=b',
      '../data',
      '--output=C:\\data',
      '-e',
    ]);
    assert.equal(child.allowed, '1');
    assert.equal(child.forbidden, null);
    assert.equal(child.path, null);
    assert.equal(child.data, input);
  },
);

test('receipt-v1 reports the first overflowing output channel', { skip: process.platform !== 'win32', timeout: 15_000 }, async () => {
  const cwd = await fixtureDir();
  const profileDir = await fixtureDir();
  const helperPath = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'app/native-bin/win32-x64/ProcessOwner.exe');
  const binary = { exe: helperPath, sha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex') };
  const port = createLocalOwnerPort(profileDir, 'c61c81c2-a731-48a3-890a-6f22ed3501cc', binary);
  for (const channel of ['stdout', 'stderr'] as const) {
    const prepared = port.prepare();
    const result = await runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: ['-e', `process.${channel}.write('12345');setInterval(()=>{},1000)`],
      timeoutMs: 5000,
      maxBytes: 4,
      owned: { ...prepared, beforeSpawn() {} },
    });
    assert.equal(result.stopReason, 'LIMIT');
    assert.equal(result.limitStream, channel);
    assert.equal(result[channel].length, 4);
    assert.equal(port.lookup(prepared.target.ref), 'verified');
  }
  const simultaneous = port.prepare();
  const result = await runWindowsOwned({
    executable: nodePath(),
    cwd,
    argv: ['-e', "process.stdout.write('12345');process.stderr.write('67890');setInterval(()=>{},1000)"],
    timeoutMs: 5000,
    maxBytes: 4,
    owned: { ...simultaneous, beforeSpawn() {} },
  });
  assert.equal(result.stopReason, 'LIMIT');
  assert.ok(result.limitStream === 'stdout' || result.limitStream === 'stderr');
  assert.ok(result.stdout.length <= 4 && result.stderr.length <= 4);
  assert.equal(port.lookup(simultaneous.target.ref), 'verified');
});

test(
  'killGroup does not report killed without a verified terminal STOP receipt',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const dataDir = await fixtureDir();
    const fakeHelper = compileCSharp(cwd, 'StopWithoutDone', protocolFixtureSource);
    writeFileSync(fakeHelper.replace(/\.exe$/i, '.mode'), 'stopNoDone');
    const marker = fakeHelper.replace(/\.exe$/i, '.started');
    const owner = createLocalOwnerPort(dataDir, 'c61c81c2-a731-48a3-890a-6f22ed3501cc', {
      exe: fakeHelper,
      sha256: createHash('sha256').update(readFileSync(fakeHelper)).digest('hex'),
    });
    const prepared = owner.prepare();
    const group = `owned-no-done-${process.pid}-${Date.now()}`;
    const pending = run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      cwd,
      env: { SystemRoot: process.env.SystemRoot },
      maxBytes: 1024,
      mode: 'adapter',
      owned: { ...prepared, beforeSpawn() {} },
      timeoutMs: 5000,
      group,
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(10);
    assert.ok(existsSync(marker), 'fault helper received START and INPUT before group STOP');
    await killGroup(group);
    const result = await pending;
    assert.equal(result.killed, false);
    assert.equal(result.localStop, 'unverified');
    assert.equal(result.spawnError, 'OWNER_ABORT_UNVERIFIED');
    assert.equal(owner.lookup(prepared.target.ref), 'unverified');
    assert.equal(liveCount(group), 0);
  },
);

test(
  'wrapper rejects malformed DONE, trailing frames, helper exit mismatch, and over-cap output',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const helperPath = compileCSharp(cwd, 'ProtocolFixture', protocolFixtureSource);
    const modePath = helperPath.replace(/\.exe$/i, '.mode');
    const setMode = (mode: string) => writeFileSync(modePath, mode, 'utf8');
    const invoke = (maxBytes = 1024 * 1024, onStdout?: (chunk: Buffer) => void) =>
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', 'process.exit(0)'],
        timeoutMs: 2000,
        maxBytes,
        helperPath,
        onStdout,
      });
    const rejectedModes: Array<[string, string]> = [
      ['duplicatejson', 'OWNER_BAD_JSON'],
      ['unknownjson', 'OWNER_BAD_DONE_STATE'],
      ['contradictory', 'OWNER_BAD_DONE_STATE'],
      ['oversized4097', 'OWNER_BAD_DONE_STATE'],
      ['duplicate', 'OWNER_TRAILING_DATA'],
      ['trailing', 'OWNER_TRAILING_DATA'],
      ['wrongexit', 'OWNER_HELPER_EXIT_FAILED'],
      ['hang', 'OWNER_TERMINAL_TIMEOUT'],
    ];
    for (const [mode, code] of rejectedModes) {
      setMode(mode);
      await assert.rejects(invoke(), (error: Error) => error.message === code, mode);
    }

    setMode('padded4096');
    const exactDone = await invoke();
    assert.equal(exactDone.localStop, 'verified');
    assert.equal(exactDone.code, 0);

    setMode('serviceerror');
    const serviceFailure = await invoke();
    assert.equal(serviceFailure.localStop, 'unverified');
    assert.equal(serviceFailure.errorCode, 'BAD_CWD');

    setMode('outputcap');
    let published = 0;
    await assert.rejects(
      invoke(3, () => published++),
      (error: Error) => error.message === 'OWNER_OUTPUT_LIMIT',
    );
    assert.equal(published, 1, 'frame beyond the aggregate cap reached the callback');

    setMode('outputcapstderr');
    let publishedStderr = 0;
    await assert.rejects(
      runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', 'process.exit(0)'],
        timeoutMs: 2000,
        maxBytes: 3,
        helperPath,
        onStderr: () => publishedStderr++,
      }),
      (error: Error) => error.message === 'OWNER_OUTPUT_LIMIT',
    );
    assert.equal(publishedStderr, 1, 'stderr frame beyond its aggregate cap reached the callback');

    setMode('outputboundary');
    const exactOutput = await invoke(3);
    assert.equal(exactOutput.stdout.toString('utf8'), 'abc');

    setMode('outputmixed');
    const independentCaps = await invoke(3);
    assert.equal(independentCaps.stdout.toString('utf8'), 'abc');
    assert.equal(independentCaps.stderr.toString('utf8'), 'def');
  },
);

test(
  'TIMEOUT terminates a real detached descendant and the next owned call succeeds',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const marker = join(cwd, 'detached-child.json');
    const probePath = compileCSharp(
      cwd,
      'ProcessProbe',
      [
        'using System;',
        'using System.Runtime.InteropServices;',
        'class ProcessProbe {',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetLastError();',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);',
        '  static int Main(string[] args) {',
        '    IntPtr handle = OpenProcess(0x00100400, false, UInt32.Parse(args[0]));',
        '    if (handle == IntPtr.Zero) return 2;',
        '    bool inJob; if (!IsProcessInJob(handle, IntPtr.Zero, out inJob)) return 3;',
        '    Console.WriteLine(inJob ? "READY_IN_JOB" : "READY_NOT_IN_JOB"); Console.In.ReadLine();',
        '    uint wait = WaitForSingleObject(handle, 2000); uint exitCode;',
        '    bool gotExit = GetExitCodeProcess(handle, out exitCode);',
        '    Console.WriteLine("WAIT=" + wait.ToString("X8") + " EXIT=" + (gotExit ? exitCode.ToString("X8") : "ERROR_" + GetLastError().ToString()));',
        '    CloseHandle(handle); return 0;',
        '  }',
        '}',
      ].join('\n'),
    );
    const probeState: { child?: ChildProcess } = {};
    let probeText = '';
    let resolveProbeReady!: () => void;
    let rejectProbeReady!: (error: Error) => void;
    const probeReady = new Promise<void>((resolveReady, rejectReady) => {
      resolveProbeReady = resolveReady;
      rejectProbeReady = rejectReady;
    });
    const childScript = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid}));setInterval(()=>process.stdout.write('still alive\\n'),100);setTimeout(()=>process.exit(0),8000);`;
    const parentScript = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{detached:true,stdio:['ignore','inherit','inherit'],windowsHide:true});fs.writeFileSync(${JSON.stringify(join(cwd, 'parent.pid'))},String(process.pid));process.stdout.write('parent exited\\n');process.exit(0);`;
    const result = await runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: ['-e', parentScript],
      timeoutMs: 750,
      maxBytes: 1024 * 1024,
      onStdout: () => {
        if (probeState.child || !existsSync(marker)) return;
        const childInfo = JSON.parse(readFileSync(marker, 'utf8')) as { pid: number };
        const probe = spawn(probePath, [String(childInfo.pid)], {
          cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        fixtures.add(probe);
        probeState.child = probe;
        probe.stdout?.on('data', (chunk: Buffer) => {
          probeText += chunk.toString('utf8');
          if (probeText.includes('READY_IN_JOB') || probeText.includes('READY_NOT_IN_JOB')) resolveProbeReady();
        });
      },
    });
    assert.equal(result.stopReason, 'TIMEOUT');
    assert.equal(result.localStop, 'verified');
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout.toString('utf8'), /parent exited/);
    const probe = probeState.child;
    assert.ok(probe, 'the test did not capture the detached child before timeout');
    await probeReady;
    assert.match(probeText, /READY_IN_JOB/);
    probe.stdin?.write('\n');
    let probeExit = '';
    await new Promise<void>((resolveProbeExit, rejectProbeExit) => {
      probe!.stdout?.on('data', (chunk: Buffer) => {
        probeExit += chunk.toString('utf8');
        if (probeExit.includes('WAIT=')) resolveProbeExit();
      });
      probe.once('error', rejectProbeReady);
      probe.once('exit', (code) => {
        if (!probeText.includes('READY_IN_JOB') && !probeText.includes('READY_NOT_IN_JOB'))
          rejectProbeReady(new Error(`process probe failed before readiness (${code})`));
      });
      probe!.once('error', rejectProbeExit);
    });
    assert.match(probeExit, /WAIT=00000000 EXIT=E0000001/);

    const recovery = await runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: ['-e', "process.stdout.write('recovered')"],
      timeoutMs: 5000,
    });
    assert.equal(recovery.localStop, 'verified');
    assert.equal(recovery.code, 0);
    assert.equal(recovery.stdout.toString('utf8'), 'recovered');
    probe.kill();
  },
);

test(
  'a live root process gets a verified stop for TIMEOUT, LIMIT, STOP, and blocked stdin',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async (t) => {
    const cwd = await fixtureDir();
    const node = nodePath();
    const assertStopped = (result: Awaited<ReturnType<typeof runWindowsOwned>>, reason: string) => {
      assert.equal(result.localStop, 'verified');
      assert.equal(result.stopReason, reason);
      assert.equal(result.code, null);
      assert.notEqual(result.exitCode, null);
    };

    await t.test('TIMEOUT', async () => {
      const result = await runWindowsOwned({
        executable: node,
        cwd,
        argv: ['-e', 'setInterval(() => {}, 1000)'],
        timeoutMs: 150,
      });
      assertStopped(result, 'TIMEOUT');
    });

    await t.test('LIMIT', async () => {
      const result = await runWindowsOwned({
        executable: node,
        cwd,
        argv: ['-e', "process.stdout.write('x'.repeat(8192));setInterval(()=>{},1000)"],
        timeoutMs: 5000,
        maxBytes: 4096,
      });
      assertStopped(result, 'LIMIT');
      assert.equal(result.stdout.length, 4096, 'native owner should publish only bytes within the per-channel limit');
      assert.equal(result.limitStream, undefined, 'standalone v1 DONE schema remains unchanged');
    });

    await t.test('STOP', async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      try {
        const result = await runWindowsOwned({
          executable: node,
          cwd,
          argv: ['-e', 'setInterval(() => {}, 1000)'],
          timeoutMs: 5000,
          signal: controller.signal,
        });
        assertStopped(result, 'STOP');
      } finally {
        clearTimeout(timer);
      }
    });

    await t.test('blocked stdin still receives STOP over control', async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      try {
        const result = await runWindowsOwned({
          executable: node,
          cwd,
          argv: ['-e', 'setInterval(() => {}, 1000)'],
          input: Buffer.alloc(1024 * 1024, 65),
          timeoutMs: 5000,
          signal: controller.signal,
        });
        assertStopped(result, 'STOP');
      } finally {
        clearTimeout(timer);
      }
    });
  },
);

test('helper spawn errors and event callback rejections are contained and redacted', { skip: process.platform !== 'win32' }, async () => {
  const cwd = await fixtureDir();
  await assert.rejects(
    runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: ['-e', "process.stdout.write('unused')"],
      timeoutMs: 5000,
      helperPath: join(cwd, 'missing-owner.exe'),
    }),
    (error: Error) => error.message === 'OWNER_UNAVAILABLE',
  );
  await assert.rejects(
    runWindowsOwned({
      executable: nodePath(),
      cwd,
      argv: [],
      timeoutMs: 5000,
      helperPath: `${nodePath()}\0MOCK_SECRET`,
    }),
    (error: Error) => error.message === 'OWNER_UNAVAILABLE' && !error.message.includes('MOCK_SECRET'),
  );
  await assert.rejects(
    runWindowsOwned({
      executable: nodePath(),
      cwd: `${cwd}\0MOCK_SECRET`,
      argv: [],
      timeoutMs: 5000,
    }),
    (error: Error) => error.message === 'OWNER_BAD_OPTIONS' && !error.message.includes('MOCK_SECRET'),
  );

  const result = await runWindowsOwned({
    executable: nodePath(),
    cwd,
    argv: ['-e', "process.stdout.write('callback chunk');setInterval(()=>{},1000)"],
    timeoutMs: 5000,
    onStdout: async () => {
      await delay(1);
      throw new Error('REVIEW_CALLBACK_SECRET');
    },
  });
  assert.equal(result.localStop, 'verified');
  assert.equal(result.stopReason, 'STOP');
  assert.equal(result.errorCode, 'OWNER_CALLBACK_FAILED');
  assert.equal(result.stdout.length, 0);

  const callbackStarted = Date.now();
  const neverSettling = await runWindowsOwned({
    executable: nodePath(),
    cwd,
    argv: ['-e', "process.stdout.write('never-resolved callback');setInterval(()=>{},1000)"],
    timeoutMs: 5000,
    onStdout: () => new Promise<void>(() => {}),
  });
  assert.ok(Date.now() - callbackStarted < 2500, 'thenable callback should be rejected without awaiting it');
  assert.equal(neverSettling.localStop, 'verified');
  assert.equal(neverSettling.stopReason, 'STOP');
  assert.equal(neverSettling.errorCode, 'OWNER_CALLBACK_FAILED');

  const stderrAsyncRejection = await runWindowsOwned({
    executable: nodePath(),
    cwd,
    argv: ['-e', "process.stderr.write('stderr callback chunk');setInterval(()=>{},1000)"],
    timeoutMs: 5000,
    onStderr: async () => {
      await delay(1);
      throw new Error('REVIEW_STDERR_CALLBACK_SECRET');
    },
  });
  assert.equal(stderrAsyncRejection.localStop, 'verified');
  assert.equal(stderrAsyncRejection.stopReason, 'STOP');
  assert.equal(stderrAsyncRejection.errorCode, 'OWNER_CALLBACK_FAILED');

  const stderrNeverSettling = await runWindowsOwned({
    executable: nodePath(),
    cwd,
    argv: ['-e', "process.stderr.write('stderr callback chunk');setInterval(()=>{},1000)"],
    timeoutMs: 5000,
    onStderr: () => new Promise<void>(() => {}),
  });
  assert.equal(stderrNeverSettling.localStop, 'verified');
  assert.equal(stderrNeverSettling.stopReason, 'STOP');
  assert.equal(stderrNeverSettling.errorCode, 'OWNER_CALLBACK_FAILED');

  const synchronousThrow = await runWindowsOwned({
    executable: nodePath(),
    cwd,
    argv: ['-e', "process.stdout.write('sync callback chunk');setInterval(()=>{},1000)"],
    timeoutMs: 5000,
    onStdout: () => {
      throw new Error('REVIEW_SYNC_CALLBACK_SECRET');
    },
  });
  assert.equal(synchronousThrow.localStop, 'verified');
  assert.equal(synchronousThrow.stopReason, 'STOP');
  assert.equal(synchronousThrow.errorCode, 'OWNER_CALLBACK_FAILED');

  const recovery = await runWindowsOwned({ executable: nodePath(), cwd, argv: ['-e', 'process.exit(0)'], timeoutMs: 2000 });
  assert.equal(recovery.code, 0);
  assert.equal(recovery.errorCode, undefined);
});

test(
  'host death closes control and the helper kills its owned process',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const profileDir = await fixtureDir();
    const marker = join(cwd, 'owned-process.pid');
    const hostScript = join(cwd, 'host.mjs');
    const ownerUrl = new URL('./windows-owner.ts', import.meta.url).href;
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(repositoryRoot, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const binary = { exe: helperPath, sha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex') };
    const profileId = 'c61c81c2-a731-48a3-890a-6f22ed3501cc';
    const attemptId = randomUUID();
    const ownerId = randomUUID();
    const receiptRoot = join(profileDir, 'adapters', 'local-stops');
    mkdirSync(receiptRoot, { recursive: true });
    const receiptPath = join(receiptRoot, `${attemptId}.json`);
    const childCode = `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));setInterval(()=>{},1000)`;
    writeFileSync(
      hostScript,
      `import { runWindowsOwned } from ${JSON.stringify(ownerUrl)};\nawait runWindowsOwned({ executable: ${JSON.stringify(nodePath())}, cwd: ${JSON.stringify(cwd)}, argv: ['-e', ${JSON.stringify(childCode)}], timeoutMs: 20000, maxBytes: 1024, owned: { binary: ${JSON.stringify(binary)}, target: { root: ${JSON.stringify(receiptRoot)}, ref: { profileId: ${JSON.stringify(profileId)}, attemptId: ${JSON.stringify(attemptId)}, ownerId: ${JSON.stringify(ownerId)} } }, beforeSpawn() {} } });\n`,
      'utf8',
    );

    const host = spawn(nodePath(), ['--import', 'tsx', hostScript], { cwd: repositoryRoot, windowsHide: true, stdio: 'ignore' });
    fixtures.add(host);
    let ownedPid: number | undefined;
    const readyDeadline = Date.now() + 5000;
    while (Date.now() < readyDeadline && ownedPid === undefined) {
      if (existsSync(marker)) {
        const parsed = Number(readFileSync(marker, 'utf8'));
        if (Number.isInteger(parsed) && parsed > 0) ownedPid = parsed;
      }
      if (host.exitCode !== null) break;
      await delay(20);
    }
    assert.ok(ownedPid, 'owned process did not start');

    const hostExited = new Promise<void>((resolveExit) => host.once('exit', () => resolveExit()));
    const killedHost = spawnSync('taskkill.exe', ['/PID', String(host.pid), '/F'], { windowsHide: true, encoding: 'utf8' });
    assert.equal(killedHost.status, 0, killedHost.stderr || killedHost.stdout);
    await Promise.race([hostExited, delay(2000)]);
    assert.ok(host.exitCode !== null || host.signalCode !== null, 'host process did not exit');

    const cleanupDeadline = Date.now() + 5000;
    let ownedAlive = true;
    while (Date.now() < cleanupDeadline) {
      try {
        process.kill(ownedPid, 0);
        ownedAlive = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') ownedAlive = false;
        else throw error;
      }
      if (!ownedAlive) break;
      await delay(50);
    }
    assert.equal(ownedAlive, false, `owned PID ${ownedPid} survived host death`);
    const receiptDeadline = Date.now() + 5000;
    while (!existsSync(receiptPath) && Date.now() < receiptDeadline) await delay(20);
    assert.ok(existsSync(receiptPath), 'the helper publishes the receipt after control EOF');
    assert.deepEqual(JSON.parse(readFileSync(receiptPath, 'utf8')), {
      version: 1,
      profileId,
      attemptId,
      ownerId,
      localStop: 'verified',
    });
  },
);

test(
  'READY gates invalid headers until OWNER_NOT_READY and valid versions before START',
  { skip: process.platform !== 'win32', timeout: 90_000 },
  async () => {
    const cwd = await fixtureDir();
    const beforeReady = compileCSharp(
      cwd,
      'SilentBeforeReady',
      'using System.Threading; class SilentBeforeReady { static int Main() { Thread.Sleep(6500); return 0; } }',
    );
    const afterReadySource =
      'using System; using System.IO; using System.Threading; class SilentAfterReady { static int Main() { byte[] b = new byte[] { 4, 1, 0, 0, 0, 1 }; Stream s = Console.OpenStandardOutput(); s.Write(b, 0, b.Length); s.Flush(); Thread.Sleep(20000); return 0; } }';
    const afterReady = compileCSharp(cwd, 'SilentAfterReady', afterReadySource);
    type ReadyGateRun = {
      child?: ChildProcess;
      stdout: Buffer;
      stderr: string;
      frameKinds: number[];
      startBeforeVersion: boolean;
      readySeen: Promise<void>;
      headerSeen: Promise<void>;
      closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      execution: Promise<{ kind: 'result'; result: Awaited<ReturnType<typeof runWindowsOwned>> } | { kind: 'error'; error: string }>;
      readyPath: string;
      headerGate: string;
      byteGates: string[];
      splitHeader: boolean;
      versionGate: string;
      versionSent: string;
      helperPath: string;
      fixtureDigest: string;
      helperDigest: string;
      wrapperDigest: string;
      phases: Array<{ ms: number; phase: string; detail?: unknown }>;
      recordPhase: (phase: string, detail?: unknown) => void;
    };
    const readyGateFixture = (label: string, length: 0 | 1 | 2, splitHeader = false) => {
      const readyPath = join(cwd, `${label}-ready`);
      const headerGate = join(cwd, `${label}-header-gate`);
      const byteGates = Array.from({ length: 4 }, (_, index) => join(cwd, `${label}-byte-${index}-gate`));
      const versionGate = join(cwd, `${label}-version-gate`);
      const versionSent = join(cwd, `${label}-version-sent`);
      const sourcePath = join(cwd, `${label}.cs`);
      const fixtureSource = [
        'using System;',
        'using System.Collections.Generic;',
        'using System.IO;',
        'using System.Text;',
        'using System.Threading;',
        'using System.Web.Script.Serialization;',
        'class ReadyGateFixture {',
        '  static Stream input=Console.OpenStandardInput(); static Stream output=Console.OpenStandardOutput();',
        '  static void WaitFile(string path) { int tries=0; while(!File.Exists(path) && tries++<12000) Thread.Sleep(5); }',
        '  static byte[] Read(int size) { byte[] data=new byte[size]; int offset=0; while(offset<size) { int n=input.Read(data,offset,size-offset); if(n==0) throw new EndOfStreamException(); offset+=n; } return data; }',
        '  static byte ReadFrame(out byte[] payload) { int kind=input.ReadByte(); if(kind<0) throw new EndOfStreamException(); uint length=BitConverter.ToUInt32(Read(4),0); payload=Read((int)length); return (byte)kind; }',
        '  static void Send(byte kind, byte[] payload) { byte[] frame=new byte[5+payload.Length]; frame[0]=kind; Buffer.BlockCopy(BitConverter.GetBytes((uint)payload.Length),0,frame,1,4); Buffer.BlockCopy(payload,0,frame,5,payload.Length); output.Write(frame,0,frame.Length); output.Flush(); }',
        '  static int Main() {',
        `    Console.Error.WriteLine("FIXTURE_READY"); Console.Error.Flush(); File.WriteAllText(${JSON.stringify(readyPath)},"ready"); WaitFile(${JSON.stringify(headerGate)});`,
        `    byte[] header=new byte[]{4,${length},0,0,0}; ${splitHeader ? `string[] gates=new string[]{${byteGates.map((gate) => JSON.stringify(gate)).join(',')}}; for(int i=0;i<header.Length;i++){output.WriteByte(header[i]);output.Flush();if(i<gates.Length)WaitFile(gates[i]);}` : 'output.Write(header,0,5); output.Flush();'}`,
        `    WaitFile(${JSON.stringify(versionGate)}); output.WriteByte(1); output.Flush(); File.WriteAllText(${JSON.stringify(versionSent)},"1");`,
        '    byte[] requestBytes; if(ReadFrame(out requestBytes)!=1) return 4;',
        '    var request=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(requestBytes)); string id=(string)request["requestId"];',
        '    byte[] inputBytes; if(ReadFrame(out inputBytes)!=2) return 5;',
        '    string done="{\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"verified\\",\\"code\\":0,\\"exitCode\\":0}";',
        '    Send(7,Encoding.UTF8.GetBytes(done)); return 0;',
        '  }',
        '}',
      ].join('\n');
      const helperPath = compileCSharp(cwd, label, fixtureSource);
      const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
      const fixtureDigest = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
      const helperDigest = createHash('sha256').update(readFileSync(helperPath)).digest('hex');
      const wrapperDigest = createHash('sha256')
        .update(readFileSync(join(repositoryRoot, 'core/src/windows-owner.ts')))
        .digest('hex');
      const phaseStarted = performance.now();
      const phases: Array<{ ms: number; phase: string; detail?: unknown }> = [];
      const recordPhase = (phase: string, detail?: unknown) => {
        phases.push({ ms: Math.round((performance.now() - phaseStarted) * 10) / 10, phase, ...(detail === undefined ? {} : { detail }) });
      };
      const fixtureRun: ReadyGateRun = {
        stdout: Buffer.alloc(0),
        stderr: '',
        frameKinds: [],
        startBeforeVersion: false,
        readySeen: Promise.resolve(),
        headerSeen: Promise.resolve(),
        closed: Promise.resolve({ code: null, signal: null }),
        execution: Promise.resolve({ kind: 'error', error: 'run not started' }),
        readyPath,
        headerGate,
        byteGates,
        splitHeader,
        versionGate,
        versionSent,
        helperPath,
        fixtureDigest,
        helperDigest,
        wrapperDigest,
        phases,
        recordPhase,
      };
      let resolveReady!: () => void;
      let resolveHeader!: () => void;
      let resolveClose!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
      fixtureRun.readySeen = new Promise<void>((resolveReadySignal) => {
        resolveReady = resolveReadySignal;
      });
      fixtureRun.headerSeen = new Promise<void>((resolveHeaderSignal) => {
        resolveHeader = resolveHeaderSignal;
      });
      fixtureRun.closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClosed) => {
        resolveClose = resolveClosed;
      });
      fixtureRun.execution = runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(cwd, 'early-target-started'))}, 'started')`],
        input: '',
        timeoutMs: 10_000,
        helperPath,
        onHelper: (helper) => {
          fixtureRun.child = helper;
          fixtures.add(helper);
          recordPhase('helper-started', { pid: helper.pid });
          helper.once('close', (code, signal) => resolveClose({ code, signal }));
          helper.stdout?.on('data', (chunk: Buffer) => {
            fixtureRun.stdout = Buffer.concat([fixtureRun.stdout, chunk]);
            if (fixtureRun.stdout.length >= 5) {
              recordPhase('header-bytes-observed', { hex: fixtureRun.stdout.subarray(0, 5).toString('hex') });
              resolveHeader();
            }
          });
          helper.stderr?.on('data', (chunk: Buffer) => {
            fixtureRun.stderr += chunk.toString('utf8');
            if (fixtureRun.stderr.includes('FIXTURE_READY')) {
              recordPhase('fixture-ready-signal');
              resolveReady();
            }
          });
          const stream = helper.stdin as unknown as { write: (...args: unknown[]) => boolean };
          const originalWrite = stream.write.bind(stream);
          stream.write = (...args: unknown[]) => {
            const value = args[0];
            if (Buffer.isBuffer(value) && value.length >= 5 && value.readUInt32LE(1) === value.length - 5) {
              const kind = value[0]!;
              fixtureRun.frameKinds.push(kind);
              recordPhase('core-to-helper-frame', { kind, observedVersion1: fixtureRun.stdout.length >= 6 && fixtureRun.stdout[5] === 1 });
              if (
                kind === 1 &&
                !(fixtureRun.stdout.length >= 6 && fixtureRun.stdout[0] === 4 && fixtureRun.stdout[1] === 1 && fixtureRun.stdout[5] === 1)
              )
                fixtureRun.startBeforeVersion = true;
            }
            return originalWrite(...args);
          };
        },
      }).then(
        (result) => {
          recordPhase('wrapper-result', { code: result.code });
          return { kind: 'result' as const, result };
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          recordPhase('wrapper-error', { message });
          return { kind: 'error' as const, error: message };
        },
      );
      return fixtureRun;
    };
    const waitForBytes = async (gate: ReadyGateRun, count: number, description: string) => {
      const deadline = performance.now() + 15_000;
      while (gate.stdout.length < count && performance.now() < deadline) await delay(5);
      assert.ok(gate.stdout.length >= count, `${description} was not observed; bytes=${gate.stdout.toString('hex')}`);
    };
    const waitWithin = async <T>(promise: Promise<T>, description: string, timeoutMs = 15_000): Promise<T> => {
      let timer!: NodeJS.Timeout;
      try {
        return await Promise.race([
          promise,
          new Promise<T>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${description} timed out`)), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    const abort = new AbortController();
    const earlyTarget = join(cwd, 'early-target-started');
    const abortTimer = setTimeout(() => abort.abort(), 50);
    try {
      await assert.rejects(
        runWindowsOwned({
          executable: nodePath(),
          cwd,
          argv: ['-e', `require('fs').writeFileSync(${JSON.stringify(earlyTarget)}, 'started')`],
          timeoutMs: 100,
          helperPath: beforeReady,
          signal: abort.signal,
        }),
        (error: Error) => error.message === 'OWNER_ABORTED',
      );
      assert.equal(existsSync(earlyTarget), false, 'target started before START was accepted');
    } finally {
      clearTimeout(abortTimer);
    }

    await assert.rejects(
      runWindowsOwned({ executable: nodePath(), cwd, argv: [], timeoutMs: 100, helperPath: beforeReady }),
      (error: Error) => error.message === 'OWNER_READY_TIMEOUT',
    );

    for (const [label, length, splitHeader] of [
      ['zero', 0, false],
      ['zero-split', 0, true],
      ['two', 2, false],
      ['two-split', 2, true],
    ] as const) {
      const gate = readyGateFixture(`ReadyLength${label}`, length, splitHeader);
      try {
        await waitWithin(gate.readySeen, `${label}: fixture readiness`);
        assert.equal(existsSync(gate.headerGate), false);
        writeFileSync(gate.headerGate, 'release-header');
        gate.recordPhase('header-release-signal');
        if (splitHeader) {
          for (let index = 0; index < 5; index++) {
            await waitForBytes(gate, index + 1, `${label}: header byte ${index + 1}`);
            gate.recordPhase('split-header-byte-observed', { index, prefix: gate.stdout.subarray(0, index + 1).toString('hex') });
            if (index < 4) {
              writeFileSync(gate.byteGates[index]!, 'release-next-byte');
              gate.recordPhase('split-header-next-byte-release', { index: index + 1 });
            }
          }
        } else {
          await waitWithin(gate.headerSeen, `${label}: exact five-byte header`);
        }
        const expectedHeader = Buffer.from([4, length, 0, 0, 0]);
        assert.equal(gate.stdout.length, 5, `${label}: fixture emitted exactly five bytes before its version gate`);
        assert.deepEqual(gate.stdout, expectedHeader);
        const outcome = await waitWithin(gate.execution, `${label}: OWNER_NOT_READY`);
        assert.equal(outcome.kind, 'error', `${label}: ${JSON.stringify(outcome)}`);
        if (outcome.kind === 'error') assert.equal(outcome.error, 'OWNER_NOT_READY');
        gate.recordPhase('OWNER_NOT_READY-before-version-release');
        if (gate.child) await waitWithin(gate.closed, `${label}: helper exit`);
        assert.equal(existsSync(gate.versionGate), false, `${label}: the test never released version or EOF`);
        assert.equal(existsSync(gate.versionSent), false, `${label}: fixture never wrote a version byte`);
        assert.equal(gate.frameKinds.includes(1), false, `${label}: START was not written to the helper stream`);
        assert.equal(gate.frameKinds.includes(2), false, `${label}: INPUT was not written to the helper stream`);
        assert.equal(existsSync(earlyTarget), false, `${label}: the target did not start`);
        console.log(
          'TASK_A6_READY_INVALID',
          JSON.stringify({
            label,
            splitHeader,
            expectedHeader: expectedHeader.toString('hex'),
            observedHeader: gate.stdout.toString('hex'),
            frameKinds: gate.frameKinds,
            helperExit: gate.child?.exitCode,
            fixtureDigest: gate.fixtureDigest,
            helperDigest: gate.helperDigest,
            wrapperDigest: gate.wrapperDigest,
            phases: gate.phases,
          }),
        );
      } finally {
        if (gate.child && gate.child.exitCode === null) gate.child.kill();
        if (gate.child) await waitWithin(gate.closed, `${label}: helper cleanup`);
      }
    }

    const validGate = readyGateFixture('ReadyLengthOne', 1);
    try {
      await waitWithin(validGate.readySeen, 'valid fixture readiness');
      writeFileSync(validGate.headerGate, 'release-header');
      validGate.recordPhase('header-release-signal');
      await waitWithin(validGate.headerSeen, 'valid five-byte header');
      assert.deepEqual(validGate.stdout, Buffer.from([4, 1, 0, 0, 0]));
      assert.deepEqual(validGate.frameKinds, [], 'the wrapper waits for the sixth version byte');
      assert.equal(validGate.child?.exitCode, null, 'the fixture remains blocked at the version gate');
      writeFileSync(validGate.versionGate, 'release-version');
      validGate.recordPhase('version-1-release-signal');
      const validOutcome = await waitWithin(validGate.execution, 'valid version and START');
      assert.equal(validOutcome.kind, 'result', JSON.stringify(validOutcome));
      if (validOutcome.kind === 'result') assert.equal(validOutcome.result.code, 0);
      assert.equal(validGate.stdout[5], 1, 'the actual version byte was observed before START');
      assert.equal(validGate.startBeforeVersion, false, 'START reached the helper only after the wrapper observed version 1');
      assert.deepEqual(validGate.frameKinds, [1, 2]);
      assert.equal(existsSync(validGate.versionSent), true);
      const validExit = await waitWithin(validGate.closed, 'valid fixture exit');
      assert.equal(validExit.code, 0);
      console.log(
        'TASK_A6_READY_VALID',
        JSON.stringify({
          observedHeaderAndVersion: validGate.stdout.subarray(0, 6).toString('hex'),
          frameKinds: validGate.frameKinds,
          startBeforeVersion: validGate.startBeforeVersion,
          helperExit: validExit.code,
          fixtureDigest: validGate.fixtureDigest,
          helperDigest: validGate.helperDigest,
          wrapperDigest: validGate.wrapperDigest,
          phases: validGate.phases,
        }),
      );
    } finally {
      if (validGate.child && validGate.child.exitCode === null) validGate.child.kill();
      if (validGate.child) await waitWithin(validGate.closed, 'valid fixture cleanup');
    }

    await assert.rejects(
      runWindowsOwned({ executable: nodePath(), cwd, argv: [], timeoutMs: 100, helperPath: afterReady }),
      (error: Error) => error.message === 'OWNER_OUTER_DEADLINE',
    );
  },
);

test(
  'native framed protocol accepts partial headers and UTF-8 input frames',
  { skip: process.platform !== 'win32', timeout: 10_000 },
  async () => {
    const cwd = await fixtureDir();
    const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(root, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const helper = spawn(helperPath, [], {
      cwd,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    fixtures.add(helper);
    const read = frameReader(helper.stdout!);
    const diagnostics: Buffer[] = [];
    helper.stderr?.on('data', (chunk: Buffer) => diagnostics.push(chunk));
    try {
      const readyHeader = await read(5);
      assert.equal(readyHeader[0], 4);
      assert.equal(readyHeader.readUInt32LE(1), 1);
      assert.equal((await read(1))[0], 1);

      const requestId = randomUUID();
      const start = Buffer.from(
        JSON.stringify({
          protocol: 1,
          requestId,
          executable: nodePath(),
          cwd,
          argv: [
            '-e',
            "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>process.stdout.write(s));",
          ],
          env: {
            SystemRoot: process.env.SystemRoot,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
          },
          timeoutMs: 5000,
          maxBytes: 1024 * 1024,
        }).replace('"protocol":1', '"\\u0070rotocol":1'),
        'utf8',
      );
      const input = Buffer.from('fragmented Ω', 'utf8');
      const startFrame = makeFrame(1, start);
      helper.stdin!.write(startFrame.subarray(0, 2));
      await delay(5);
      helper.stdin!.write(startFrame.subarray(2, 9));
      await delay(5);
      helper.stdin!.write(startFrame.subarray(9));
      const inputFrame = makeFrame(2, input);
      helper.stdin!.write(inputFrame.subarray(0, 3));
      await delay(5);
      helper.stdin!.write(inputFrame.subarray(3));

      const output: Buffer[] = [];
      const stderr: Buffer[] = [];
      let done: { requestId: string; localStop: string; code: number } | undefined;
      while (!done) {
        const header = await read(5);
        const payload = await read(header.readUInt32LE(1));
        if (header[0] === 5) output.push(payload);
        else if (header[0] === 6) stderr.push(payload);
        else if (header[0] === 7) done = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
        else throw new Error(`unexpected helper frame ${header[0]}`);
      }
      helper.stdin!.end();
      assert.equal(Buffer.concat(output).toString('utf8'), 'fragmented Ω');
      assert.equal(Buffer.concat(stderr).toString('utf8'), '');
      assert.equal(done.requestId, requestId);
      assert.equal(done.localStop, 'verified');
      assert.equal(done.code, 0);
      assert.equal(Buffer.concat(diagnostics).length, 0);
    } finally {
      helper.stdin?.destroy();
      if (helper.exitCode === null) helper.kill();
    }
  },
);

test(
  'native START rejects malformed schema without reflecting requestId or launching the target',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(repositoryRoot, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const targetMarker = join(cwd, 'target-started.marker');
    const base = {
      protocol: 1,
      requestId: randomUUID(),
      executable: nodePath(),
      cwd,
      argv: ['-e', `require('fs').writeFileSync(${JSON.stringify(targetMarker)}, 'started')`],
      env: { SystemRoot: process.env.SystemRoot },
      timeoutMs: 2000,
      maxBytes: 1024 * 1024,
    };
    const validJson = JSON.stringify(base);
    const replaceRootField = (field: keyof typeof base, rawValue: string) =>
      validJson.replace(`"${field}":${JSON.stringify(base[field])}`, `"${field}":${rawValue}`);
    const slash = String.fromCharCode(92);
    const deepArray = '['.repeat(70) + '0' + ']'.repeat(70);
    const invalidEscapeArgv = `["${slash}'",${JSON.stringify(base.argv[0])},${JSON.stringify(base.argv[1])}]`;
    const deepArgv = `[${deepArray},${JSON.stringify(base.argv[0])},${JSON.stringify(base.argv[1])}]`;
    const duplicateEscapedProtocol = validJson.replace('"protocol":1', `"protocol":1,"${slash}u0070rotocol":1`);
    const malformed: Array<[string, string]> = [
      ['non UUID', replaceRootField('requestId', '"not-a-uuid"')],
      ['empty UUID', replaceRootField('requestId', '"00000000-0000-0000-0000-000000000000"')],
      ['braced UUID', replaceRootField('requestId', `"{${base.requestId}}"`)],
      ['padded UUID', replaceRootField('requestId', `" ${base.requestId}"`)],
      ['oversized attempted id', replaceRootField('requestId', `"${'X'.repeat(5000)}"`)],
      ['boolean protocol', replaceRootField('protocol', 'true')],
      ['string timeout', replaceRootField('timeoutMs', '"2000"')],
      ['fractional maxBytes', replaceRootField('maxBytes', '1.5')],
      ['decimal timeout', replaceRootField('timeoutMs', '2000.0')],
      ['environment array', replaceRootField('env', `[${JSON.stringify(process.env.SystemRoot)}]`)],
      ['missing SystemRoot', replaceRootField('env', '{}')],
      ['empty SystemRoot', replaceRootField('env', '{"SystemRoot":""}')],
      ['unknown environment key', replaceRootField('env', `{"SystemRoot":${JSON.stringify(process.env.SystemRoot)},"PATH":"not-allowed"}`)],
      ['unknown field', JSON.stringify({ ...base, extra: 'unexpected' })],
      ['relative executable', replaceRootField('executable', '"node.exe"')],
      ['NUL cwd', replaceRootField('cwd', JSON.stringify(`${cwd}\0`))],
      ['non-string argv', replaceRootField('argv', '["-e",7]')],
      ['invalid escape', replaceRootField('argv', invalidEscapeArgv)],
      [
        'invalid hex escape',
        replaceRootField('argv', ` ["${slash}u12G4",${JSON.stringify(base.argv[0])},${JSON.stringify(base.argv[1])}]`),
      ],
      ['deep nesting', replaceRootField('argv', deepArgv)],
      ['duplicate key', validJson.replace('"protocol":1', '"protocol":1,"protocol":1')],
      ['duplicate escaped key', duplicateEscapedProtocol],
    ];

    for (const [label, json] of malformed) {
      assert.equal(existsSync(targetMarker), false, `${label}: marker leaked from prior case`);
      const helper = spawn(helperPath, [], {
        cwd,
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      fixtures.add(helper);
      helper.stderr?.resume();
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
        helper.once('close', (code, signal) => resolveClose({ code, signal }));
      });
      const read = frameReader(helper.stdout!);
      try {
        const readyHeader = await read(5);
        assert.equal(readyHeader[0], 4, `${label}: READY frame kind`);
        assert.equal(readyHeader.readUInt32LE(1), 1, `${label}: READY frame size`);
        assert.equal((await read(1))[0], 1, `${label}: protocol version`);
        helper.stdin!.write(makeFrame(1, Buffer.from(json, 'utf8')));
        const doneHeader = await read(5);
        assert.equal(doneHeader[0], 7, `${label}: expected safe DONE`);
        const doneBytes = await read(doneHeader.readUInt32LE(1));
        assert.ok(doneBytes.length <= 4096, `${label}: oversized diagnostic`);
        const done = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(doneBytes)) as Record<string, unknown>;
        assert.equal(done.requestId, null, `${label}: rejected requestId was reflected`);
        assert.equal(done.localStop, 'unverified');
        assert.equal(typeof done.errorCode, 'string');
        helper.stdin!.end();
        const terminal = await closed;
        assert.equal(terminal.code, 2, `${label}: helper should exit through the safe validation error path`);
        assert.equal(terminal.signal, null);
        assert.equal(existsSync(targetMarker), false, `${label}: malformed START launched the target`);
      } finally {
        helper.stdin?.destroy();
        if (helper.exitCode === null) helper.kill();
      }
    }

    for (const timeoutMs of [1, 86_400_000]) {
      const bounded = await runWindowsOwned({
        executable: nodePath(),
        cwd,
        argv: ['-e', 'process.exit(0)'],
        timeoutMs,
        maxBytes: 1,
      });
      assert.equal(bounded.localStop, 'verified', `timeout boundary ${timeoutMs} was rejected`);
      assert.equal(bounded.errorCode, undefined);
      if (timeoutMs === 86_400_000) assert.equal(bounded.code, 0);
    }
  },
);

test(
  'native validates control frame headers before waiting for a body',
  { skip: process.platform !== 'win32', timeout: 12_000 },
  async () => {
    const cwd = await fixtureDir();
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(repositoryRoot, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const header = (kind: number, size: number) => {
      const bytes = Buffer.alloc(5);
      bytes[0] = kind;
      bytes.writeUInt32LE(size, 1);
      return bytes;
    };
    const startOwner = () => {
      const helper = spawn(helperPath, [], {
        cwd,
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      fixtures.add(helper);
      helper.stderr?.resume();
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
        helper.once('close', (code, signal) => resolveClose({ code, signal }));
      });
      return { helper, read: frameReader(helper.stdout!), closed };
    };
    const readDone = async (read: ReturnType<typeof frameReader>) => {
      while (true) {
        const frameHeader = await read(5);
        const bytes = await read(frameHeader.readUInt32LE(1));
        if (frameHeader[0] === 7) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Record<string, unknown>;
      }
    };
    const prompt = <T>(promise: Promise<T>, label: string) =>
      Promise.race([
        promise,
        delay(1200).then(() => {
          throw new Error(`${label}: header validation waited for payload`);
        }),
      ]);

    {
      const { helper, read, closed } = startOwner();
      try {
        const readyHeader = await read(5);
        assert.deepEqual([...readyHeader], [4, 1, 0, 0, 0]);
        assert.equal((await read(1))[0], 1);
        helper.stdin!.write(header(3, 1));
        const done = await prompt(readDone(read), 'before START');
        assert.equal(done.requestId, null);
        assert.equal(done.errorCode, 'BAD_CONTROL_FRAME');
        assert.equal((await prompt(closed, 'before START')).code, 2);
      } finally {
        helper.stdin?.destroy();
        if (helper.exitCode === null) helper.kill();
      }
    }

    for (const phase of ['before INPUT', 'after INPUT'] as const) {
      const { helper, read, closed } = startOwner();
      try {
        const readyHeader = await read(5);
        assert.deepEqual([...readyHeader], [4, 1, 0, 0, 0]);
        assert.equal((await read(1))[0], 1);
        const requestId = randomUUID();
        helper.stdin!.write(
          makeFrame(
            1,
            Buffer.from(
              JSON.stringify({
                protocol: 1,
                requestId,
                executable: nodePath(),
                cwd,
                argv: ['-e', "process.stdout.write('native-barrier');setInterval(()=>{},1000);"],
                env: { SystemRoot: process.env.SystemRoot },
                timeoutMs: 30_000,
                maxBytes: 1024,
              }),
              'utf8',
            ),
          ),
        );
        const targetOutputHeader = await read(5);
        assert.equal(targetOutputHeader[0], 5);
        assert.equal((await read(targetOutputHeader.readUInt32LE(1))).toString('utf8'), 'native-barrier');
        if (phase === 'after INPUT') helper.stdin!.write(makeFrame(2, Buffer.alloc(0)));
        helper.stdin!.write(header(3, 1));
        const done = await prompt(readDone(read), phase);
        assert.equal(done.requestId, requestId);
        assert.equal(done.localStop, 'verified');
        assert.equal(done.stopReason, 'CONTROL_ERROR');
        assert.equal(done.code, null);
        assert.equal(done.exitCode, -536_870_911);
        const terminal = await prompt(closed, phase);
        assert.equal(terminal.code, 0);
        assert.equal(terminal.signal, null);
      } finally {
        helper.stdin?.destroy();
        if (helper.exitCode === null) helper.kill();
      }
    }
  },
);

test(
  'native preserves TIMEOUT when output drain exceeds its deadline',
  { skip: process.platform !== 'win32', timeout: 12_000 },
  async () => {
    const cwd = await fixtureDir();
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(repositoryRoot, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const helper = spawn(helperPath, [], {
      cwd,
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    fixtures.add(helper);
    helper.stderr?.resume();
    const read = frameReader(helper.stdout!);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
      helper.once('close', (code, signal) => resolveClose({ code, signal }));
    });
    try {
      const readyHeader = await read(5);
      assert.deepEqual([...readyHeader], [4, 1, 0, 0, 0]);
      assert.equal((await read(1))[0], 1);
      const requestId = randomUUID();
      helper.stdin!.write(
        makeFrame(
          1,
          Buffer.from(
            JSON.stringify({
              protocol: 1,
              requestId,
              executable: nodePath(),
              cwd,
              argv: ['-e', "process.stdout.write('x'.repeat(1000000));setInterval(()=>{},1000);"],
              env: { SystemRoot: process.env.SystemRoot },
              timeoutMs: 500,
              maxBytes: 1024 * 1024,
            }),
            'utf8',
          ),
        ),
      );
      helper.stdin!.write(makeFrame(2, Buffer.alloc(0)));
      await delay(6100);

      let done: Record<string, unknown> | undefined;
      while (!done) {
        const frameHeader = await read(5);
        const payload = await read(frameHeader.readUInt32LE(1));
        if (frameHeader[0] === 7) done = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as Record<string, unknown>;
      }
      assert.equal(done.requestId, requestId);
      assert.equal(done.localStop, 'unverified');
      assert.equal(done.code, null);
      assert.equal(done.stopReason, 'TIMEOUT');
      assert.equal(done.errorCode, 'OUTPUT_DRAIN_TIMEOUT');
      const terminal = await closed;
      assert.equal(terminal.code, 2);
      assert.equal(terminal.signal, null);
    } finally {
      helper.stdin?.destroy();
      if (helper.exitCode === null) helper.kill();
    }
  },
);

test(
  'native keeps the first TIMEOUT when a late STOP arrives while output is backpressured',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(repositoryRoot, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const dataDir = await fixtureDir();
    const owner = createLocalOwnerPort(dataDir, randomUUID(), {
      exe: helperPath,
      sha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex'),
    });
    for (const receiptMode of [false, true]) {
      const prepared = owner.prepare();
      const helper = spawn(
        helperPath,
        receiptMode ? ['--receipt-v1', prepared.target.root, prepared.target.ref.profileId, prepared.target.ref.ownerId] : [],
        {
          cwd,
          env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      fixtures.add(helper);
      helper.stderr?.resume();
      const read = frameReader(helper.stdout!);
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
        helper.once('close', (code, signal) => resolveClose({ code, signal }));
      });
      try {
        assert.deepEqual([...(await read(5))], [4, 1, 0, 0, 0]);
        assert.equal((await read(1))[0], 1);
        const requestId = prepared.target.ref.attemptId;
        helper.stdin!.write(
          makeFrame(
            1,
            Buffer.from(
              JSON.stringify({
                protocol: 1,
                requestId,
                executable: nodePath(),
                cwd,
                argv: ['-e', "process.stdout.write('x'.repeat(1000000));setInterval(()=>{},1000);"],
                env: { SystemRoot: process.env.SystemRoot },
                timeoutMs: 1000,
                maxBytes: 1024 * 1024,
              }),
              'utf8',
            ),
          ),
        );
        helper.stdin!.write(makeFrame(2, Buffer.alloc(0)));
        await delay(1800);
        helper.stdin!.write(makeFrame(3, Buffer.alloc(0)));
        let done: Record<string, unknown> | undefined;
        while (!done) {
          const header = await read(5);
          const payload = await read(header.readUInt32LE(1));
          if (header[0] === 7) done = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as Record<string, unknown>;
        }
        assert.equal(done.requestId, requestId);
        assert.equal(done.stopReason, 'TIMEOUT');
        assert.equal(done.code, null);
        assert.equal(done.exitCode, -536_870_911);
        assert.equal(done.localStop, 'verified');
        const terminal = await closed;
        assert.equal(terminal.code, 0);
        assert.equal(terminal.signal, null);
        if (receiptMode) assert.equal(owner.lookup(prepared.target.ref), 'verified');
      } finally {
        helper.stdin?.destroy();
        if (helper.exitCode === null) helper.kill();
      }
    }
  },
);

test(
  'native records LIMIT before output backpressure in standalone and receipt protocols',
  { skip: process.platform !== 'win32', timeout: 150_000 },
  async () => {
    const cwd = await fixtureDir();
    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const helperPath = join(repositoryRoot, 'app', 'native-bin', 'win32-x64', 'ProcessOwner.exe');
    const nodeExe = process.execPath;
    const scriptPath = join(cwd, 'native-drain-matrix.py');
    const manifestPath = process.env.PURPLEFLOW_OWNER_ARTIFACT_MANIFEST;
    const pinnedManifestSha256 = process.env.PURPLEFLOW_OWNER_ARTIFACT_MANIFEST_SHA256;
    const hashFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex').toUpperCase();
    let expectedOwnerSha256 = 'BAA176ECF7A64AC204B18C74A8D8A7879D4A31124F80D3DB058702F9D8A6D79B';
    const protectedBlobs = {
      'core/src/proc.ts': 'd54ac6ed17326885e365df905c053e756cc2328d',
      'core/src/windows-owner.ts': '1f33fa0eaba31ffbf22bb83dff6ccf6502e7449e',
      'core/src/windows-receipts.ts': 'fbdf0394edbf5b6d5cdf07b57f105737ba13d0fb',
      'core/src/adapters/transport.ts': '0db2f71d0719263956a6a5cb21f3d23e113d38fb',
      'core/native/windows/ProcessOwner.cs': 'ce035d157083003fe171c369d5d56bd44e5cfe5d',
    };
    let manifest:
      | {
          candidateGitSha: string;
          testSourceSha256: string;
          nativeSourceSha256: string;
          buildScriptSha256: string;
          helperPath: string;
          helperSha256: string;
          exitCode: number;
          protectedBlobs: Record<string, string>;
        }
      | undefined;
    assert.equal(
      Boolean(manifestPath),
      Boolean(pinnedManifestSha256),
      'artifact manifest path and pinned digest must be supplied together',
    );
    if (manifestPath && pinnedManifestSha256) {
      assert.match(pinnedManifestSha256, /^[A-F0-9]{64}$/i, 'invalid pinned artifact manifest digest');
      const manifestBytes = readFileSync(manifestPath);
      assert.equal(
        createHash('sha256').update(manifestBytes).digest('hex').toUpperCase(),
        pinnedManifestSha256.toUpperCase(),
        'artifact manifest digest mismatch',
      );
      manifest = JSON.parse(manifestBytes.toString('utf8')) as NonNullable<typeof manifest>;
      assert.ok(manifest, 'empty artifact manifest');
      const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8', windowsHide: true });
      assert.equal(gitHead.status, 0, `unable to identify qualified Git candidate: ${gitHead.stderr}`);
      assert.equal(manifest.candidateGitSha, gitHead.stdout.trim(), 'artifact manifest belongs to a different source candidate');
      assert.equal(manifest.testSourceSha256, hashFile(fileURLToPath(import.meta.url)), 'artifact manifest test source mismatch');
      assert.equal(
        manifest.nativeSourceSha256,
        hashFile(join(repositoryRoot, 'core/native/windows/ProcessOwner.cs')),
        'artifact manifest native source mismatch',
      );
      assert.equal(
        manifest.buildScriptSha256,
        hashFile(join(repositoryRoot, 'scripts/build-windows-owner.mjs')),
        'artifact manifest build script mismatch',
      );
      assert.equal(manifest.helperPath, resolve(helperPath), 'artifact manifest helper path mismatch');
      assert.equal(manifest.exitCode, 0, 'artifact manifest does not describe a successful build');
      assert.match(manifest.helperSha256, /^[A-F0-9]{64}$/i, 'artifact manifest has an invalid helper digest');
      assert.deepEqual(manifest.protectedBlobs, protectedBlobs, 'artifact manifest protected production blobs mismatch');
      const tree = spawnSync('git', ['ls-tree', 'HEAD', ...Object.keys(protectedBlobs)], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(tree.status, 0, `unable to verify protected Git blobs: ${tree.stderr}`);
      const actualBlobs = Object.fromEntries(
        tree.stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [metadata, path] = line.split('\t');
            return [path, metadata?.split(' ')[2]];
          }),
      );
      assert.deepEqual(actualBlobs, protectedBlobs, 'qualified source candidate changed a protected production blob');
      expectedOwnerSha256 = manifest.helperSha256.toUpperCase();
    }
    assert.equal(hashFile(helperPath), expectedOwnerSha256, 'built helper does not match the qualified artifact digest');
    const script = String.raw`import ctypes, hashlib, json, os, struct, subprocess, sys, tempfile, time, uuid
from pathlib import Path

OWNER = Path(sys.argv[1]).resolve()
NODE = Path(sys.argv[2]).resolve()
SYNCHRONIZE = 0x00100000
QUERY_LIMITED_INFORMATION = 0x00001000
WAIT_OBJECT_0 = 0
EXPECTED_OWNER_SHA256 = sys.argv[3].upper()
k32 = ctypes.WinDLL('kernel32', use_last_error=True)
k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
k32.OpenProcess.restype = ctypes.c_void_p
k32.QueryFullProcessImageNameW.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_ulong)]
k32.QueryFullProcessImageNameW.restype = ctypes.c_int
k32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
k32.WaitForSingleObject.restype = ctypes.c_uint32
k32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
k32.GetExitCodeProcess.restype = ctypes.c_int
k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
k32.CreateJobObjectW.restype = ctypes.c_void_p
k32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
k32.AssignProcessToJobObject.restype = ctypes.c_int
k32.QueryInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p]
k32.QueryInformationJobObject.restype = ctypes.c_int
k32.CloseHandle.argtypes = [ctypes.c_void_p]
k32.CloseHandle.restype = ctypes.c_int

TH32CS_SNAPPROCESS = 0x2
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', ctypes.c_ulong), ('cntUsage', ctypes.c_ulong), ('th32ProcessID', ctypes.c_ulong),
        ('th32DefaultHeapID', ctypes.c_size_t), ('th32ModuleID', ctypes.c_ulong),
        ('cntThreads', ctypes.c_ulong), ('th32ParentProcessID', ctypes.c_ulong),
        ('pcPriClassBase', ctypes.c_long), ('dwFlags', ctypes.c_ulong), ('szExeFile', ctypes.c_wchar * 260),
    ]

k32.CreateToolhelp32Snapshot.argtypes = [ctypes.c_ulong, ctypes.c_ulong]
k32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
k32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
k32.Process32FirstW.restype = ctypes.c_int
k32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
k32.Process32NextW.restype = ctypes.c_int

def outer_active(job):
    raw = ctypes.create_string_buffer(48)
    assert k32.QueryInformationJobObject(job, 1, raw, len(raw), None), ctypes.get_last_error()
    return struct.unpack_from('<I', raw, 40)[0]

def outer_members(job):
    raw = ctypes.create_string_buffer(8 + 8 * 256)
    assert k32.QueryInformationJobObject(job, 3, raw, len(raw), None), ctypes.get_last_error()
    assigned, listed = struct.unpack_from('<II', raw)
    assert assigned == listed and listed <= 256, ('incomplete outer-job PID list', assigned, listed)
    pids = struct.unpack_from('<' + 'Q' * listed, raw, 8) if listed else ()
    assert len(pids) == listed
    return assigned, listed, pids

def outer_snapshot(job):
    assigned, listed, pids = outer_members(job)
    return {'active': outer_active(job), 'assigned': assigned, 'listed': listed, 'pids': pids}

CONHOST = Path(os.environ['SystemRoot']) / 'System32' / 'conhost.exe'

def parent_pids():
    snapshot = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    assert snapshot and snapshot != INVALID_HANDLE_VALUE, ctypes.get_last_error()
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        assert k32.Process32FirstW(snapshot, ctypes.byref(entry)), ctypes.get_last_error()
        parents = {}
        while True:
            parents[entry.th32ProcessID] = entry.th32ParentProcessID
            if not k32.Process32NextW(snapshot, ctypes.byref(entry)):
                assert ctypes.get_last_error() == 18, ctypes.get_last_error()
                return parents
    finally:
        k32.CloseHandle(snapshot)

def process_image(handle):
    image = ctypes.create_unicode_buffer(32768)
    size = ctypes.c_ulong(len(image))
    assert k32.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(size)), ctypes.get_last_error()
    return Path(image.value)

def validate_members(state, helper_pid, root_pid, evidence):
    pids = set(state['pids'])
    assert helper_pid != root_pid and {helper_pid, root_pid} <= pids, state
    assert state['active'] == state['assigned'] == state['listed'] == len(state['pids']) == len(pids), state
    assert set(evidence) == pids, (state, evidence)
    assert evidence[helper_pid][0] == OWNER and evidence[root_pid] == (NODE, helper_pid), evidence
    extras = pids - {helper_pid, root_pid}
    assert len(extras) <= 1, (state, evidence)
    for pid in extras:
        assert evidence[pid] == (CONHOST, root_pid), (pid, evidence)

def frame(kind, body=b''):
    return struct.pack('<BI', kind, len(body)) + body

def exact(stream, size):
    result = bytearray()
    while len(result) < size:
        chunk = stream.read(size - len(result))
        if not chunk:
            if not result:
                return None
            raise AssertionError('truncated helper frame')
        result.extend(chunk)
    return bytes(result)

def assert_stdout_eof(stream):
    byte = stream.read(1)
    assert byte == b'', ('trailing stdout after DONE', byte)

for mode in ('clean', 'same', 'split'):
    r, w = os.pipe()
    with os.fdopen(r, 'rb') as reader, os.fdopen(w, 'wb', buffering=0) as writer:
        wire = frame(7, b'{}')
        writer.write(wire + (b'x' if mode == 'same' else b''))
        assert exact(reader, 5) == wire[:5]
        assert exact(reader, 2) == b'{}'
        if mode == 'split':
            writer.write(b'x')
        writer.close()
        if mode == 'clean':
            assert_stdout_eof(reader)
        else:
            try:
                assert_stdout_eof(reader)
            except AssertionError as error:
                assert error.args == (('trailing stdout after DONE', b'x'),)
            else:
                raise AssertionError(mode + ' accepted trailing byte')

def open_target(pid_file):
    deadline = time.monotonic() + 15
    while not pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.005)
    assert pid_file.exists(), 'target did not publish its synthetic pid'
    pid = int(pid_file.read_text())
    handle = k32.OpenProcess(SYNCHRONIZE | QUERY_LIMITED_INFORMATION, 0, pid)
    assert handle, 'could not retain target process handle'
    return pid, handle

def wait_target_exit(handle):
    assert k32.WaitForSingleObject(handle, 30000) == WAIT_OBJECT_0, 'target handle did not signal'
    exit_code = ctypes.c_uint32()
    assert k32.GetExitCodeProcess(handle, ctypes.byref(exit_code)), ctypes.get_last_error()
    return exit_code.value

def handle_wait(handle, timeout_ms, phase):
    before = time.monotonic()
    result = int(k32.WaitForSingleObject(handle, timeout_ms))
    error = ctypes.get_last_error() if result == 0xFFFFFFFF else None
    print('HANDLE_WAIT', json.dumps(dict(phase=phase, before=before, after=time.monotonic(), timeoutMs=timeout_ms,
                                        result=result, lastError=error)), flush=True)
    if result == 0xFFFFFFFF:
        raise AssertionError(('WAIT_FAILED', phase, error))
    assert result in (WAIT_OBJECT_0, 0x102), ('unexpected wait result', phase, result)
    return result

def require_known_signals(root, aux, phase):
    assert handle_wait(root, 0, phase + ' root') == WAIT_OBJECT_0, ('WAIT_TIMEOUT', phase, 'root')
    if aux:
        assert handle_wait(aux, 0, phase + ' aux') == WAIT_OBJECT_0, ('WAIT_TIMEOUT', phase, 'aux')
    else:
        print('NO_AUX_HANDLE', phase, flush=True)

def wait_aux_signal(aux, deadline, phase):
    initial = handle_wait(aux, 0, phase + ' initial diagnostic')
    if initial == WAIT_OBJECT_0:
        return
    remaining_ms = max(0, int((deadline - time.monotonic()) * 1000))
    assert handle_wait(aux, remaining_ms, phase + ' remaining barrier budget') == WAIT_OBJECT_0, ('WAIT_TIMEOUT', phase, remaining_ms)

def require_helper_only(job, helper, phase):
    assert helper.poll() is None, ('helper exited before barrier', phase, helper.returncode)
    state = outer_snapshot(job)
    assert state == {'active': 1, 'assigned': 1, 'listed': 1, 'pids': (helper.pid,)}, ('outer membership changed', phase, state)
    return state

def wait_only_helper(job, helper, phase, deadline):
    last = None
    while time.monotonic() < deadline:
        assert helper.poll() is None, ('helper exited before barrier', phase, helper.returncode)
        state = outer_snapshot(job)
        if state != last:
            print('OUTER_PHASE', phase, json.dumps(state), flush=True)
            last = state
        if state == {'active': 1, 'assigned': 1, 'listed': 1, 'pids': (helper.pid,)}:
            return state
        time.sleep(0.005)
    raise AssertionError(('outer-job-empty barrier not proven', phase, state))

def run_trial(channel, count, late_stop, receipt, split=False):
    with tempfile.TemporaryDirectory(prefix='owner-drain-') as base:
        cwd = Path(base)
        receipt_root = cwd / 'proof'
        if receipt:
            receipt_root.mkdir()
        attempt, profile, owner = [str(uuid.uuid4()) for _ in range(3)]
        receipt_path = receipt_root / (attempt + '.json')
        pid_file = cwd / 'target.pid'
        helper_args = [str(OWNER)]
        if receipt:
            helper_args += ['--receipt-v1', str(receipt_root), profile, owner]
        helper_env = {key: os.environ[key] for key in ('SystemRoot', 'TEMP', 'TMP') if key in os.environ}
        helper = subprocess.Popen(helper_args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=helper_env, creationflags=subprocess.CREATE_NO_WINDOW)
        outer = None
        target_handle = None
        aux_handle = None
        started = time.monotonic()
        def phase(name, **detail):
            print('PHASE', channel, receipt, count, late_stop, split, round((time.monotonic()-started)*1000,1), name,
                  json.dumps(detail, sort_keys=True), flush=True)
        try:
            assert exact(helper.stdout, 6) == frame(4, b'\x01'), 'READY mismatch'
            phase('READY')
            outer = k32.CreateJobObjectW(None, None)
            assert outer, ('CreateJobObjectW failed', ctypes.get_last_error())
            assert k32.AssignProcessToJobObject(outer, ctypes.c_void_p(int(helper._handle))), ('AssignProcessToJobObject failed', ctypes.get_last_error())
            initial = outer_snapshot(outer)
            assert initial == {'active': 1, 'assigned': 1, 'listed': 1, 'pids': (helper.pid,)}, ('outer job not exactly helper before START', initial, helper.pid)
            phase('outer helper only before START', state=initial, helperPid=helper.pid)
            release_path = cwd / 'target-release'
            if split:
                target_code = "const fs=require('node:fs');const [p,ch,count,release]=process.argv.slice(1);fs.writeFileSync(p,String(process.pid));const start=()=>{if(!fs.existsSync(release)){setTimeout(start,5);return;}const fd=ch==='stdout'?1:2;fs.writeSync(fd,Buffer.alloc(5000,120));setTimeout(()=>{fs.writeSync(fd,Buffer.from('y'));process.exit(0);},100);};start();"
            else:
                target_code = "const fs=require('node:fs');const [p,ch,count,release]=process.argv.slice(1);fs.writeFileSync(p,String(process.pid));const start=()=>{if(!fs.existsSync(release)){setTimeout(start,5);return;}const fd=ch==='stdout'?1:2;fs.writeSync(fd,Buffer.alloc(Number(count),120));process.exit(0);};start();"
            request = {'protocol': 1, 'requestId': attempt, 'executable': str(NODE),
                       'cwd': str(cwd), 'argv': ['-e', target_code, str(pid_file), channel, str(count), str(release_path)],
                       'env': {'SystemRoot': os.environ['SystemRoot']}, 'timeoutMs': 9000, 'maxBytes': 5000}
            helper.stdin.write(frame(1, json.dumps(request).encode('utf-8')) + frame(2))
            helper.stdin.flush()
            phase('START and empty INPUT sent')
            target_pid, target_handle = open_target(pid_file)
            phase('target PID and HANDLE retained', targetPid=target_pid)
            assert k32.WaitForSingleObject(target_handle, 0) == 0x102
            live = outer_snapshot(outer)
            handles = {helper.pid: int(helper._handle), target_pid: target_handle}
            extra = set(live['pids']) - set(handles)
            assert len(extra) <= 1, live
            if extra:
                pid = next(iter(extra))
                aux_handle = k32.OpenProcess(SYNCHRONIZE | QUERY_LIMITED_INFORMATION, 0, pid)
                assert aux_handle, (pid, ctypes.get_last_error())
                handles[pid] = aux_handle
            parents = parent_pids()
            evidence = {pid: (process_image(handle), parents[pid]) for pid, handle in handles.items()}
            validate_members(live, helper.pid, target_pid, evidence)
            confirmed = outer_snapshot(outer)
            validate_members(confirmed, helper.pid, target_pid, evidence)
            for pid, handle in handles.items():
                assert k32.WaitForSingleObject(handle, 0) == 0x102, ('expected live process', pid)
            phase('owned live processes', state=confirmed, identities={
                pid: [str(path), parent] for pid, (path, parent) in evidence.items()})
            def reject(state, identities):
                try:
                    validate_members(state, helper.pid, target_pid, identities)
                except AssertionError:
                    return
                raise AssertionError(('invalid live membership accepted', state, identities))
            reject(initial, {helper.pid: evidence[helper.pid]})
            bogus = max(handles) + 1
            base = {pid: evidence[pid] for pid in (helper.pid, target_pid)}
            def synthetic(ids):
                return dict(active=len(ids), assigned=len(ids), listed=len(ids), pids=tuple(ids))
            for bad in ((cwd / 'conhost.exe', target_pid), (CONHOST, helper.pid)):
                ids = {**base, bogus: bad}
                reject(synthetic(ids), ids)
            two_aux = {**base, bogus: (CONHOST, target_pid), bogus + 1: (CONHOST, target_pid)}
            reject(synthetic(two_aux), two_aux)
            reject({**live, 'assigned': live['assigned'] + 1}, evidence)
            release_path.write_text('release')
            phase('target output released')
            root_exit = wait_target_exit(target_handle)
            phase('root HANDLE signaled', rootExitCode='0x%08X' % root_exit)
            assert root_exit in (0, 0xE0000001), ('unexpected synthetic target exit', root_exit)
            if receipt:
                deadline = time.monotonic() + 15
                while not receipt_path.exists() and time.monotonic() < deadline:
                    time.sleep(.005)
                assert receipt_path.exists(), 'receipt did not prove the owned job empty'
                assert json.loads(receipt_path.read_text()) == {'version': 1, 'profileId': profile,
                       'ownerId': owner, 'attemptId': attempt, 'localStop': 'verified'}
                require_known_signals(target_handle, aux_handle, 'exact bound receipt before outer poll')
                phase('exact receipt verified', receipt=json.loads(receipt_path.read_text()))
            else:
                phase('standalone uses outer-job empty observation')
            barrier_deadline = time.monotonic() + 15000 / 1000
            barrier = wait_only_helper(outer, helper, 'after root HANDLE signal', barrier_deadline)
            if aux_handle and not receipt:
                wait_aux_signal(aux_handle, barrier_deadline, 'standalone retained conhost')
            barrier = require_helper_only(outer, helper, 'after known HANDLE signal, before late STOP')
            phase('complete target job empty; only helper active', state=barrier)
            assert helper.poll() is None, 'helper exited before drain barrier and late control'
            if late_stop:
                helper.stdin.write(frame(3))
                helper.stdin.flush()
                phase('late STOP sent after verified empty-job barrier')
            delivered = 0
            done = None
            while True:
                header = exact(helper.stdout, 5)
                assert header is not None, 'helper closed without DONE'
                kind, length = struct.unpack('<BI', header)
                payload = exact(helper.stdout, length)
                if kind in (5, 6):
                    assert kind == (5 if channel == 'stdout' else 6), 'output crossed channels'
                    delivered += len(payload)
                elif kind == 7:
                    done = json.loads(payload.decode('utf-8'))
                    break
                else:
                    raise AssertionError(f'unexpected frame kind {kind}')
            assert delivered == 5000, f'delivered {delivered}, expected 5000'
            over = count > 5000
            assert done['requestId'] == attempt
            assert done['localStop'] == 'verified', done
            if not over:
                assert done['exitCode'] == 0
            assert done.get('errorCode') is None
            assert done.get('stopReason') == ('LIMIT' if over else None), done
            assert done.get('code') == (None if over else 0), done
            if receipt and over:
                assert done.get('limitStream') == channel, done
            else:
                assert 'limitStream' not in done, done
            require_known_signals(target_handle, aux_handle, 'complete validated DONE before EOF/helper wait')
            assert helper.wait(timeout=5) == 0
            assert_stdout_eof(helper.stdout)
            assert helper.stderr.read() == b''
            phase('DONE parsed and helper exited', delivered=delivered, stopReason=done.get('stopReason'),
                  limitStream=done.get('limitStream'), code=done.get('code'), exitCode=done.get('exitCode'))
            print('PASS', channel, 'receipt', receipt, 'written', count, 'lateStop', late_stop,
                  'split', split, 'reason', done.get('stopReason'), flush=True)
        finally:
            if helper.poll() is None:
                helper.kill()
            helper.wait(timeout=5)
            if target_handle:
                k32.CloseHandle(target_handle)
            if aux_handle:
                k32.CloseHandle(aux_handle)
            if outer:
                k32.CloseHandle(outer)
            helper.stdin.close()
            helper.stdout.close()
            helper.stderr.close()

owner_digest = hashlib.sha256(OWNER.read_bytes()).hexdigest().upper()
assert owner_digest == EXPECTED_OWNER_SHA256, ('stale or unexpected ProcessOwner.exe', owner_digest)
print('NATIVE_SOURCE', owner_digest, flush=True)
for receipt in (False, True):
    for channel in ('stdout', 'stderr'):
        run_trial(channel, 5001, False, receipt)
        run_trial(channel, 5000, True, receipt)
        run_trial(channel, 5001, True, receipt)
        run_trial(channel, 5001, True, receipt, split=True)
`;
    const scriptBytes = Buffer.from(script, 'utf8');
    writeFileSync(scriptPath, scriptBytes);
    assert.deepEqual(readFileSync(scriptPath), scriptBytes, 'written Python matrix differs from the verified source template');
    const embeddedScriptSha256 = createHash('sha256').update(scriptBytes).digest('hex').toUpperCase();
    assert.equal(hashFile(scriptPath), embeddedScriptSha256, 'written Python matrix hash differs from its source template');
    console.log('WINDOWS_OWNER_MATRIX_SCRIPT_SHA256', embeddedScriptSha256);
    const result = spawnSync('C:\\Python312\\python.exe', [scriptPath, helperPath, nodeExe, expectedOwnerSha256], {
      cwd,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
      timeout: 140_000,
    });
    assert.equal(result.status, 0, `python stdout:\n${result.stdout}\npython stderr:\n${result.stderr}`);
    console.log('TASK_A6_DRAIN_MATRIX', result.stdout.trim());
    assert.equal(result.stdout.split(/\r?\n/).filter((line) => line.startsWith('PASS ')).length, 16, result.stdout);
  },
);

test('pure embedded LIMIT observer preserves shared deadlines and rejects premature verified publication', () => {
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const nativeStart = source.indexOf("'native records LIMIT before output backpressure in standalone and receipt protocols'");
  const marker = 'const script = String.raw' + String.fromCharCode(96);
  const start = source.indexOf(marker, nativeStart) + marker.length;
  const end = source.indexOf(String.fromCharCode(96) + ';', start);
  assert.ok(start >= marker.length && end > start, 'extract the actual embedded observer');
  const controls = String.raw`import ast, json, sys, types
source = sys.stdin.read()
tree = ast.parse(source)
names = {'handle_wait', 'require_known_signals', 'wait_aux_signal', 'require_helper_only', 'wait_only_helper'}
definitions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
assert {node.name for node in definitions} == names
clock = [0.0]
calls = []
waits = []
errors = []
class FakeKernel:
    def WaitForSingleObject(self, handle, milliseconds):
        calls.append((handle, milliseconds))
        assert waits, 'unexpected extra wait'
        return waits.pop(0)
def last_error():
    errors.append('immediate GetLastError')
    return 6
namespace = dict(k32=FakeKernel(), ctypes=types.SimpleNamespace(get_last_error=last_error),
                 time=types.SimpleNamespace(monotonic=lambda: clock[0]), WAIT_OBJECT_0=0, json=json,
                 print=lambda *args, **kwargs: None)
exec(compile(ast.Module(body=definitions, type_ignores=[]), '<actual embedded observer definitions>', 'exec'), namespace)
def reset(values, now=0.0):
    waits[:] = values
    calls.clear()
    errors.clear()
    clock[0] = now
def rejects(action, text):
    try:
        action()
    except AssertionError as error:
        assert text in str(error), (text, error)
    else:
        raise AssertionError('observer accepted ' + text)
# Transient zero-time timeout then a positive wait using only the original deadline remainder.
reset([258, 0], 14.5)
namespace['wait_aux_signal'](11, 15.0, 'transient')
assert calls == [(11, 0), (11, 500)]
# Exhaustion permits a zero-time check, never a new 15-second budget.
reset([258, 258], 16.0)
rejects(lambda: namespace['wait_aux_signal'](11, 15.0, 'exhausted'), 'WAIT_TIMEOUT')
assert calls == [(11, 0), (11, 0)]
# WAIT_FAILED is distinct and captures GetLastError immediately; no retry converts it to success.
reset([0xFFFFFFFF, 0])
rejects(lambda: namespace['wait_aux_signal'](11, 15.0, 'failed'), 'WAIT_FAILED')
assert calls == [(11, 0)] and errors == ['immediate GetLastError'] and waits == [0]
reset([258, 0xFFFFFFFF])
rejects(lambda: namespace['wait_aux_signal'](11, 15.0, 'failed bounded'), 'WAIT_FAILED')
assert errors == ['immediate GetLastError']
# The actual outer polling loop and auxiliary wait share ONE deadline, including scheduling delay.
helper = types.SimpleNamespace(pid=9, returncode=None, poll=lambda: None)
reset([258, 0])
outer_states = iter([dict(active=2, assigned=2, listed=2, pids=(9, 12)), dict(active=1, assigned=1, listed=1, pids=(9,))])
namespace['outer_snapshot'] = lambda job: next(outer_states)
namespace['time'].sleep = lambda seconds: clock.__setitem__(0, clock[0] + 14.5)
namespace['wait_only_helper']('owned', helper, 'shared original deadline', 15.0)
namespace['wait_aux_signal'](11, 15.0, 'after outer polling')
assert calls == [(11, 0), (11, 500)]
# Recheck exact complete helper membership after the retained auxiliary handle signals.
namespace['outer_snapshot'] = lambda job: dict(active=1, assigned=1, listed=1, pids=(9,))
assert namespace['require_helper_only']('owned', helper, 'valid')['pids'] == (9,)
namespace['outer_snapshot'] = lambda job: dict(active=2, assigned=2, listed=2, pids=(9, 12))
rejects(lambda: namespace['require_helper_only']('owned', helper, 'changed'), 'outer membership changed')
helper.poll = lambda: 0
rejects(lambda: namespace['require_helper_only']('owned', helper, 'dead helper'), 'helper exited')
# Receipt oracle has no bounded wait or outer poll: timeout fails NOW despite later signal.
namespace['outer_snapshot'] = lambda job: (_ for _ in ()).throw(AssertionError('receipt must not poll outer job'))
reset([0, 258, 0])
rejects(lambda: namespace['require_known_signals'](10, 11, 'verified receipt'), 'WAIT_TIMEOUT')
assert calls == [(10, 0), (11, 0)] and waits == [0]
reset([258, 0])
rejects(lambda: namespace['require_known_signals'](10, 11, 'verified receipt root'), 'WAIT_TIMEOUT')
assert calls == [(10, 0)] and waits == [0]
reset([0, 0])
namespace['require_known_signals'](10, 11, 'validated DONE')
assert calls == [(10, 0), (11, 0)]
reset([0])
namespace['require_known_signals'](10, None, 'no eligible aux')
assert calls == [(10, 0)]
print('PURE_OBSERVER_PASS transient/deadline/WAIT_FAILED/membership/premature-receipt/DONE/no-aux; no WinDLL/helper imported')
`;
  const result = spawnSync(process.platform === 'win32' ? 'C:\\Python312\\python.exe' : 'python3', ['-I', '-B', '-c', controls], {
    input: source.slice(start, end),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  assert.equal(result.status, 0, `pure Python observer controls failed: ${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /PURE_OBSERVER_PASS/);
});
