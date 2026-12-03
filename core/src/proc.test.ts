import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createLocalOwnerPort } from './windows-receipts.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { killGroup, killPid, liveCount, parseEtime, run, setPidTracker } from './proc.js';

test('killGroup убивает всё дерево процессов', { skip: process.platform === 'win32' }, async () => {
  // Шелл с вложенным долгоживущим процессом.
  const p = run('sh -c "sleep 30 & sleep 30; wait"', [], { cwd: process.cwd(), env: process.env, shell: true, group: 'g1' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(liveCount('g1'), 1);
  await killGroup('g1');
  const r = await p;
  assert.equal(r.killed, true);
  assert.equal(liveCount('g1'), 0);
});

test('idleTimeoutMs: молчащий процесс останавливается, говорящий — нет', async () => {
  const quiet = await run('sh', ['-c', 'echo start; sleep 5'], { cwd: process.cwd(), env: process.env, idleTimeoutMs: 400 });
  assert.equal(quiet.idle, true);
  assert.equal(quiet.timedOut, true);
  assert.ok(quiet.durationMs < 3000);
  const chatty = await run('sh', ['-c', 'for i in 1 2 3 4 5; do echo $i; sleep 0.2; done'], {
    cwd: process.cwd(),
    env: process.env,
    idleTimeoutMs: 600,
  });
  assert.equal(chatty.idle, undefined);
  assert.equal(chatty.code, 0);
});

test('процесс вышел, фоновый потомок держит вывод: run не висит, пока жив потомок', { skip: process.platform === 'win32' }, async () => {
  const r = await run('sh', ['-c', 'echo hi; sleep 30 & exit 3'], { cwd: process.cwd(), env: process.env });
  assert.equal(r.code, 3);
  assert.match(r.stdout, /hi/);
  assert.ok(r.durationMs < 10_000, `ждали ${r.durationMs} мс`);
});

async function running(pid: number): Promise<boolean> {
  const result = await run('ps', ['-o', 'stat=', '-p', String(pid)], { cwd: process.cwd(), env: process.env, timeoutMs: 2000 });
  assert.ok(!result.spawnError && !result.timedOut, 'ps вернул состояние процесса');
  const state = result.stdout.trim();
  // Процесс уже завершился, даже если системный родитель ещё не забрал его код выхода.
  return state !== '' && !state.startsWith('Z');
}

async function waitForExit(pid: number, message: string) {
  const deadline = performance.now() + 3000;
  while (await running(pid)) {
    assert.ok(performance.now() < deadline, message);
    await delay(25);
  }
}

for (const output of ['inherited', 'redirected'] as const) {
  test(`сервер в фоне завершается после выхода шелла (${output})`, { skip: process.platform === 'win32' }, async (t) => {
    const group = `g-server-${output}`;
    let recordPids!: (pids: number[]) => void;
    const started = new Promise<number[]>((resolve) => {
      recordPids = resolve;
    });
    let serverPid: number | undefined;
    t.after(async () => {
      await killGroup(group);
      if (serverPid && (await running(serverPid))) process.kill(serverPid, 'SIGKILL');
    });
    const redirect = output === 'redirected' ? ' >/dev/null 2>&1' : '';
    const p = run(`sleep 30${redirect} & echo "$$ $!"`, [], {
      cwd: process.cwd(),
      env: process.env,
      group,
      shell: true,
      waitForOutput: true,
      onStdoutLine: (line) => {
        const pids = line.split(' ').map(Number);
        serverPid = pids[1];
        recordPids(pids);
      },
    });

    const pids = await Promise.race([started, delay(2000, undefined, { ref: false })]);
    assert.ok(pids?.length === 2 && pids.every((pid) => Number.isSafeInteger(pid) && pid > 1), 'шелл записал PID обоих процессов');
    const [shell, server] = pids;
    if (output === 'inherited') {
      await waitForExit(shell, 'шелл уже завершился');
      assert.equal(await running(server), true, 'сервер всё ещё работает');
      assert.equal(liveCount(group), 1);
      await killGroup(group);
      assert.equal((await p).killed, true);
    } else {
      assert.equal((await p).code, 0);
    }
    await waitForExit(server, 'сервер завершился');
    assert.equal(liveCount(group), 0);
  });
}

test('таймаут срабатывает и когда вывод держит фоновый потомок', { skip: process.platform === 'win32' }, async () => {
  const r = await run('sleep 30 & exit 0', [], { cwd: process.cwd(), env: process.env, shell: true, timeoutMs: 300, waitForOutput: true });
  assert.equal(r.timedOut, true);
  assert.ok(r.durationMs < 5000, `ждали ${r.durationMs} мс`);
});

test('сбой учёта PID не оставляет процесс без присмотра', async (t) => {
  t.after(() => setPidTracker(null));
  setPidTracker({
    add: () => {
      throw new Error('диск полон');
    },
    remove: () => {},
  });
  const r = await run('sh', ['-c', 'exit 0'], { cwd: process.cwd(), env: process.env });
  assert.equal(r.code, 0);
});

test('parseEtime: все формы вывода ps', () => {
  assert.equal(parseEtime(' 00:05\n'), 5);
  assert.equal(parseEtime('02:03'), 123);
  assert.equal(parseEtime('01:00:01'), 3601);
  assert.equal(parseEtime('2-00:00:10'), 172810);
  assert.equal(parseEtime(''), null);
  assert.equal(parseEtime('ELAPSED'), null);
});

test('bounded run limits each byte stream and rejects invalid UTF-8', async () => {
  const cwd = process.cwd();
  const env = process.env;
  const valid = await run(process.execPath, ['-e', 'process.stdout.write("😀")'], { cwd, env, maxBytes: 4, timeoutMs: 5000 });
  assert.equal(valid.stdout, '😀');
  assert.equal(valid.encodingError, undefined);
  const tooMuch = await run(process.execPath, ['-e', 'process.stdout.write("12345")'], { cwd, env, maxBytes: 4, timeoutMs: 5000 });
  assert.equal(tooMuch.limitExceeded, 'stdout');
  const stderr = await run(process.execPath, ['-e', 'process.stderr.write("12345")'], { cwd, env, maxBytes: 4, timeoutMs: 5000 });
  assert.equal(stderr.limitExceeded, 'stderr');
  const invalid = await run(process.execPath, ['-e', 'process.stdout.write(Buffer.from([255]))'], {
    cwd,
    env,
    maxBytes: 4,
    timeoutMs: 5000,
  });
  assert.equal(invalid.encodingError, true);
  const input = await run(process.execPath, ['-e', 'process.stdin.resume()'], { cwd, env, input: '12345', maxBytes: 4, timeoutMs: 5000 });
  assert.equal(input.limitExceeded, 'stdin');
});

test(
  'Windows owned runs require explicit mode and killGroup aborts the registered helper',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-owner-profile-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const helper = fileURLToPath(new URL('../../app/native-bin/win32-x64/ProcessOwner.exe', import.meta.url));
    assert.ok(fs.existsSync(helper), 'build:windows-owner must run first');
    const owner = createLocalOwnerPort(dataDir, 'c61c81c2-a731-48a3-890a-6f22ed3501cc', {
      exe: helper,
      sha256: createHash('sha256').update(fs.readFileSync(helper)).digest('hex'),
    });
    const cwd = process.cwd();
    const env = { SystemRoot: process.env.SystemRoot };
    const legacy = await run(process.execPath, ['-e', 'process.stdout.write("legacy")'], { cwd, env, maxBytes: 32, timeoutMs: 5000 });
    assert.equal(legacy.stdout, 'legacy', 'maxBytes alone keeps the existing launch path');
    for (const channel of ['stdout', 'stderr'] as const) {
      const observed: string[] = [];
      const split = await run(
        process.execPath,
        ['-e', `process.${channel}.write(Buffer.from([0xe2]));setTimeout(()=>process.${channel}.write(Buffer.from([0x82,0xac])),60)`],
        {
          cwd,
          env,
          maxBytes: 32,
          mode: 'adapter',
          timeoutMs: 5000,
          owned: { ...owner.prepare(), beforeSpawn() {} },
          ...(channel === 'stdout' ? { onStdout: (text) => observed.push(text) } : { onStderr: (text) => observed.push(text) }),
        },
      );
      assert.equal(split[channel], '€');
      assert.equal(observed.join(''), '€');
    }
    for (const channel of ['stdout', 'stderr'] as const) {
      const callbackFailed = await run(process.execPath, ['-e', `process.${channel}.write('synthetic-output');setInterval(()=>{},1000)`], {
        cwd,
        env,
        maxBytes: 64,
        mode: 'adapter',
        timeoutMs: 5000,
        owned: { ...owner.prepare(), beforeSpawn() {} },
        ...(channel === 'stdout'
          ? {
              onStdout: async () => {
                throw new Error('SYNTHETIC_CALLBACK_SECRET');
              },
            }
          : {
              onStderr: async () => {
                throw new Error('SYNTHETIC_CALLBACK_SECRET');
              },
            }),
      });
      assert.equal(callbackFailed.spawnError, 'OWNER_CALLBACK_FAILED');
      assert.equal(callbackFailed.callbackError, true);
      assert.equal(callbackFailed.localStop, 'verified');
      assert.equal(JSON.stringify(callbackFailed).includes('SYNTHETIC_CALLBACK_SECRET'), false);
    }
    const neverSettlingCallback = await run(process.execPath, ['-e', "process.stdout.write('never');setInterval(()=>{},1000)"], {
      cwd,
      env,
      maxBytes: 64,
      mode: 'adapter',
      timeoutMs: 5000,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      onStdout: () => new Promise<void>(() => {}),
    });
    assert.equal(neverSettlingCallback.spawnError, 'OWNER_CALLBACK_FAILED');
    assert.equal(neverSettlingCallback.callbackError, true);
    const fulfilledThenableCallback = await run(process.execPath, ['-e', "process.stdout.write('fulfilled')"], {
      cwd,
      env,
      maxBytes: 64,
      mode: 'adapter',
      timeoutMs: 5000,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      onStdout: () => Promise.resolve(),
    });
    assert.equal(fulfilledThenableCallback.spawnError, 'OWNER_CALLBACK_FAILED');
    assert.equal(fulfilledThenableCallback.callbackError, true);
    const throwingThenGetter = await run(process.execPath, ['-e', "process.stdout.write('getter')"], {
      cwd,
      env,
      maxBytes: 64,
      mode: 'adapter',
      timeoutMs: 5000,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      onStdout: () =>
        Object.defineProperty({}, 'then', {
          get() {
            throw new Error('SYNTHETIC_THEN_SECRET');
          },
        }),
    });
    assert.equal(throwingThenGetter.spawnError, 'OWNER_CALLBACK_FAILED');
    assert.equal(throwingThenGetter.callbackError, true);
    assert.equal(JSON.stringify(throwingThenGetter).includes('SYNTHETIC_THEN_SECRET'), false);
    const lines: string[] = [];
    const lineResult = await run(process.execPath, ['-e', "process.stdout.write('one\\r\\ntwo\\nlast')"], {
      cwd,
      env,
      maxBytes: 64,
      mode: 'adapter',
      timeoutMs: 5000,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      onStdoutLine: (line) => {
        lines.push(line);
      },
    });
    assert.equal(lineResult.code, 0);
    assert.deepEqual(lines, ['one', 'two', 'last']);
    const stoppedLines: string[] = [];
    const lineFailure = await run(process.execPath, ['-e', "process.stdout.write('first\\nsecond\\nthird\\n')"], {
      cwd,
      env,
      maxBytes: 64,
      mode: 'adapter',
      timeoutMs: 5000,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      onStdoutLine: (line) => {
        stoppedLines.push(line);
        if (line === 'second') return Promise.reject(new Error('SYNTHETIC_LINE_SECRET'));
      },
    });
    assert.equal(lineFailure.spawnError, 'OWNER_CALLBACK_FAILED');
    assert.equal(lineFailure.localStop, 'verified');
    assert.deepEqual(stoppedLines, ['first', 'second']);
    assert.equal(JSON.stringify(lineFailure).includes('SYNTHETIC_LINE_SECRET'), false);
    const invalidUtf8Callbacks: string[] = [];
    const invalidUtf8 = await run(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0xff]));setInterval(()=>{},1000)'], {
      cwd,
      env,
      maxBytes: 32,
      mode: 'adapter',
      timeoutMs: 5000,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      onStdout: (text) => invalidUtf8Callbacks.push(text),
    });
    assert.equal(invalidUtf8.encodingError, true);
    assert.equal(invalidUtf8.localStop, 'verified');
    assert.equal(invalidUtf8Callbacks.join('').includes('�'), false);
    const partialAtLimit = await run(
      process.execPath,
      ['-e', 'process.stdout.write(Buffer.from([65,66,67,0xe2,0x82]));setInterval(()=>{},1000)'],
      {
        cwd,
        env,
        maxBytes: 4,
        mode: 'adapter',
        timeoutMs: 5000,
        owned: { ...owner.prepare(), beforeSpawn() {} },
      },
    );
    assert.equal(partialAtLimit.stopReason, 'LIMIT');
    assert.equal(partialAtLimit.limitExceeded, 'stdout');
    assert.equal(partialAtLimit.encodingError, undefined, 'incomplete UTF-8 tail does not replace the primary LIMIT result');
    assert.equal(partialAtLimit.stdout, 'ABC');
    const missingMode = await run(process.execPath, ['-e', 'process.exit(0)'], {
      cwd,
      env,
      maxBytes: 32,
      owned: { ...owner.prepare(), beforeSpawn() {} },
      timeoutMs: 5000,
    });
    assert.equal(missingMode.spawnError, 'owned launch requires adapter mode');
    const unavailable = await run(process.execPath, ['-e', 'process.exit(0)'], {
      cwd,
      env,
      maxBytes: 32,
      mode: 'adapter',
      timeoutMs: 5000,
    });
    assert.equal(unavailable.spawnError, 'OWNER_UNAVAILABLE');
    const invalidLimit = await run(process.execPath, ['-e', 'process.exit(0)'], {
      cwd,
      env,
      maxBytes: 0,
      mode: 'adapter',
      owned: { ...owner.prepare(), beforeSpawn() {} },
      timeoutMs: 5000,
    });
    assert.equal(invalidLimit.spawnError, 'OWNER_UNAVAILABLE');

    const natural = await run(process.execPath, ['-e', 'process.exit(0)'], {
      cwd,
      env,
      input: '',
      maxBytes: 32,
      mode: 'adapter',
      owned: { ...owner.prepare(), beforeSpawn() {} },
      timeoutMs: 5000,
    });
    assert.equal(natural.code, 0);
    assert.equal(natural.stopReason, undefined);
    assert.equal(natural.killed, false);

    const timedGroup = `owned-proc-timeout-${Date.now()}`;
    const timed = await run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd,
      env,
      input: '',
      maxBytes: 32,
      mode: 'adapter',
      owned: { ...owner.prepare(), beforeSpawn() {} },
      timeoutMs: 100,
      group: timedGroup,
    });
    assert.equal(timed.stopReason, 'TIMEOUT');
    assert.equal(timed.timedOut, true);
    assert.equal(timed.localStop, 'verified');
    assert.equal(timed.killed, false);

    const group = 'owned-proc-group';
    const startedMarker = path.join(os.tmpdir(), `owned-start-${process.pid}-${Date.now()}`);
    const resultPromise = run(
      process.execPath,
      ['-e', `require('node:fs').writeFileSync(${JSON.stringify(startedMarker)}, 'ready');setInterval(() => {}, 1000)`],
      {
        cwd,
        env,
        input: '',
        maxBytes: 128,
        mode: 'adapter',
        owned: { ...owner.prepare(), beforeSpawn() {} },
        timeoutMs: 10_000,
        group,
      },
    );
    const until = Date.now() + 5000;
    while (liveCount(group) === 0 && Date.now() < until) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    assert.equal(liveCount(group), 1, 'helper is registered before READY wait');
    while (!fs.existsSync(startedMarker) && Date.now() < until) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    assert.equal(fs.existsSync(startedMarker), true, 'group stop is issued after the owned target starts');
    await killGroup(group);
    const result = await resultPromise;
    fs.rmSync(startedMarker, { force: true });
    assert.equal(result.localStop, 'verified');
    assert.equal(result.killed, true, JSON.stringify(result));
    assert.equal(liveCount(group), 0);

    const csc = path.resolve(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const probeSource = path.join(dataDir, 'OwnedProcessProbe.cs');
    const probePath = path.join(dataDir, 'OwnedProcessProbe.exe');
    fs.writeFileSync(
      probeSource,
      [
        'using System;',
        'using System.Runtime.InteropServices;',
        'class OwnedProcessProbe {',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);',
        '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);',
        '  static int Main(string[] args) {',
        '    IntPtr handle = OpenProcess(0x00101000, false, UInt32.Parse(args[0]));',
        '    if (handle == IntPtr.Zero) { Console.WriteLine("OPEN_ERROR=" + Marshal.GetLastWin32Error()); return 2; }',
        '    Console.WriteLine("READY"); string command = Console.In.ReadLine();',
        '    uint before = WaitForSingleObject(handle, 0); Console.WriteLine("PRESTOP=" + before.ToString("X8"));',
        '    if (command == "CHECK") { Console.WriteLine("CHECKED"); Console.In.ReadLine(); }',
        '    uint wait = WaitForSingleObject(handle, 15000); uint exitCode;',
        '    bool gotExit = GetExitCodeProcess(handle, out exitCode);',
        '    Console.WriteLine("WAIT=" + wait.ToString("X8") + " EXIT=" + (gotExit ? exitCode.ToString("X8") : "ERROR"));',
        '    CloseHandle(handle); return 0;',
        '  }',
        '}',
      ].join('\n'),
    );
    const compiled = spawnSync(csc, ['/nologo', '/target:exe', `/out:${probePath}`, probeSource], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `process probe compilation failed: ${compiled.stderr || compiled.stdout}`);

    for (const descendantCount of [1, 3]) {
      const trialCwd = fs.mkdtempSync(path.join(os.tmpdir(), `proc-owner-root-exit-${descendantCount}-`));
      const currentGroup = `owned-proc-root-exit-${descendantCount}-${Date.now()}`;
      const rootPidFile = path.join(trialCwd, `root-${descendantCount}.pid`);
      const childPidFiles = Array.from({ length: descendantCount }, (_, index) =>
        path.join(trialCwd, `child-${descendantCount}-${index}.pid`),
      );
      const releaseRootFile = path.join(trialCwd, `release-root-${descendantCount}`);
      const markerReady = childPidFiles.map((file) => `fs.existsSync(${JSON.stringify(file)})`).join('&&');
      const rootSource = [
        'const fs=require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(rootPidFile)},String(process.pid));`,
        `for(const marker of ${JSON.stringify(childPidFiles)}){const child=require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify('const fs=require("node:fs");fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000);')},marker],{detached:true,windowsHide:true,stdio:["ignore","inherit","inherit"]});}`,
        `const until=Date.now()+10000;const wait=()=>{if(${markerReady}){process.stdout.write("root-ready\\n");const exit=()=>{if(fs.existsSync(${JSON.stringify(releaseRootFile)})){process.exit(0);return;}setTimeout(exit,5);};exit();return;}if(Date.now()>until)process.exit(9);setTimeout(wait,5);};wait();`,
      ].join('');
      type ProcessProbe = { child: ChildProcess; output: string; ready: Promise<void> };
      const probes: ProcessProbe[] = [];
      const launchProbe = (pid: number): ProcessProbe => {
        const child = spawn(probePath, [String(pid)], { cwd: trialCwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const probe: ProcessProbe = { child, output: '', ready: Promise.resolve() };
        probe.ready = new Promise<void>((resolveReady, rejectReady) => {
          const receiveReady = (chunk: Buffer) => {
            probe.output += chunk.toString('utf8');
            if (probe.output.includes('READY')) {
              child.stdout?.off('data', receiveReady);
              resolveReady();
            }
          };
          child.stdout?.on('data', receiveReady);
          child.once('error', rejectReady);
          child.once('exit', (code) => {
            if (!probe.output.includes('READY'))
              rejectReady(new Error(`process probe failed before opening PID ${pid} (exit ${code}): ${probe.output}`));
          });
        });
        probes.push(probe);
        return probe;
      };
      const checkProbe = async (probe: ProcessProbe): Promise<string> => {
        const checked = new Promise<string>((resolveChecked, rejectChecked) => {
          const receive = (chunk: Buffer) => {
            probe.output += chunk.toString('utf8');
            if (probe.output.includes('CHECKED')) {
              probe.child.stdout?.off('data', receive);
              resolveChecked(probe.output);
            }
          };
          probe.child.stdout?.on('data', receive);
          probe.child.once('error', rejectChecked);
        });
        probe.child.stdin?.write('CHECK\n');
        return checked;
      };
      const waitProbe = async (probe: ProcessProbe): Promise<string> => {
        const done = new Promise<string>((resolveDone, rejectDone) => {
          const receive = (chunk: Buffer) => {
            probe.output += chunk.toString('utf8');
            if (probe.output.includes('WAIT=')) {
              probe.child.stdout?.off('data', receive);
              resolveDone(probe.output);
            }
          };
          probe.child.stdout?.on('data', receive);
          probe.child.once('error', rejectDone);
        });
        probe.child.stdin?.write('\n');
        return done;
      };
      const prepared = owner.prepare();
      const resultPromise = run(process.execPath, ['-e', rootSource], {
        cwd: trialCwd,
        env,
        input: '',
        maxBytes: 1024,
        mode: 'adapter',
        owned: { ...prepared, beforeSpawn() {} },
        timeoutMs: 10_000,
        group: currentGroup,
        onStdoutLine: (line) => {
          if (line !== 'root-ready' || probes.length) return;
          const pids = [rootPidFile, ...childPidFiles].map((file) => Number(fs.readFileSync(file, 'utf8')));
          pids.forEach(launchProbe);
        },
      });
      try {
        const untilProbes = Date.now() + 5000;
        while (probes.length !== descendantCount + 1 && Date.now() < untilProbes) await delay(5);
        assert.equal(probes.length, descendantCount + 1, 'root and every detached child were recorded');
        await Promise.all(probes.map((probe) => probe.ready));
        for (const probe of probes) assert.match(await checkProbe(probe), /PRESTOP=00000102\s+CHECKED/);
        fs.writeFileSync(releaseRootFile, 'exit');
        const rootExit = await waitProbe(probes[0]!);
        assert.match(rootExit, /WAIT=00000000 EXIT=00000000/, 'the root exited naturally while its descendants remained held');

        await killGroup(currentGroup);
        const result = await resultPromise;
        assert.equal(result.code, null, 'the wrapper keeps its existing STOP-to-null code mapping');
        assert.equal(result.stopReason, 'STOP');
        assert.equal(result.localStop, 'verified');
        assert.equal(result.killed, true, JSON.stringify(result));
        assert.equal(owner.lookup(prepared.target.ref), 'verified');
        for (const childProbe of probes.slice(1)) assert.match(await waitProbe(childProbe), /WAIT=00000000 EXIT=E0000001/);
        assert.equal(liveCount(currentGroup), 0);
      } finally {
        await killGroup(currentGroup);
        for (const probe of probes) if (probe.child.exitCode === null) probe.child.kill();
        await Promise.all(
          probes.map((probe) =>
            probe.child.exitCode !== null || probe.child.signalCode !== null
              ? Promise.resolve()
              : new Promise<void>((resolveClose) => probe.child.once('close', () => resolveClose())),
          ),
        );
        fs.rmSync(trialCwd, { recursive: true, force: true });
      }
    }
  },
);

test(
  'owned proc preserves callback and encoding evidence when DONE is lost',
  { skip: process.platform !== 'win32', timeout: 25_000 },
  async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-owner-callback-fault-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-owner-callback-profile-'));
    t.after(() => {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const helperSource = [
      'using System;',
      'using System.Collections.Generic;',
      'using System.IO;',
      'using System.Linq;',
      'using System.Reflection;',
      'using System.Text;',
      'using System.Web.Script.Serialization;',
      'class CallbackFaultOwner {',
      '  static Stream input=Console.OpenStandardInput(); static Stream output=Console.OpenStandardOutput();',
      '  static byte[] Frame(byte kind,byte[] body) { byte[] r=new byte[5+body.Length]; r[0]=kind; Buffer.BlockCopy(BitConverter.GetBytes((uint)body.Length),0,r,1,4); Buffer.BlockCopy(body,0,r,5,body.Length); return r; }',
      '  static void Send(byte kind,byte[] body) { byte[] r=Frame(kind,body); output.Write(r,0,r.Length); output.Flush(); }',
      '  static byte[] Read(int size) { byte[] r=new byte[size]; int offset=0; while(offset<size) { int n=input.Read(r,offset,size-offset); if(n==0) throw new EndOfStreamException(); offset+=n; } return r; }',
      '  static byte[] ReadFrame() { int kind=input.ReadByte(); if(kind<0) throw new EndOfStreamException(); uint n=BitConverter.ToUInt32(Read(4),0); return new byte[]{(byte)kind}.Concat(Read((int)n)).ToArray(); }',
      '  static byte[] Payload(byte[] frame) { byte[] r=new byte[frame.Length-1]; Buffer.BlockCopy(frame,1,r,0,r.Length); return r; }',
      '  static int Main() {',
      '    Send(4,new byte[]{1}); byte[] start=ReadFrame(); if(start[0]!=1) return 4;',
      '    var request=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(Payload(start))); string id=(string)request["requestId"];',
      '    byte[] stdin=ReadFrame(); if(stdin[0]!=2) return 5;',
      '    string mode=File.ReadAllText(Path.ChangeExtension(Assembly.GetExecutingAssembly().Location,".mode"));',
      '    if(mode=="callbackNoDoneStdout") { Send(5,Encoding.UTF8.GetBytes("event")); Send(5,Encoding.UTF8.GetBytes("later")); }',
      '    if(mode=="callbackNoDoneStderr") { Send(6,Encoding.UTF8.GetBytes("event")); Send(6,Encoding.UTF8.GetBytes("later")); }',
      '    if(mode=="callbackNoDoneLine") Send(5,Encoding.UTF8.GetBytes("line\\nsecond\\n"));',
      '    if(mode=="callbackNoDoneInvalid") Send(5,new byte[]{255});',
      '    if(mode=="callbackTailDone") { Send(5,Encoding.UTF8.GetBytes("tail")); Send(7,Encoding.UTF8.GetBytes("{\\"requestId\\":\\""+id+"\\",\\"localStop\\":\\"verified\\",\\"code\\":0,\\"exitCode\\":0}")); return 0; }',
      '    byte[] stop=ReadFrame(); return stop[0]==3?0:8;',
      '  }',
      '}',
    ].join('\n');
    const sourcePath = path.join(cwd, 'CallbackFaultOwner.cs');
    const fakeHelper = path.join(cwd, 'CallbackFaultOwner.exe');
    fs.writeFileSync(sourcePath, helperSource, 'utf8');
    const csc = path.resolve(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const compiled = spawnSync(csc, ['/nologo', '/platform:x64', '/target:exe', `/out:${fakeHelper}`, sourcePath], {
      cwd,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
    });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
    const fakeOwner = createLocalOwnerPort(dataDir, 'c61c81c2-a731-48a3-890a-6f22ed3501cc', {
      exe: fakeHelper,
      sha256: createHash('sha256').update(fs.readFileSync(fakeHelper)).digest('hex'),
    });
    const modePath = fakeHelper.replace(/\.exe$/i, '.mode');
    const rejected: string[] = [];
    const onUnhandled = (reason: unknown) => rejected.push(String(reason));
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const mode of ['callbackNoDoneStdout', 'callbackNoDoneStderr', 'callbackNoDoneLine'] as const) {
        fs.writeFileSync(modePath, mode, 'utf8');
        const published: string[] = [];
        const result = await run(process.execPath, ['-e', 'process.exit(0)'], {
          cwd,
          env: { SystemRoot: process.env.SystemRoot },
          maxBytes: 64,
          mode: 'adapter',
          timeoutMs: 5000,
          owned: { ...fakeOwner.prepare(), beforeSpawn() {} },
          ...(mode === 'callbackNoDoneStdout'
            ? {
                onStdout: async (chunk: string) => {
                  published.push(chunk);
                  throw new Error('SYNTHETIC_LOST_DONE_SECRET');
                },
              }
            : mode === 'callbackNoDoneStderr'
              ? {
                  onStderr: async (chunk: string) => {
                    published.push(chunk);
                    throw new Error('SYNTHETIC_LOST_DONE_SECRET');
                  },
                }
              : {
                  onStdoutLine: (line: string) => {
                    published.push(line);
                    return Promise.reject(new Error('SYNTHETIC_LOST_DONE_SECRET'));
                  },
                }),
        });
        assert.equal(result.code, null, mode);
        assert.equal(result.spawnError, 'OWNER_DONE_MISSING', mode);
        assert.equal(result.localStop, 'unverified', mode);
        assert.equal(result.killed, false, mode);
        assert.equal(result.callbackError, true, mode);
        assert.equal(JSON.stringify(result).includes('SYNTHETIC_LOST_DONE_SECRET'), false, mode);
        assert.equal(published.length, 1, mode);
      }

      fs.writeFileSync(modePath, 'callbackTailDone', 'utf8');
      const tailLines: string[] = [];
      const tail = await run(process.execPath, ['-e', 'process.exit(0)'], {
        cwd,
        env: { SystemRoot: process.env.SystemRoot },
        maxBytes: 64,
        mode: 'adapter',
        timeoutMs: 5000,
        owned: { ...fakeOwner.prepare(), beforeSpawn() {} },
        onStdoutLine: (line: string) => {
          tailLines.push(line);
          return Promise.reject(new Error('SYNTHETIC_TAIL_SECRET'));
        },
      });
      assert.equal(tail.spawnError, 'OWNER_CALLBACK_FAILED');
      assert.equal(tail.localStop, 'verified');
      assert.equal(tail.callbackError, true);
      assert.deepEqual(tailLines, ['tail']);
      assert.equal(JSON.stringify(tail).includes('SYNTHETIC_TAIL_SECRET'), false);

      fs.writeFileSync(modePath, 'callbackNoDoneInvalid', 'utf8');
      const invalid = await run(process.execPath, ['-e', 'process.exit(0)'], {
        cwd,
        env: { SystemRoot: process.env.SystemRoot },
        maxBytes: 64,
        mode: 'adapter',
        timeoutMs: 5000,
        owned: { ...fakeOwner.prepare(), beforeSpawn() {} },
      });
      assert.equal(invalid.spawnError, 'OWNER_ABORT_UNVERIFIED');
      assert.equal(invalid.localStop, 'unverified');
      assert.equal(invalid.encodingError, true);

      const realHelper = fileURLToPath(new URL('../../app/native-bin/win32-x64/ProcessOwner.exe', import.meta.url));
      const realOwner = createLocalOwnerPort(dataDir, 'c61c81c2-a731-48a3-890a-6f22ed3501cd', {
        exe: realHelper,
        sha256: createHash('sha256').update(fs.readFileSync(realHelper)).digest('hex'),
      });
      const recovered = await run(process.execPath, ['-e', "process.stdout.write('recovered')"], {
        cwd,
        env: { SystemRoot: process.env.SystemRoot },
        maxBytes: 64,
        mode: 'adapter',
        timeoutMs: 5000,
        owned: { ...realOwner.prepare(), beforeSpawn() {} },
      });
      assert.equal(recovered.code, 0);
      assert.equal(recovered.stdout, 'recovered');
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    await delay(20);
    assert.deepEqual(rejected, [], 'callback rejections are consumed without an unhandled host rejection');
  },
);

test(
  'Windows killPid never signals a process without instance proof',
  { skip: process.platform !== 'win32', timeout: 10_000 },
  async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
    assert.ok(child.pid);
    await new Promise((resolveStart) => setTimeout(resolveStart, 200));
    await killPid(child.pid!, Date.now());
    assert.equal(child.exitCode, null, 'the synthetic fixture process remains alive');
    const closed = new Promise<void>((resolveClose) => child.once('close', () => resolveClose()));
    child.kill();
    await closed;
  },
);

test('killPid: процесс, начавшийся после записи PID, чужой — его не трогаем', { skip: process.platform === 'win32' }, async () => {
  const p = run('sleep', ['30'], { cwd: process.cwd(), env: process.env, group: 'g-pid' });
  await new Promise((r) => setTimeout(r, 200));
  const out = await run('pgrep', ['-n', '-f', '^sleep 30$'], { cwd: process.cwd(), env: process.env });
  const pid = Number(out.stdout.trim());
  assert.ok(pid > 0);
  try {
    await killPid(pid, Date.now() - 3_600_000);
    assert.doesNotThrow(() => process.kill(pid, 0), 'PID записан час назад, процесс моложе — номер достался другому');
    await killPid(pid, Date.now());
    assert.equal((await p).code === 0, false, 'запись свежая — это наш процесс');
    await killPid(999_999);
  } finally {
    await killGroup('g-pid');
  }
});
