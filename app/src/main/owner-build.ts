import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Used only by the build config. Runtime may not nominate its own expected binary hash. */
export function readOwnerBuildIdentity(repositoryRoot: string): string | null {
  const dir = path.join(repositoryRoot, 'app', 'native-bin', 'win32-x64');
  const manifestPath = path.join(dir, 'build.json');
  if (!fs.existsSync(manifestPath)) return null;
  const manifest: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid ProcessOwner build manifest');
  const value = manifest as Record<string, unknown>;
  const hash = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (
    value.schema !== 1 ||
    value.exe !== 'ProcessOwner.exe' ||
    typeof value.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    value.sourceSha256 !== hash(path.join(repositoryRoot, 'core/native/windows/ProcessOwner.cs')) ||
    value.buildScriptSha256 !== hash(path.join(repositoryRoot, 'scripts/build-windows-owner.mjs')) ||
    value.sha256 !== hash(path.join(dir, 'ProcessOwner.exe'))
  )
    throw new Error('ProcessOwner build inputs do not match the manifest');
  return value.sha256;
}
