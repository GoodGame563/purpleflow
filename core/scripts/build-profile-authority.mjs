import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('PROFILE_AUTHORITY_BUILD_REQUIRES_WIN32_X64');
const compiler = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const source = path.join(coreDir, 'native', 'profile-authority', 'ProfileAuthority.cs');
const outputDir = path.join(coreDir, 'dist', 'native', 'profile-authority');
const output = path.join(outputDir, 'ProfileAuthority.exe');
const manifestPath = path.join(outputDir, 'manifest.json');
await mkdir(outputDir, { recursive: true });
try {
  const previous = JSON.parse(await readFile(manifestPath, 'utf8'));
  const oldDigest = createHash('sha256')
    .update(await readFile(output))
    .digest('hex');
  if ((previous.protocol !== 1 && previous.protocol !== 2) || previous.exe !== 'ProfileAuthority.exe' || previous.sha256 !== oldDigest) {
    throw new Error('PROFILE_AUTHORITY_EXISTING_OUTPUT_NOT_OWNED');
  }
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
const tempOutput = path.join(outputDir, 'ProfileAuthority-' + randomUUID() + '.exe');
try {
  await execFileAsync(compiler, ['/nologo', '/noconfig', '/target:exe', '/platform:x64', '/optimize+', '/out:' + tempOutput, source], {
    cwd: coreDir,
    windowsHide: true,
    shell: false,
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : '' },
  });
} catch (error) {
  await unlink(tempOutput).catch(() => {});
  throw error;
}
const sha256 = createHash('sha256')
  .update(await readFile(tempOutput))
  .digest('hex');
await rename(tempOutput, output);
const tempManifest = path.join(outputDir, 'manifest-' + randomUUID() + '.json');
await writeFile(tempManifest, JSON.stringify({ protocol: 2, exe: 'ProfileAuthority.exe', sha256 }) + '\n', { flag: 'wx', mode: 0o600 });
await rename(tempManifest, manifestPath);
console.log('PROFILE_AUTHORITY_BUILT', sha256);
