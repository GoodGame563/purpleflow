import fs from 'node:fs';
import path from 'node:path';
import type { HarnessRun } from '../model/harness.js';

/** Host-only navigation. Roots come from verified project/snapshot authority, never the renderer. */
export function resolveHarnessArtifact(
  run: HarnessRun,
  cycle: number,
  executionId: string,
  artifactIndex: number,
  authorizedRoots: readonly string[],
): string {
  if (!Number.isSafeInteger(cycle) || !Number.isSafeInteger(artifactIndex) || artifactIndex < 0 || !executionId)
    throw new Error('Invalid artifact reference');
  const attempts = run.attempts.filter((attempt) => attempt.cycle === cycle);
  const rows = attempts.flatMap((attempt) => attempt.stages).filter((row) => row.executionId === executionId);
  if (attempts.length !== 1 || rows.length !== 1) throw new Error('Artifact attempt is missing or ambiguous');
  const artifact = rows[0].artifacts[artifactIndex];
  if (typeof artifact !== 'string' || !artifact || /[\u0000-\u001f]/u.test(artifact) || /^[a-z][a-z\d+.-]*:\/\//i.test(artifact))
    throw new Error('Artifact is not a local file');
  const roots = authorizedRoots.map((root) => fs.realpathSync.native(root));
  const target = fs.realpathSync.native(path.resolve(run.projectPath, artifact));
  if (
    !roots.some((root) => {
      const relative = path.relative(root, target);
      return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
    })
  )
    throw new Error('Artifact is outside the authorized project/snapshot');
  if (!fs.statSync(target).isFile()) throw new Error('Artifact file is unavailable');
  return target;
}
