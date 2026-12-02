import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DirectoryMode = 'ancestor' | 'private';
export type DirIdentity = Readonly<{ sid: string; canonicalPath: string; volume: string; fileId: string }>;
export type KnownProfileFolders = Readonly<{ sid: string; profile: string; localAppData: string }>;
export interface WindowsProfileInspector {
  known(): Promise<KnownProfileFolders>;
  check(directory: string, mode: DirectoryMode): Promise<DirIdentity>;
  createProbeRoot(nonce: string, parent: DirIdentity): Promise<DirIdentity>;
}

const SID = /^S-1-(?:\d+-)+\d+$/;
const HEX_ID = /^[A-Fa-f\d]{8,32}$/;
const MAX_OUTPUT = 32768;
const EXECUTABLE = fileURLToPath(new URL('../../dist/native/profile-authority/ProfileAuthority.exe', import.meta.url));

function decodeField(value: string): string {
  if (!/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/.test(value)) throw new Error('PROFILE_INSPECTOR_PROTOCOL');
  const bytes = Buffer.from(value, 'base64');
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!decoded || decoded.includes('\0')) throw new Error('PROFILE_INSPECTOR_PROTOCOL');
  return decoded;
}

async function createInspectorAt(
  executable: string,
  expectedSha256: string,
  childEnvironment: NodeJS.ProcessEnv,
): Promise<WindowsProfileInspector> {
  if (!/^[a-f\d]{64}$/.test(expectedSha256)) {
    throw new Error('PROFILE_INSPECTOR_UNAVAILABLE');
  }
  const digest = createHash('sha256')
    .update(await readFile(executable))
    .digest('hex');
  if (digest !== expectedSha256) throw new Error('PROFILE_INSPECTOR_DIGEST_MISMATCH');

  const request = (line: string) =>
    new Promise<string[]>((resolve, reject) => {
      const child = spawn(executable, [], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...childEnvironment },
      });
      let output = '';
      let stderr = '';
      let tooLarge = false;
      let settled = false;
      const timeout = setTimeout(() => child.kill(), 3000);
      const finish = (error?: Error, fields?: string[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(fields!);
      };
      child.stdout.setEncoding('ascii');
      child.stderr.setEncoding('ascii');
      child.stdout.on('data', (part: string) => {
        output += part;
        if (Buffer.byteLength(output, 'ascii') > MAX_OUTPUT) {
          tooLarge = true;
          child.kill();
        }
      });
      child.stderr.on('data', (part: string) => {
        if (stderr.length < 128) stderr += part;
      });
      child.once('error', () => finish(new Error('PROFILE_INSPECTOR_UNAVAILABLE')));
      child.once('close', (code) => {
        if (tooLarge || code !== 0 || (!output.endsWith('\r\n') && !output.endsWith('\n'))) {
          const fixedCode = /^ERR\t([A-Z0-9_]{1,96})\r?\n?$/.exec(stderr)?.[1];
          return finish(new Error('PROFILE_INSPECTOR_REJECTED' + (fixedCode ? ':' + fixedCode : '')));
        }
        const lines = output.trimEnd().split(/\r?\n/);
        if (lines.length !== 1 || lines[0].startsWith('ERR\t')) return finish(new Error('PROFILE_INSPECTOR_REJECTED'));
        finish(undefined, lines[0].split('\t'));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(line + '\n');
    });

  const inspector: WindowsProfileInspector = {
    async known() {
      const fields = await request('KNOWN1');
      if (fields.length !== 4 || fields[0] !== 'OK1') throw new Error('PROFILE_INSPECTOR_PROTOCOL');
      const [sid, profile, localAppData] = fields.slice(1).map(decodeField);
      if (!SID.test(sid) || !path.win32.isAbsolute(profile) || !path.win32.isAbsolute(localAppData))
        throw new Error('PROFILE_INSPECTOR_PROTOCOL');
      return Object.freeze({ sid, profile, localAppData });
    },
    async check(directory: string, mode: DirectoryMode) {
      if (!path.win32.isAbsolute(directory) || directory.startsWith('\\\\') || (mode !== 'ancestor' && mode !== 'private'))
        throw new Error('PROFILE_PATH_DENIED');
      const fields = await request('CHECK1\t' + mode + '\t' + Buffer.from(directory, 'utf8').toString('base64'));
      if (fields.length !== 5 || fields[0] !== 'OK1') throw new Error('PROFILE_INSPECTOR_PROTOCOL_FIELDS');
      if (!HEX_ID.test(fields[3]) || !HEX_ID.test(fields[4])) throw new Error('PROFILE_INSPECTOR_PROTOCOL_ID');
      const [sid, canonicalPath] = fields.slice(1, 3).map(decodeField);
      if (!SID.test(sid) || !path.win32.isAbsolute(canonicalPath) || canonicalPath.startsWith('\\\\'))
        throw new Error('PROFILE_INSPECTOR_PROTOCOL_PATH');
      return Object.freeze({ sid, canonicalPath, volume: fields[3].toUpperCase(), fileId: fields[4].toUpperCase() });
    },
    async createProbeRoot(nonce, parent) {
      if (!/^[a-f\d]{32}$/.test(nonce)) throw new Error('PROFILE_NONCE_INVALID');
      const folders = await inspector.known();
      if (parent.sid !== folders.sid || !sameWindowsPath(parent.canonicalPath, folders.localAppData))
        throw new Error('PROFILE_PARENT_DENIED');
      const confirmed = await inspector.check(folders.localAppData, 'ancestor');
      if (!sameIdentity(confirmed, parent)) throw new Error('PROFILE_PARENT_IDENTITY_CHANGED');
      const expectedPath = path.win32.join(folders.localAppData, 'PurpleFlow-Probe-' + nonce);
      const fields = await request('CREATEPROBE1\t' + nonce + '\t' + parent.volume + '\t' + parent.fileId);
      if (fields.length !== 5 || fields[0] !== 'OK1') throw new Error('PROFILE_INSPECTOR_PROTOCOL_FIELDS');
      if (!HEX_ID.test(fields[3]) || !HEX_ID.test(fields[4])) throw new Error('PROFILE_INSPECTOR_PROTOCOL_ID');
      const [sid, canonicalPath] = fields.slice(1, 3).map(decodeField);
      const created = Object.freeze({ sid, canonicalPath, volume: fields[3].toUpperCase(), fileId: fields[4].toUpperCase() });
      if (created.sid !== folders.sid || !sameWindowsPath(created.canonicalPath, expectedPath))
        throw new Error('PROFILE_CREATED_PATH_MISMATCH');
      const rechecked = await inspector.check(expectedPath, 'private');
      if (!sameIdentity(rechecked, created)) throw new Error('PROFILE_CREATED_IDENTITY_CHANGED');
      return created;
    },
  };
  return Object.freeze(inspector);
}

function sameWindowsPath(a: string, b: string): boolean {
  return (
    path.win32
      .resolve(a)
      .replace(/[\\/]+$/, '')
      .toLowerCase() ===
    path.win32
      .resolve(b)
      .replace(/[\\/]+$/, '')
      .toLowerCase()
  );
}
function sameIdentity(a: DirIdentity, b: DirIdentity): boolean {
  return a.sid === b.sid && sameWindowsPath(a.canonicalPath, b.canonicalPath) && a.volume === b.volume && a.fileId === b.fileId;
}

/** Construct a read-only inspector from a Core-pinned resource digest; no executable path is caller-selected. */
export async function createWindowsProfileInspector(expectedSha256: string): Promise<WindowsProfileInspector> {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('PROFILE_INSPECTOR_UNAVAILABLE');
  return createInspectorAt(EXECUTABLE, expectedSha256, { SystemRoot: process.env.SystemRoot });
}

/** Test-only factory for a separately compiled helper with a synthetic Known Folder boundary. */
export async function createWindowsProfileInspectorForTests(
  executable: string,
  expectedSha256: string,
  syntheticLocalAppData: string,
): Promise<WindowsProfileInspector> {
  return createInspectorAt(executable, expectedSha256, {
    SystemRoot: process.env.SystemRoot,
    PROFILE_AUTHORITY_FIXTURE_LOCALAPPDATA: syntheticLocalAppData,
  });
}
