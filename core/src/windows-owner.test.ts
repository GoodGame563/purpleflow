import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWindowsOwned } from './windows-owner.js';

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
    (error: Error) => error.message === 'OWNER_SPAWN_FAILED',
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
});

test(
  'host death closes control and the helper kills its owned process',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const cwd = await fixtureDir();
    const marker = join(cwd, 'owned-process.pid');
    const hostScript = join(cwd, 'host.mjs');
    const ownerUrl = new URL('./windows-owner.ts', import.meta.url).href;
    const childCode = `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));setInterval(()=>{},1000)`;
    writeFileSync(
      hostScript,
      `import { runWindowsOwned } from ${JSON.stringify(ownerUrl)};\nawait runWindowsOwned({ executable: ${JSON.stringify(nodePath())}, cwd: ${JSON.stringify(cwd)}, argv: ['-e', ${JSON.stringify(childCode)}], timeoutMs: 20000 });\n`,
      'utf8',
    );

    const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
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
  },
);

test('READY, outer deadline, and abort bound a silent helper', { skip: process.platform !== 'win32', timeout: 15_000 }, async () => {
  const cwd = await fixtureDir();
  const beforeReady = compileCSharp(
    cwd,
    'SilentBeforeReady',
    'using System.Threading; class SilentBeforeReady { static int Main() { Thread.Sleep(6500); return 0; } }',
  );
  const afterReadySource =
    'using System; using System.IO; using System.Threading; class SilentAfterReady { static int Main() { byte[] b = new byte[] { 4, 1, 0, 0, 0, 1 }; Stream s = Console.OpenStandardOutput(); s.Write(b, 0, b.Length); s.Flush(); Thread.Sleep(20000); return 0; } }';
  const afterReady = compileCSharp(cwd, 'SilentAfterReady', afterReadySource);

  const abort = new AbortController();
  const earlyTarget = join(cwd, 'early-target-started');
  const abortTimer = setTimeout(() => abort.abort(), 50);
  const abortStarted = Date.now();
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
    assert.ok(Date.now() - abortStarted < 1000);
    assert.equal(existsSync(earlyTarget), false, 'target started before START was accepted');
  } finally {
    clearTimeout(abortTimer);
  }

  const readyStarted = Date.now();
  await assert.rejects(
    runWindowsOwned({ executable: nodePath(), cwd, argv: [], timeoutMs: 100, helperPath: beforeReady }),
    (error: Error) => error.message === 'OWNER_READY_TIMEOUT',
  );
  assert.ok(Date.now() - readyStarted < 3500);

  const outerStarted = Date.now();
  await assert.rejects(
    runWindowsOwned({ executable: nodePath(), cwd, argv: [], timeoutMs: 100, helperPath: afterReady }),
    (error: Error) => error.message === 'OWNER_OUTER_DEADLINE',
  );
  assert.ok(Date.now() - outerStarted < 8500);
});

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
        }),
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
