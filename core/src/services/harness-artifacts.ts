import fs from 'node:fs';
import path from 'node:path';
import type { HarnessRun } from '../model/harness.js';
import { indexHarnessExecutions } from './harness-execution-ref.js';

const contains = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
};
function localPath(value: string, absolute: boolean): void {
  if (
    typeof value !== 'string' ||
    !value ||
    /[\u0000-\u001f]/u.test(value) ||
    /^[a-z][a-z\d+.-]*:\/\//i.test(value) ||
    value.startsWith('\\\\') ||
    value.startsWith('//') ||
    value.startsWith('\\??\\') ||
    (absolute && !path.isAbsolute(value))
  )
    throw new Error('Artifact is not a local file');
  if (process.platform === 'win32') {
    // Reject UNC/device/drive-relative/root-relative syntax and alternate data streams before any filesystem call.
    if (/^[\\/]/.test(value) || /^[a-z]:(?![\\/])/i.test(value)) throw new Error('Artifact is not a local file');
    const components = value
      .replace(/^[a-z]:[\\/]/i, '')
      .split(/[\\/]/)
      .filter(Boolean);
    if (
      components.some(
        (component) =>
          component.includes(':') ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(component) ||
          (component !== '.' && component !== '..' && /[. ]$/.test(component)),
      )
    )
      throw new Error('Artifact is not a local file');
  } else if (value.startsWith('\\') || /^[a-z]:/i.test(value)) throw new Error('Artifact is not a local file');
}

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
  const references = indexHarnessExecutions(run);
  const rows = attempts.flatMap((attempt) => attempt.stages.filter((_row, index) => references.get(cycle, index) === executionId));
  if (attempts.length !== 1 || rows.length !== 1) throw new Error('Artifact attempt is missing or ambiguous');
  const artifact = rows[0].artifacts[artifactIndex];
  localPath(artifact, false);
  localPath(run.projectPath, true);
  for (const root of authorizedRoots) localPath(root, true);
  const lexicalRoots = authorizedRoots.map((root) => path.resolve(root));
  const lexicalTarget = path.resolve(run.projectPath, artifact);
  if (!lexicalRoots.some((root) => contains(root, lexicalTarget))) throw new Error('Artifact is outside the authorized project/snapshot');
  // Only lexically admitted local paths reach realpath; retain physical protection against local junction escapes.
  const roots = lexicalRoots.map((root) => fs.realpathSync.native(root));
  const target = fs.realpathSync.native(lexicalTarget);
  if (!roots.some((root) => contains(root, target))) throw new Error('Artifact is outside the authorized project/snapshot');
  if (!fs.statSync(target).isFile()) throw new Error('Artifact file is unavailable');
  return target;
}
