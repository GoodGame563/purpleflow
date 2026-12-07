import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Kernel } from '../kernel.js';
import type { RunFile } from '../model/run.js';
import type { AdapterManifest } from '../model/adapters.js';
import type { JobSourcePackageCheck } from '../model/job-search-source-run.js';
import { parseManifest } from '../adapters/manifest.js';
import { assignedPackageDirectory } from './job-source-package-check.js';
import { hashJobValue } from './job-search-documents.js';
import { which } from '../env.js';

export interface CommittedSourcePackage {
  gitSha: string;
  directory: string;
  manifest: AdapterManifest;
  files: readonly Readonly<{ path: string; bytes: Uint8Array }>[];
  check: JobSourcePackageCheck;
  evidenceHash: string;
}
/** Shared observation of the exact passed test input and immutable committed bytes.
 * This is not semantic package validation, task completion, registration, trust or operation permission. */
export async function readCommittedSourcePackage(
  kernel: Kernel,
  input: RunFile,
  assertCurrent: () => void,
): Promise<CommittedSourcePackage | null> {
  try {
    const run = structuredClone(input);
    if (!run.sourcePackage || run.mode !== 'task' || run.workspace !== 'worktree' || !path.isAbsolute(run.projectPath)) return null;
    const directory = assignedPackageDirectory(run.sourcePackage),
      sha = run.commit;
    const latest = run.tests.at(-1),
      checked = latest?.checks?.find(
        (check) => check.kind === 'test' && check.command === run.testCommand && check.passed && check.exitCode === 0 && !check.timedOut,
      );
    const proof = checked?.sourcePackage;
    if (
      !sha ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
      sha === run.baseCommit ||
      run.testCommand !== `node --test ${directory}/source.test.cjs` ||
      !latest?.passed ||
      latest.exitCode !== 0 ||
      latest.timedOut ||
      !proof ||
      proof.version !== 1 ||
      proof.directory !== directory
    )
      return null;
    const admit = () => {
      const result = assertCurrent() as unknown;
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        throw Error('unavailable');
      }
    };
    const git = kernel.opts.getSettings().toolPaths.git || which('git', kernel.opts.env);
    if (!git) return null;
    const read = async (args: string[], maxBytes: number): Promise<Buffer> => {
      admit();
      // Same existing Git binary/flags; Buffer output preserves binary files and UTF-8 BOMs exactly.
      const bytes = await new Promise<Buffer>((resolve, reject) => {
        const child = execFile(
          git,
          ['--no-replace-objects', '--no-optional-locks', '-C', run.projectPath, ...args],
          {
            cwd: run.projectPath,
            env: { ...kernel.opts.env, GIT_OPTIONAL_LOCKS: '0' },
            windowsHide: true,
            timeout: 10000,
            maxBuffer: maxBytes,
            encoding: 'buffer',
          },
          (error, stdout) => {
            if (error || child.exitCode !== 0 || child.signalCode !== null || !Buffer.isBuffer(stdout)) reject(Error('unavailable'));
            else resolve(stdout);
          },
        );
      });
      admit();
      return bytes;
    };
    admit();
    const manifestBytes = await read(['show', `${sha}:${directory}/adapter.json`], 256 * 1024);
    const manifest = parseManifest(manifestBytes);
    const descriptor = run.sourcePackage.version === 1 ? 'job-source.json' : 'site-automation.json';
    if (!manifest.files.includes(descriptor)) return null;
    const paths = [...new Set([...manifest.files, 'adapter.json', 'source.test.cjs'])].sort();
    if (paths.length > 4096 || hashJobValue(paths) !== hashJobValue(proof.files.map((file) => file.path).sort())) return null;
    const tree = new TextDecoder('utf-8', { fatal: true }).decode(
      await read(['ls-tree', '-r', '-z', sha, '--', `:(literal)${directory}`], 1024 * 1024),
    );
    const entries = tree
      .split('\0')
      .filter(Boolean)
      .map((line) => /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/.exec(line));
    const tracked = new Map(entries.map((row) => (row ? [row[3], row[2]] : ['', ''])));
    if (run.sourcePackage.version === 2) {
      // The site checker requires the entire package subtree. Never hide an extra tracked
      // file, symlink or gitlink by projecting only the manifest's declared paths.
      const expected = new Set(paths.map((relative) => `${directory}/${relative}`));
      if (entries.length !== expected.size || entries.some((row) => !row || !expected.has(row[3])) || tracked.size !== expected.size)
        return null;
    }
    const files: { path: string; bytes: Uint8Array }[] = [];
    let total = 0;
    for (const relative of paths) {
      const checkedFile = proof.files.filter((file) => file.path === relative);
      const oid = tracked.get(`${directory}/${relative}`);
      if (checkedFile.length !== 1 || !oid || oid !== (oid.length === 40 ? checkedFile[0].blobSha1 : checkedFile[0].blobSha256))
        return null;
      const bytes = relative === 'adapter.json' ? manifestBytes : await read(['show', `${sha}:${directory}/${relative}`], 64 * 1024 * 1024);
      total += bytes.length;
      if (total > 64 * 1024 * 1024) return null;
      const header = Buffer.from(`blob ${bytes.length}\0`);
      if (
        createHash(oid.length === 40 ? 'sha1' : 'sha256')
          .update(header)
          .update(bytes)
          .digest('hex') !== oid
      )
        return null;
      files.push(Object.freeze({ path: relative, bytes }));
    }
    admit();
    const check = {
      version: 1 as const,
      directory,
      files: proof.files.map(({ path, blobSha1, blobSha256 }) => ({ path, blobSha1, blobSha256 })),
    };
    return {
      gitSha: sha,
      directory,
      manifest,
      files: Object.freeze(files),
      check,
      evidenceHash: hashJobValue({
        version: 1,
        runId: run.id,
        identity: run.sourcePackage,
        projectPath: run.projectPath,
        testCommand: run.testCommand,
        testsIndex: run.tests.length - 1,
        checkIndex: latest.checks!.indexOf(checked!),
        gitSha: sha,
        directory,
        check,
      }),
    };
  } catch {
    return null;
  }
}
