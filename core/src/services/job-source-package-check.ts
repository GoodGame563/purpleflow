import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { RunFile } from '../model/run.js';
import type { JobSourceRef } from '../model/job-search-source-workspace.js';
import type { JobSourcePackageCheck } from '../model/job-search-source-run.js';
import type { SourcePackageRunIdentity } from '../model/source-package-run.js';
import { hashSiteTaskValue } from '../sites/automation-task-plan.js';
import { parseSourcePackageRunIdentity } from './job-source-run.js';
import { parseManifest } from '../adapters/manifest.js';
import { hashJobValue } from './job-search-documents.js';

export const sourcePackageDirectory = (source: JobSourceRef) => `integrations/source-${hashJobValue(source).slice(0, 20)}`;
export function assignedPackageDirectory(identity: SourcePackageRunIdentity): string {
  const parsed = parseSourcePackageRunIdentity(identity);
  return parsed.version === 1
    ? sourcePackageDirectory(parsed.source)
    : `integrations/site-${hashSiteTaskValue([parsed.projectId, parsed.automationId]).slice(0, 24)}`;
}
/** Read-only observation of the exact test inputs. Missing/unsafe/changed inputs cannot certify readiness. */
export function captureSourcePackageCheck(run: RunFile, command: string): JobSourcePackageCheck | null {
  if (!run.sourcePackage) return null;
  let directory: string;
  try {
    directory = assignedPackageDirectory(run.sourcePackage);
  } catch {
    return null;
  }
  if (command !== `node --test ${directory}/source.test.cjs`) return null;
  let total = 0;
  const read = (relative: string): Buffer => {
    const file = path.resolve(run.worktreePath, directory, relative);
    const physical = fs.realpathSync.native(file);
    const same = process.platform === 'win32' ? physical.toLowerCase() === file.toLowerCase() : physical === file;
    const before = fs.lstatSync(file);
    if (!same || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 64 * 1024 * 1024) throw Error('unsafe');
    const fd = fs.openSync(file, 'r');
    try {
      const opened = fs.fstatSync(fd),
        chunks: Buffer[] = [];
      let size = 0;
      while (true) {
        const chunk = Buffer.allocUnsafe(64 * 1024),
          count = fs.readSync(fd, chunk);
        if (!count) break;
        size += count;
        if (total + size > 64 * 1024 * 1024) throw Error('limit');
        chunks.push(chunk.subarray(0, count));
      }
      const bytes = Buffer.concat(chunks, size),
        after = fs.lstatSync(file);
      if (
        [opened, after].some(
          (stat) =>
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.dev !== before.dev ||
            stat.ino !== before.ino ||
            stat.size !== before.size ||
            stat.mtimeMs !== before.mtimeMs,
        ) ||
        bytes.length !== before.size
      )
        throw Error('changed');
      total += bytes.length;
      if (total > 64 * 1024 * 1024) throw Error('limit');
      return bytes;
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    const manifestBytes = read('adapter.json'),
      manifest = parseManifest(manifestBytes);
    const descriptor = run.sourcePackage.version === 1 ? 'job-source.json' : 'site-automation.json';
    const paths = [...new Set(['adapter.json', descriptor, 'source.test.cjs', ...manifest.files])].sort();
    const files = paths.map((relative) => {
      const bytes = relative === 'adapter.json' ? manifestBytes : read(relative);
      const header = Buffer.from(`blob ${bytes.length}\0`);
      return {
        path: relative,
        blobSha1: createHash('sha1').update(header).update(bytes).digest('hex'),
        blobSha256: createHash('sha256').update(header).update(bytes).digest('hex'),
      };
    });
    return { version: 1, directory, files };
  } catch {
    return null;
  }
}
