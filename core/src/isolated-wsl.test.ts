import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  bootstrapIsolatedWsl,
  DASH_SYNTAX_REF,
  runIsolatedProgram,
  runIsolatedWslDiagnostics,
  runIsolatedWslTimeoutProbe,
  type BlobEntry,
  type Job,
} from './isolated/wsl.js';
import type { Policy } from './isolated/policy.js';

const policy = (access: Policy['access'] = 'read-only'): Policy => ({
  version: 1,
  executionId: 'wsl-check',
  epoch: '1',
  model: 'gpt-6-luna',
  effort: 'high',
  access,
  roots: [{ repoId: 'main', sha: 'a'.repeat(40), access }],
  skills: [],
  tools: [],
  memory: [],
  instructions: [],
});

function file(text: string): BlobEntry {
  const bytes = Buffer.from(text);
  return { repoId: 'main', path: 'check.sh', sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

function job(access: Policy['access'], script: string): Job {
  return { policy: policy(access), program: DASH_SYNTAX_REF, files: [file(script)], timeoutMs: 10_000 };
}

const workerPath = fileURLToPath(new URL('./isolated/worker.py', import.meta.url));

function wslPython(script: string, args: string[] = [], input?: Buffer): string {
  return execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', script, ...args], {
    encoding: 'utf8',
    input,
    timeout: 10_000,
    windowsHide: true,
  });
}

function listWorkerTemps(): string[] {
  return JSON.parse(
    wslPython(
      "import json,os; print(json.dumps(sorted(name for name in os.listdir('/tmp') if name.startswith(('harness-wsl-launch-','harness-wsl-job-','harness-wsl-project-','harness-wsl-scratch-')))))",
    ),
  ) as string[];
}

function listWorkerProcesses(): number[] {
  return JSON.parse(
    wslPython(
      "import json,os; result=[]\nfor pid in os.listdir('/proc'):\n if pid.isdigit():\n  try:\n   comm=open('/proc/'+pid+'/comm').read().strip()\n   cmd=open('/proc/'+pid+'/cmdline','rb').read()\n   if comm in ('bwrap','dash') or b'harness-wsl-launch-' in cmd: result.append(int(pid))\n  except (FileNotFoundError,PermissionError,ProcessLookupError): pass\nprint(json.dumps(sorted(result)))",
    ),
  ) as number[];
}

test('isolated WSL uses a verified private runtime and both filesystem policies', async () => {
  await bootstrapIsolatedWsl();
  const readonly = job('read-only', 'echo ok\n');
  const accepted = await runIsolatedProgram(readonly, new AbortController().signal);
  assert.equal(accepted.exitCode, 0, JSON.stringify(accepted));
  assert.deepEqual(Buffer.from(accepted.files[0]!.bytes), Buffer.from(readonly.files[0]!.bytes));

  const writable = job('project-only', 'echo ok\n');
  const writeResult = await runIsolatedProgram(writable, new AbortController().signal);
  assert.equal(writeResult.exitCode, 0, JSON.stringify(writeResult));
  assert.deepEqual(Buffer.from(writeResult.files[0]!.bytes), Buffer.from(writable.files[0]!.bytes));
});

test('isolated WSL reports real dash syntax failures and denies external access', async () => {
  await bootstrapIsolatedWsl();
  const invalid = await runIsolatedProgram(job('read-only', 'if then\n'), new AbortController().signal);
  assert.notEqual(invalid.exitCode, 0);
  const readonly = await runIsolatedWslDiagnostics(policy('read-only'), new AbortController().signal);
  assert.deepEqual(readonly.files, []);
  const writable = await runIsolatedWslDiagnostics(policy('project-only'), new AbortController().signal);
  assert.equal(Buffer.from(writable.files[0]!.bytes).toString('utf8'), 'writable');
});

test('isolated WSL preserves legacy-name canaries and refuses manifest collisions', async () => {
  await bootstrapIsolatedWsl();
  const fixture = String.raw`
import hashlib, json, os, sys
source = sys.stdin.buffer.read()
worker = {'__name__': 'isolated_worker_fixture'}
exec(compile(source, 'worker.py', 'exec'), worker)
legacy = '/tmp/harness-runtime-manifest-' + str(os.getpid())
fd = os.open(legacy, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
try:
    marker = b'legacy-canary-owned-by-test'
    os.write(fd, marker)
    identity = os.fstat(fd)
finally:
    os.close(fd)
content = b'echo isolated\n'
entry = {'repoId':'main','path':'check.sh','sha256':hashlib.sha256(content).hexdigest(),'bytes':content}
bwrap = worker['bwrap_runtime']()
manifest = worker['runtime_manifest']('a'*64, bwrap, [entry], 'syntax', 'read-only')
accepted = worker['run_bwrap']('syntax','read-only',[entry],10000,bwrap,manifest)
assert accepted['exitCode']==0, accepted
assert accepted['files'][0]['bytes'] and open(legacy,'rb').read()==marker
bad = dict(entry, bytes=b'if then\n', sha256=hashlib.sha256(b'if then\n').hexdigest())
bad_manifest = worker['runtime_manifest']('a'*64, bwrap, [bad], 'syntax', 'read-only')
rejected = worker['run_bwrap']('syntax','read-only',[bad],10000,bwrap,bad_manifest)
assert rejected['exitCode']!=0 and open(legacy,'rb').read()==marker
workspace = worker['JobWorkspace']()
collision = os.path.join(workspace.path, 'manifest.json')
fd = os.open(collision, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
try:
    os.write(fd, b'collision-canary')
    collision_identity = os.fstat(fd)
finally:
    os.close(fd)
try:
    workspace.create_manifest(b'{"format":1}')
    raise AssertionError('exclusive manifest collision was accepted')
except FileExistsError:
    pass
current = os.lstat(collision)
assert (current.st_dev,current.st_ino,current.st_uid)==(collision_identity.st_dev,collision_identity.st_ino,collision_identity.st_uid)
assert open(collision,'rb').read()==b'collision-canary'
os.unlink(collision)
workspace.create_manifest(b'{"format":1}')
workspace.cleanup()
assert open(legacy,'rb').read()==marker
current = os.lstat(legacy)
assert (current.st_dev,current.st_ino,current.st_uid)==(identity.st_dev,identity.st_ino,identity.st_uid)
os.unlink(legacy)
print('manifest ownership checks passed')
`;
  const workerBytes = readFileSync(workerPath);
  assert.match(wslPython(fixture, [], workerBytes), /manifest ownership checks passed/);
});

test('supervisor signals only held pidfds and never a reused numeric PID', () => {
  const fixture = String.raw`
import os, signal, subprocess, sys, time
source = sys.stdin.buffer.read()
worker = {'__name__': 'isolated_worker_fixture'}
exec(compile(source, 'worker.py', 'exec'), worker)
worker['set_child_subreaper']()
supervisor = worker['ProcessSupervisor']()
old = subprocess.Popen([sys.executable,'-I','-c','import time;time.sleep(.05)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
old_owned = supervisor.register_spawned(old)
assert supervisor.wait_empty(time.monotonic()+2)
new = subprocess.Popen([sys.executable,'-I','-c','import time;time.sleep(2)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
new_owned = supervisor.register_spawned(new)
original_pid = old_owned.pid
old_owned.pid = new.pid
real_send = signal.pidfd_send_signal
calls = []
def spy(fd, number, *args, **kwargs):
    calls.append((fd, number))
    return real_send(fd, number, *args, **kwargs)
signal.pidfd_send_signal = spy
old_owned.send(signal.SIGTERM)
assert calls == [], calls
old_owned.pid = original_pid
new_owned.send(signal.SIGTERM)
assert calls == [(new_owned.pidfd, signal.SIGTERM)], calls
assert supervisor.wait_empty(time.monotonic()+2)
supervisor.close()
print('pidfd identity checks passed')
`;
  const workerBytes = readFileSync(workerPath);
  assert.match(wslPython(fixture, [], workerBytes), /pidfd identity checks passed/);
});

test('supervisor withholds cleanup while an owned pidfd is still live', () => {
  const fixture = String.raw`
import os, signal, subprocess, sys, time
source = sys.stdin.buffer.read()
worker = {'__name__': 'isolated_worker_fixture'}
exec(compile(source, 'worker.py', 'exec'), worker)
worker['set_child_subreaper']()
workspace = worker['JobWorkspace']()
workspace.create_manifest(b'{"format":1}')
supervisor = worker['ProcessSupervisor']()
process = subprocess.Popen([sys.executable,'-I','-c','import time;time.sleep(3)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
owned = supervisor.register_spawned(process)
real_send = signal.pidfd_send_signal
signal.pidfd_send_signal = lambda *args, **kwargs: None
assert not supervisor.terminate(term_seconds=.02,kill_seconds=.02)
assert not owned.ready()
assert os.path.isdir(workspace.path)
assert os.path.exists(os.path.join(workspace.path,'manifest.json'))
signal.pidfd_send_signal = real_send
owned.send(signal.SIGKILL)
assert supervisor.wait_empty(time.monotonic()+2)
workspace.cleanup()
supervisor.close()
print('unconfirmed stop retained owned scratch')
`;
  const workerBytes = readFileSync(workerPath);
  assert.match(wslPython(fixture, [], workerBytes), /unconfirmed stop retained owned scratch/);
});

test('isolated WSL wall-time and abort stop the Linux process tree', async () => {
  await bootstrapIsolatedWsl();
  const initializationTimeout = await runIsolatedWslTimeoutProbe(policy(), new AbortController().signal, 1);
  assert.equal(initializationTimeout.exitCode, 124);
  assert.deepEqual(initializationTimeout.files, []);
  const timed = await runIsolatedWslTimeoutProbe(policy(), new AbortController().signal, 100);
  assert.equal(timed.exitCode, 124);
  const controller = new AbortController();
  const pending = runIsolatedWslTimeoutProbe(policy(), controller.signal, 30_000);
  const timer = setTimeout(() => controller.abort(), 1200);
  await assert.rejects(pending, /aborted/);
  clearTimeout(timer);
  const after = await runIsolatedProgram(job('read-only', 'echo ok\n'), new AbortController().signal);
  assert.equal(after.exitCode, 0);
});

test('supervisor enforces its single deadline after stdout or stderr EOF', () => {
  const fixture = String.raw`
import os, signal, subprocess, sys, time
source = sys.stdin.buffer.read()
worker = {'__name__': 'isolated_worker_fixture'}
exec(compile(source, 'worker.py', 'exec'), worker)
worker['set_child_subreaper']()
def run_case(close_fds, sleep_seconds, timeout, expected, threshold):
    close_code = ''.join('os.close(%d);' % fd for fd in close_fds)
    code = 'import os,time;' + close_code + 'time.sleep(%r)' % sleep_seconds
    process = subprocess.Popen([sys.executable, '-I', '-c', code], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True)
    supervisor = worker['ProcessSupervisor']()
    supervisor.register_spawned(process)
    started = time.monotonic()
    _, _, status = worker['collect_process'](process, timeout, supervisor=supervisor)
    elapsed = time.monotonic() - started
    assert status == expected, (status, elapsed)
    assert elapsed < threshold, elapsed
    assert process.returncode is not None
    assert supervisor.wait_empty(time.monotonic() + 0.3)
    supervisor.close()
run_case((1,), 0.15, 2.0, 0, 0.8)
run_case((2,), 0.15, 2.0, 0, 0.8)
run_case((1,2), 0.15, 2.0, 0, 0.8)
run_case((1,2), 0.70, 0.10, 124, 0.65)
close_code = 'import os,time;os.close(1);os.close(2);time.sleep(2)'
process = subprocess.Popen([sys.executable, '-I', '-c', close_code], stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True)
supervisor = worker['ProcessSupervisor']()
supervisor.register_spawned(process)
signal.signal(signal.SIGALRM, worker['interrupt'])
signal.setitimer(signal.ITIMER_REAL, 0.15)
started = time.monotonic()
try:
    worker['collect_process'](process, 5.0, supervisor=supervisor)
    raise AssertionError('cancel signal was ignored after output EOF')
except InterruptedError:
    assert supervisor.wait_empty(time.monotonic() + 0.3)
finally:
    signal.setitimer(signal.ITIMER_REAL, 0)
    worker['INTERRUPTED'] = False
assert time.monotonic() - started < 0.65
assert process.returncode is not None
supervisor.close()
ignore_code = 'import os,signal,time;os.close(1);os.close(2);signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(3)'
process = subprocess.Popen([sys.executable, '-I', '-c', ignore_code], stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True)
supervisor = worker['ProcessSupervisor']()
supervisor.register_spawned(process)
started = time.monotonic()
_, _, status = worker['collect_process'](process, 0.10, supervisor=supervisor)
assert status == 124
assert time.monotonic() - started < 1.0
assert process.returncode is not None
assert supervisor.wait_empty(time.monotonic() + 0.3)
supervisor.close()
leader = 'import os,subprocess,sys;subprocess.Popen([sys.executable,"-I","-c","import os,time;os.setsid();os.close(1);os.close(2);time.sleep(2)"]);os._exit(0)'
process = subprocess.Popen([sys.executable, '-I', '-c', leader], stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=False)
supervisor = worker['ProcessSupervisor']()
supervisor.register_spawned(process)
started = time.monotonic()
_, _, status = worker['collect_process'](process, 0.10, supervisor=supervisor)
assert status == 124
assert time.monotonic() - started < 0.7
assert process.returncode is not None
assert supervisor.wait_empty(time.monotonic() + 0.3)
supervisor.close()
print('supervisor EOF fixtures passed')
`;
  const workerBytes = readFileSync(workerPath);
  assert.match(wslPython(fixture, [], workerBytes), /supervisor EOF fixtures passed/);
});

test('WSL launcher detects client death before job timeout, cleans Linux scratch, and permits next run', async () => {
  await bootstrapIsolatedWsl();
  const baseline = new Set(listWorkerTemps());
  const baselineProcesses = new Set(listWorkerProcesses());
  const moduleUrl = new URL('./isolated/wsl.ts', import.meta.url).href;
  const childCode = `import {runIsolatedWslTimeoutProbe} from ${JSON.stringify(moduleUrl)}; console.log('CLIENT_FIXTURE_STARTED'); await runIsolatedWslTimeoutProbe(${JSON.stringify(policy())}, new AbortController().signal, 30_000);`;
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP']) {
    const value = process.env[key];
    if (value) childEnv[key] = value;
  }
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childCode], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let started = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text: string) => {
    if (text.includes('CLIENT_FIXTURE_STARTED')) started = true;
  });
  const waitExit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const deadline = Date.now() + 10_000;
  let sawLiveWorkspace = false;
  let sawLiveProcess = false;
  let ownedProcessIds: number[] = [];
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    const liveTemps = new Set(listWorkerTemps());
    const liveProcesses = new Set(listWorkerProcesses());
    sawLiveWorkspace = [...liveTemps].some((name) => !baseline.has(name));
    sawLiveProcess = [...liveProcesses].some((pid) => !baselineProcesses.has(pid));
    if (sawLiveWorkspace && sawLiveProcess) {
      ownedProcessIds = [...liveProcesses].filter((pid) => !baselineProcesses.has(pid));
      break;
    }
    await delay(100);
  }
  assert.equal(started, true, 'client fixture did not report startup');
  assert.equal(sawLiveWorkspace && sawLiveProcess, true, 'long WSL job did not create an owned Linux process and workspace');
  const killedAt = Date.now();
  child.kill('SIGKILL');
  await waitExit;
  let remaining = [...listWorkerTemps()].filter((name) => !baseline.has(name));
  let remainingProcesses = listWorkerProcesses().filter((pid) => ownedProcessIds.includes(pid));
  while ((remaining.length || remainingProcesses.length) && Date.now() - killedAt < 5000) {
    await delay(100);
    remaining = [...listWorkerTemps()].filter((name) => !baseline.has(name));
    remainingProcesses = listWorkerProcesses().filter((pid) => ownedProcessIds.includes(pid));
  }
  assert.deepEqual(remaining, [], 'client death left Linux launcher or job scratch behind');
  assert.deepEqual(remainingProcesses, [], 'client death left an isolated bwrap or dash process behind');
  assert.ok(Date.now() - killedAt < 5000, 'client-death cleanup waited for the job deadline');
  const after = await runIsolatedProgram(job('read-only', 'echo ok\n'), new AbortController().signal);
  assert.equal(after.exitCode, 0);
});

test('concurrent WSL jobs use independent Linux copies', async () => {
  await bootstrapIsolatedWsl();
  const [first, second] = await Promise.all([
    runIsolatedProgram(job('read-only', 'echo first\n'), new AbortController().signal),
    runIsolatedProgram(job('read-only', 'echo second\n'), new AbortController().signal),
  ]);
  assert.equal(first.exitCode, 0);
  assert.equal(second.exitCode, 0);
  assert.notDeepEqual(first.files[0]!.bytes, second.files[0]!.bytes);
});

test('rejects unregistered program and changed input before WSL dispatch', async () => {
  const invalid = job('read-only', 'echo ok\n');
  invalid.program = { ...DASH_SYNTAX_REF, digest: '0'.repeat(64) };
  await assert.rejects(runIsolatedProgram(invalid, new AbortController().signal), /unregistered isolated program/);
  const corrupt = job('read-only', 'echo ok\n');
  corrupt.files[0]!.bytes = Buffer.from('changed');
  await assert.rejects(runIsolatedProgram(corrupt, new AbortController().signal), /digest mismatch/);
});
