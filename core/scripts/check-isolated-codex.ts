import type { IssuedProfileWriter } from '../src/isolated/profile-authority.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Core must provide the trusted layout service; no renderer or CLI argument can choose a profile path. */
export function createCodexDiagnosticProfile(
  coreProfileIssuer: Readonly<{ openProbeProfile(): Promise<IssuedProfileWriter> }>,
): Promise<IssuedProfileWriter> {
  return coreProfileIssuer.openProbeProfile();
}

/** Running this file directly intentionally performs no diagnostics until Core supplies trusted services. */
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  throw new Error('Codex diagnostics require the Core trusted profile service');
}
