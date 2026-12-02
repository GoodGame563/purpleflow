import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import treeKill from 'tree-kill';
import type { Policy } from './policy.js';

export type BlobEntry = { repoId: string; path: string; sha256: string; bytes: Uint8Array };
export type Job = { policy: Policy; program: Ref; files: BlobEntry[]; timeoutMs: number };
export type JobResult = { exitCode: number; stdout: string; stderr: string; files: BlobEntry[] };
export type RunJob = (job: Job, signal: AbortSignal) => Promise<JobResult>;
export type Ref = { id: string; digest: string };

export const DASH_SYNTAX_REF: Ref = Object.freeze({
  id: 'dash-syntax',
  digest: createHash('sha256').update('harness-program-v1\0dash-syntax\0/bin/dash\0-n\0/work/main/check.sh\0').digest('hex'),
});

const MAX_FRAME = 24 * 1024 * 1024;
const MAX_WORKER = 1024 * 1024;
const BWRAP_SHA256 = 'e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71';
const WORKER_SHA256 = 'adf46e39041be6d13cf881df0cd38878259316bc1184cdc85932c0b4260253aa';
const BOOTSTRAP_SCRIPT = String.raw`
import hashlib, json, os, shutil, stat, subprocess, tempfile

def fail(message):
    raise SystemExit(message)

def secure_dir(path):
    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022:
        fail('unsafe private bootstrap directory')

home = os.path.expanduser('~')
home_info = os.lstat(home)
if not stat.S_ISDIR(home_info.st_mode) or home_info.st_uid != os.getuid() or stat.S_IMODE(home_info.st_mode) & 0o022:
    fail('unsafe Linux home directory')
parts = ['.local', 'share', 'purpleflow', 'harness', 'wsl']
root = home
for part in parts:
    root = os.path.join(root, part)
    secure_dir(root)
final = os.path.join(root, 'ubuntu-noble-amd64-bwrap-0.9.0-1ubuntu0.3-v2')
runtime_files = []
for path in ('/bin/dash', '/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/libc.so.6', '/lib/x86_64-linux-gnu/libselinux.so.1', '/lib/x86_64-linux-gnu/libcap.so.2', '/lib/x86_64-linux-gnu/libpcre2-8.so.0'):
    resolved = os.path.realpath(path)
    if not any(resolved.startswith(prefix) for prefix in ('/bin/', '/lib/', '/usr/bin/', '/usr/lib/')): fail('runtime component escaped its fixed system directory')
    info = os.stat(resolved)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022: fail('untrusted system runtime component')
    with open(resolved, 'rb') as stream: digest = hashlib.sha256(stream.read()).hexdigest()
    runtime_files.append({'path':resolved,'sha256':digest})
expected = {'format': 1, 'distribution': 'Ubuntu 24.04 noble amd64', 'package': 'bubblewrap=0.9.0-1ubuntu0.3', 'bwrapSha256': '${BWRAP_SHA256}', 'runtimeFiles':runtime_files}
def verify_existing():
    info = os.lstat(final)
    manifest_path = os.path.join(final, 'manifest.json')
    binary_path = os.path.join(final, 'bwrap')
    try:
        with open(manifest_path, 'rb') as stream: manifest = json.load(stream)
        with open(binary_path, 'rb') as stream: digest = hashlib.sha256(stream.read()).hexdigest()
    except Exception as error:
        fail('existing private runtime is invalid: ' + type(error).__name__)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077 or manifest != expected or digest != expected['bwrapSha256']:
        fail('existing private runtime failed verification')

if os.path.lexists(final):
    verify_existing()
    print(json.dumps({'status':'already-installed','path':final}))
    raise SystemExit(0)

staging = tempfile.mkdtemp(prefix='.bootstrap-', dir=root)
os.chmod(staging, 0o700)
try:
    lists = os.path.join(staging, 'lists'); cache = os.path.join(staging, 'cache')
    os.makedirs(os.path.join(lists, 'partial'), mode=0o700); os.mkdir(cache, 0o700)
    source = os.path.join(staging, 'sources.list')
    with open(source, 'w', encoding='ascii') as stream: stream.write('deb https://security.ubuntu.com/ubuntu noble-security main' + chr(10))
    options = ['-o', 'Dir::State::lists=' + lists, '-o', 'Dir::State::status=' + os.path.join(staging, 'status'), '-o', 'Dir::Etc::sourcelist=' + source, '-o', 'Dir::Etc::sourceparts=-', '-o', 'Dir::Cache=' + cache, '-o', 'Acquire::Languages=none']
    subprocess.run(['/usr/bin/apt-get', *options, 'update'], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['/usr/bin/apt-get', *options, 'download', 'bubblewrap=0.9.0-1ubuntu0.3'], check=True, cwd=staging, stdout=subprocess.DEVNULL)
    package = next(name for name in os.listdir(staging) if name.endswith('.deb'))
    extracted = os.path.join(staging, 'extracted')
    subprocess.run(['/usr/bin/dpkg-deb', '-x', os.path.join(staging, package), extracted], check=True, stdout=subprocess.DEVNULL)
    binary = os.path.join(extracted, 'usr', 'bin', 'bwrap')
    with open(binary, 'rb') as stream: digest = hashlib.sha256(stream.read()).hexdigest()
    if digest != expected['bwrapSha256']: fail('downloaded bubblewrap digest mismatch')
    shutil.copyfile(binary, os.path.join(staging, 'bwrap'))
    os.chmod(os.path.join(staging, 'bwrap'), 0o500)
    with open(os.path.join(staging, 'manifest.json'), 'x', encoding='ascii') as stream:
        json.dump(expected, stream, sort_keys=True, separators=(',', ':'))
    os.chmod(os.path.join(staging, 'manifest.json'), 0o400)
    for name in ('lists', 'cache', 'sources.list', 'status', 'extracted', package):
        location = os.path.join(staging, name)
        if os.path.isdir(location) and not os.path.islink(location): shutil.rmtree(location)
        elif os.path.lexists(location): os.unlink(location)
    try:
        os.rename(staging, final)
    except FileExistsError:
        verify_existing()
        shutil.rmtree(staging, ignore_errors=True)
except BaseException:
    shutil.rmtree(staging, ignore_errors=True)
    raise
print(json.dumps({'status':'installed','path':final}))
`;

const LAUNCHER_SCRIPT = String.raw`
import ctypes, hashlib, os, select, shutil, signal, struct, subprocess, sys, tempfile, time

MAX_FRAME = 24 * 1024 * 1024
MAX_STDERR = 1024 * 1024
worker_process = None
workspace = None
def read_frame(stream, maximum):
    def read_exact(size):
        value = bytearray()
        while len(value) < size:
            chunk = os.read(stream, size - len(value))
            if not chunk: raise ValueError('truncated framed input')
            value.extend(chunk)
        return bytes(value)
    header = read_exact(4)
    size = struct.unpack('>I', header)[0]
    if size < 2 or size > maximum: raise ValueError('framed input exceeds limit')
    return read_exact(size)
def stop(signum, frame):
    global worker_process, workspace
    if worker_process is not None:
        try: stop_group(worker_process)
        except BaseException as error:
            try: sys.stderr.write('unable to confirm worker cleanup: ' + type(error).__name__ + '\\n')
            except BaseException: pass
            os._exit(125)
    if workspace is not None: shutil.rmtree(workspace, ignore_errors=True)
    raise SystemExit(128 + signum)
def group_exists(process_group):
    try: os.killpg(process_group, 0)
    except ProcessLookupError: return False
    except PermissionError: return True
    return True
def wait_group_gone(proc, deadline):
    while True:
        proc.poll()
        if not group_exists(proc.pid): return proc.returncode is not None
        remaining = deadline - time.monotonic()
        if remaining <= 0: return False
        time.sleep(min(0.02, remaining))
def stop_group(proc):
    if proc.pid <= 1: raise RuntimeError('invalid worker process group')
    if group_exists(proc.pid):
        try: os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError: pass
    if wait_group_gone(proc, time.monotonic() + 0.35): return
    if group_exists(proc.pid):
        try: os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError: pass
    if not wait_group_gone(proc, time.monotonic() + 1.0):
        raise RuntimeError('unable to confirm worker process group stopped')
def pdeathsig():
    libc = ctypes.CDLL('libc.so.6', use_errno=True)
    if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0: raise OSError(ctypes.get_errno(), 'PR_SET_PDEATHSIG')
    if os.getppid() == 1: raise SystemExit('launcher parent exited')

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGHUP, stop)
pdeathsig()
expected = sys.argv[1] if len(sys.argv) == 2 else ''
worker = read_frame(0, 1024 * 1024)
if hashlib.sha256(worker).hexdigest() != expected: raise SystemExit('worker digest mismatch')
request = read_frame(0, MAX_FRAME)
home = os.path.expanduser('~')
workspace = tempfile.mkdtemp(prefix='harness-wsl-launch-')
os.chmod(workspace, 0o700)
worker_path = os.path.join(workspace, 'worker.py')
fd = os.open(worker_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o500)
try:
    with os.fdopen(fd, 'wb', closefd=False) as out: out.write(worker)
    os.fchmod(fd, 0o500)
finally: os.close(fd)
env = {'HOME': home, 'LANG': 'C', 'LC_ALL': 'C', 'PATH': ''}
try:
    worker_process = subprocess.Popen(['/usr/bin/python3', '-I', worker_path, expected], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd='/', close_fds=True, start_new_session=True)
except BaseException:
    shutil.rmtree(workspace, ignore_errors=True)
    raise
try:
    worker_process.stdin.write(struct.pack('>I', len(request)) + request)
    worker_process.stdin.close()
    stdout_data, stderr_data = bytearray(), bytearray()
    streams = {worker_process.stdout.fileno(): stdout_data, worker_process.stderr.fileno(): stderr_data}
    deadline = time.monotonic() + 132
    while streams or worker_process.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining <= 0: raise TimeoutError('worker response deadline exceeded')
        ready = select.select([0, *streams], [], [], min(0.05, remaining))[0]
        if 0 in ready:
            if os.read(0, 1): raise RuntimeError('trailing framed input')
            raise RuntimeError('client disconnected')
        for descriptor in ready:
            if descriptor == 0: continue
            chunk = os.read(descriptor, 65536)
            if not chunk:
                streams.pop(descriptor, None)
                continue
            target = streams[descriptor]
            limit = MAX_FRAME + 4 if descriptor == worker_process.stdout.fileno() else MAX_STDERR
            if len(target) + len(chunk) > limit: raise RuntimeError('worker output limit exceeded')
            target.extend(chunk)
    code = worker_process.poll()
    if code is None: raise RuntimeError('worker exit was not confirmed')
    if group_exists(worker_process.pid):
        stop_group(worker_process)
        raise RuntimeError('worker descendants remained after leader exit')
    if select.select([0], [], [], 0)[0]:
        if os.read(0, 1): raise RuntimeError('trailing framed input')
        raise RuntimeError('client disconnected')
    out, err = bytes(stdout_data), bytes(stderr_data)
except BaseException as error:
    try: stop_group(worker_process)
    except BaseException:
        shutil.rmtree(workspace, ignore_errors=True)
        raise RuntimeError('worker cleanup could not be confirmed') from error
    shutil.rmtree(workspace, ignore_errors=True)
    raise
shutil.rmtree(workspace, ignore_errors=True)
if err: sys.stderr.buffer.write(err)
sys.stdout.buffer.write(out); sys.stdout.buffer.flush()
raise SystemExit(code)
`;

function wslEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.WSLENV = '';
  return env;
}

function workerFilePath(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packaged = resourcesPath ? path.join(resourcesPath, 'isolated', 'worker.py') : undefined;
  if (packaged && existsSync(packaged)) return packaged;
  if (resourcesPath) return path.resolve(process.cwd(), 'core', 'src', 'isolated', 'worker.py');
  return fileURLToPath(new URL('./worker.py', import.meta.url));
}

function runWsl(
  args: string[],
  input: Buffer | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  outputLimit: number,
): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('WSL run aborted'));
    const child = spawn('wsl.exe', args, {
      cwd: process.env.SystemRoot ?? 'C:\\Windows',
      env: wslEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let terminationStarted = false;
    let forceTimer: NodeJS.Timeout | undefined;
    let inputError: Error | undefined;
    const terminate = () => {
      if (settled || terminationStarted || child.pid === undefined) return;
      terminationStarted = true;
      child.stdin.destroy();
      treeKill(child.pid, 'SIGTERM', () => undefined);
      forceTimer = setTimeout(() => {
        if (!settled && child.pid !== undefined) treeKill(child.pid, 'SIGKILL', () => undefined);
      }, 1500);
      forceTimer.unref();
    };
    const onAbort = () => terminate();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('spawn', () => {
      if (signal?.aborted || timedOut) terminate();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > outputLimit) {
        terminate();
        return;
      }
      stdout.push(Buffer.from(chunk));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= 1024 * 1024) return;
      const accepted = Buffer.from(chunk).subarray(0, 1024 * 1024 - stderrBytes);
      stderrBytes += accepted.length;
      stderr.push(accepted);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener('abort', onAbort);
      const result = { code: code ?? -1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
      if (timedOut) reject(new Error('WSL operation timed out'));
      else if (signal?.aborted) reject(new Error('WSL run aborted'));
      else if (inputError) reject(inputError);
      else if (stdoutBytes > outputLimit) reject(new Error('WSL output limit exceeded'));
      else resolve(result);
    });
    child.stdin.once('error', (error) => {
      inputError = error;
    });
    if (input)
      child.stdin.write(input, (error) => {
        if (error) inputError = error;
      });
    else child.stdin.end();
  });
}

export async function bootstrapIsolatedWsl(signal?: AbortSignal): Promise<void> {
  const result = await runWsl(
    ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', BOOTSTRAP_SCRIPT],
    undefined,
    signal,
    180_000,
    16 * 1024,
  );
  if (result.code !== 0)
    throw new Error(`WSL bootstrap failed: ${result.stderr.toString('utf8').trim() || result.stdout.toString('utf8').trim()}`);
}

function u32(size: number): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(size);
  return header;
}

function validateVirtualPath(value: string): void {
  if (!value || Buffer.byteLength(value, 'utf8') > 1024 || value.startsWith('/') || value.endsWith('/') || value.includes('\\')) {
    throw new Error('invalid isolated virtual path');
  }
  for (const part of value.split('/')) {
    if (
      !part ||
      Buffer.byteLength(part, 'utf8') > 255 ||
      part === '.' ||
      part === '..' ||
      part.toLocaleLowerCase('en-US') === '.git' ||
      part.includes(':') ||
      /[. ]$/.test(part) ||
      /[\u0000-\u001f\u007f]/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
      part.normalize('NFC') !== part
    ) {
      throw new Error('invalid isolated virtual path');
    }
  }
}

function parseOutputFiles(value: unknown): BlobEntry[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('invalid isolated WSL output files');
  let total = 0;
  const paths = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('invalid isolated WSL file result');
    const entry = item as Record<string, unknown>;
    if (entry.repoId !== 'main' || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || typeof entry.bytes !== 'string') {
      throw new Error('invalid isolated WSL file result');
    }
    validateVirtualPath(entry.path);
    const key = entry.path.normalize('NFC').toLocaleLowerCase('en-US');
    if (paths.has(key)) throw new Error('colliding isolated WSL outputs');
    paths.add(key);
    const bytes = Buffer.from(entry.bytes, 'base64');
    if (bytes.toString('base64') !== entry.bytes || bytes.length > 16 * 1024 * 1024) throw new Error('invalid isolated WSL output bytes');
    total += bytes.length;
    if (total > 16 * 1024 * 1024) throw new Error('isolated WSL output exceeds limit');
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error('isolated WSL output digest mismatch');
    return { repoId: 'main', path: entry.path, sha256: entry.sha256, bytes: new Uint8Array(bytes) };
  });
}

function validateHostJob(job: Job): void {
  if (job.program.id !== DASH_SYNTAX_REF.id || job.program.digest !== DASH_SYNTAX_REF.digest)
    throw new Error('unregistered isolated program');
  if (!Number.isInteger(job.timeoutMs) || job.timeoutMs < 1 || job.timeoutMs > 120_000) throw new Error('invalid isolated timeout');
  if (!Array.isArray(job.files) || job.files.length > 256) throw new Error('invalid isolated input files');
  let total = 0;
  const seen = new Set<string>();
  for (const file of job.files) {
    if (file.repoId !== 'main' || typeof file.path !== 'string') throw new Error('invalid isolated virtual path');
    validateVirtualPath(file.path);
    const key = file.path.normalize('NFC').toLocaleLowerCase('en-US');
    if (seen.has(key)) throw new Error('colliding isolated path');
    seen.add(key);
    const content = Buffer.from(file.bytes);
    total += content.length;
    if (content.length > 16 * 1024 * 1024 || total > 16 * 1024 * 1024) throw new Error('isolated input exceeds limit');
    if (createHash('sha256').update(content).digest('hex') !== file.sha256) throw new Error('isolated input digest mismatch');
  }
  if (!job.files.some((file) => file.path === 'check.sh')) throw new Error('required check.sh missing');
}

async function run(mode: 'syntax' | 'diagnostics' | 'timeout-probe', job: Job, signal: AbortSignal): Promise<JobResult> {
  validateHostJob(job);
  const worker = await readFile(workerFilePath());
  const workerDigest = createHash('sha256').update(worker).digest('hex');
  if (workerDigest !== WORKER_SHA256) throw new Error(`isolated worker digest mismatch: ${workerDigest}`);
  const serialized = Buffer.from(
    JSON.stringify({
      mode,
      policy: job.policy,
      program: job.program,
      files: job.files.map((file) => ({
        repoId: file.repoId,
        path: file.path,
        sha256: file.sha256,
        bytes: Buffer.from(file.bytes).toString('base64'),
      })),
      timeoutMs: job.timeoutMs,
    }),
  );
  if (worker.length > MAX_WORKER || serialized.length > MAX_FRAME) throw new Error('isolated request exceeds framing limit');
  const payload = Buffer.concat([u32(worker.length), worker, u32(serialized.length), serialized]);
  const result = await runWsl(
    ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', LAUNCHER_SCRIPT, workerDigest],
    payload,
    signal,
    job.timeoutMs + 15_000,
    MAX_FRAME + 4,
  );
  if (result.code !== 0)
    throw new Error(`isolated WSL worker failed: ${result.stderr.toString('utf8').trim() || result.stdout.toString('utf8').trim()}`);
  if (result.stdout.length < 4) throw new Error('isolated WSL worker returned no frame');
  const length = result.stdout.readUInt32BE(0);
  if (length > MAX_FRAME || result.stdout.length !== length + 4) throw new Error('invalid isolated WSL response frame');
  const response = JSON.parse(result.stdout.subarray(4).toString('utf8')) as Record<string, unknown>;
  if ('error' in response) throw new Error(`isolated WSL worker rejected job: ${String(response.error)}`);
  if (
    typeof response.exitCode !== 'number' ||
    !Number.isInteger(response.exitCode) ||
    typeof response.stdout !== 'string' ||
    typeof response.stderr !== 'string' ||
    Buffer.byteLength(response.stdout, 'utf8') > 1024 * 1024 ||
    Buffer.byteLength(response.stderr, 'utf8') > 1024 * 1024 ||
    !Array.isArray(response.files) ||
    response.files.length > 256
  ) {
    throw new Error('invalid isolated WSL result');
  }
  const files = parseOutputFiles(response.files);
  return { exitCode: response.exitCode, stdout: response.stdout, stderr: response.stderr, files };
}

export const runIsolatedProgram: RunJob = (job, signal) => run('syntax', job, signal);

/** Fixed, non-user-callable diagnostic operation used only by the real WSL qualification script. */
export async function runIsolatedWslDiagnostics(policy: Policy, signal: AbortSignal): Promise<JobResult> {
  const job: Job = { policy, program: DASH_SYNTAX_REF, files: [], timeoutMs: 10_000 };
  const worker = await readFile(workerFilePath());
  const workerDigest = createHash('sha256').update(worker).digest('hex');
  if (workerDigest !== WORKER_SHA256) throw new Error('isolated worker digest mismatch');
  const serialized = Buffer.from(
    JSON.stringify({ mode: 'diagnostics', policy, program: job.program, files: [], timeoutMs: job.timeoutMs }),
  );
  const payload = Buffer.concat([u32(worker.length), worker, u32(serialized.length), serialized]);
  const result = await runWsl(
    ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', LAUNCHER_SCRIPT, workerDigest],
    payload,
    signal,
    25_000,
    MAX_FRAME + 4,
  );
  if (result.code !== 0)
    throw new Error(`isolated WSL diagnostic failed: ${result.stderr.toString('utf8').trim() || result.stdout.toString('utf8').trim()}`);
  const length = result.stdout.length >= 4 ? result.stdout.readUInt32BE(0) : -1;
  if (length < 0 || result.stdout.length !== length + 4 || length > MAX_FRAME) throw new Error('invalid isolated WSL diagnostic result');
  const response = JSON.parse(result.stdout.subarray(4).toString('utf8')) as Record<string, unknown>;
  if (response.error) throw new Error(`isolated WSL diagnostic rejected: ${String(response.error)}`);
  if (response.exitCode !== 0 || response.stdout !== 'isolated' || response.stderr !== '')
    throw new Error(`WSL namespace canary failed: ${JSON.stringify(response)}`);
  return {
    exitCode: 0,
    stdout: 'isolated',
    stderr: '',
    files: parseOutputFiles(response.files),
  };
}

/** Fixed CPU loop used by qualification to verify timeout and Linux process-tree cleanup. */
export async function runIsolatedWslTimeoutProbe(policy: Policy, signal: AbortSignal, timeoutMs = 100): Promise<JobResult> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error('invalid timeout probe duration');
  const worker = await readFile(workerFilePath());
  const workerDigest = createHash('sha256').update(worker).digest('hex');
  if (workerDigest !== WORKER_SHA256) throw new Error('isolated worker digest mismatch');
  const serialized = Buffer.from(JSON.stringify({ mode: 'timeout-probe', policy, program: DASH_SYNTAX_REF, files: [], timeoutMs }));
  const payload = Buffer.concat([u32(worker.length), worker, u32(serialized.length), serialized]);
  const result = await runWsl(
    ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', LAUNCHER_SCRIPT, workerDigest],
    payload,
    signal,
    timeoutMs + 15_000,
    MAX_FRAME + 4,
  );
  if (result.code !== 0)
    throw new Error(`isolated WSL timeout probe failed: ${result.stderr.toString('utf8').trim() || result.stdout.toString('utf8').trim()}`);
  const length = result.stdout.length >= 4 ? result.stdout.readUInt32BE(0) : -1;
  if (length < 0 || result.stdout.length !== length + 4 || length > MAX_FRAME) throw new Error('invalid isolated WSL timeout result');
  const response = JSON.parse(result.stdout.subarray(4).toString('utf8')) as Record<string, unknown>;
  if (response.error) throw new Error(`isolated WSL timeout probe rejected: ${String(response.error)}`);
  if (
    typeof response.exitCode !== 'number' ||
    typeof response.stdout !== 'string' ||
    typeof response.stderr !== 'string' ||
    !Array.isArray(response.files)
  ) {
    throw new Error('invalid isolated WSL timeout response');
  }
  return { exitCode: response.exitCode, stdout: response.stdout, stderr: response.stderr, files: [] };
}
