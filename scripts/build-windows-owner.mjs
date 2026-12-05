import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('Skipping Windows x64 process owner build on this platform.');
  process.exit(0);
}

const compiler = resolve(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const source = resolve(root, 'core/native/windows/ProcessOwner.cs');
const output = resolve(root, 'app/native-bin/win32-x64/ProcessOwner.exe');
mkdirSync(dirname(output), { recursive: true });
const result = spawnSync(
  compiler,
  ['/nologo', '/platform:x64', '/target:exe', '/optimize+', '/reference:System.Web.Extensions.dll', `/out:${output}`, source],
  { cwd: root, windowsHide: true, shell: false, encoding: 'utf8' },
);
if (result.error) throw new Error(`Windows process owner compiler unavailable: ${result.error.message}`);
if (result.status !== 0) {
  const detail = (result.stdout || result.stderr || '').trim();
  throw new Error(`Windows process owner build failed${detail ? `:\n${detail}` : ''}`);
}
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
// Build-time provenance; the expected digest is embedded into main, not trusted from runtime resources.
writeFileSync(
  resolve(dirname(output), 'build.json'),
  JSON.stringify({
    schema: 1,
    exe: 'ProcessOwner.exe',
    sha256: sha256(output),
    sourceSha256: sha256(source),
    buildScriptSha256: sha256(fileURLToPath(import.meta.url)),
  }) + '\n',
);
console.log(`Built ${output}`);
