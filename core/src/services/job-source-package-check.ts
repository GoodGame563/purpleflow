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
function siteTree(root: string, paths: readonly string[]): string {
  const expected = new Set(paths),
    directories = new Set(['']),
    entries: { path: string; type: string; dev: number; ino: number; size: number; mtime: number; ctime: number }[] = [];
  for (const relative of paths) {
    const parts = relative.split('/');
    if (parts.length > 64) throw Error('limit');
    for (let count = 1; count < parts.length; count++) directories.add(parts.slice(0, count).join('/'));
  }
  const pending = [''];
  let files = 0;
  while (pending.length) {
    const relative = pending.pop()!,
      absolute = path.resolve(root, relative),
      physical = fs.realpathSync.native(absolute),
      stat = fs.lstatSync(absolute);
    if (
      (process.platform === 'win32' ? physical.toLowerCase() !== absolute.toLowerCase() : physical !== absolute) ||
      stat.isSymbolicLink() ||
      entries.length >= 4096
    )
      throw Error('unsafe');
    if (stat.isDirectory()) {
      if (!directories.has(relative)) throw Error('extra');
      const directory = fs.opendirSync(absolute);
      try {
        let entry: fs.Dirent | null;
        while ((entry = directory.readSync())) {
          if (pending.length + entries.length >= 4096) throw Error('limit');
          pending.push(relative ? `${relative}/${entry.name}` : entry.name);
        }
      } finally {
        directory.closeSync();
      }
    } else if (stat.isFile() && stat.nlink === 1 && expected.has(relative)) files++;
    else throw Error('extra');
    entries.push({
      path: relative,
      type: stat.isDirectory() ? 'directory' : 'file',
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtime: stat.mtimeMs,
      ctime: stat.ctimeMs,
    });
  }
  if (files !== expected.size) throw Error('missing');
  return hashJobValue(entries.sort((a, b) => a.path.localeCompare(b.path)));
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
    const root = path.resolve(run.worktreePath, directory),
      tree = run.sourcePackage.version === 2 ? siteTree(root, paths) : null;
    const files = paths.map((relative) => {
      const bytes = relative === 'adapter.json' ? manifestBytes : read(relative);
      const header = Buffer.from(`blob ${bytes.length}\0`);
      return {
        path: relative,
        blobSha1: createHash('sha1').update(header).update(bytes).digest('hex'),
        blobSha256: createHash('sha256').update(header).update(bytes).digest('hex'),
      };
    });
    if (tree !== null && siteTree(root, paths) !== tree) return null;
    return { version: 1, directory, files };
  } catch {
    return null;
  }
}
