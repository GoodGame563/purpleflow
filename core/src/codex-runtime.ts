import fs from 'node:fs';
import path from 'node:path';
import type { ToolInfo } from './types.js';

const MAX_DESKTOP_ENTRIES = 32;

/** Only direct install directories under the known Windows desktop bundle root are considered. */
function desktopCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [];
  const localKey = Object.keys(env).find((key) => key.toUpperCase() === 'LOCALAPPDATA');
  const local = localKey && env[localKey];
  if (!local || !path.isAbsolute(local)) return [];
  let directory: fs.Dir | undefined;
  const candidates: string[] = [];
  try {
    const root = path.join(local, 'OpenAI', 'Codex', 'bin');
    directory = fs.opendirSync(root);
    for (let count = 0; count < MAX_DESKTOP_ENTRIES; count++) {
      const entry = directory.readSync();
      if (!entry) break;
      if (!entry.isDirectory() || !/^[a-f\d]{8,64}$/i.test(entry.name)) continue;
      const file = path.join(root, entry.name, 'codex.exe');
      try {
        if (fs.lstatSync(file).isFile()) candidates.push(file);
      } catch {
        // A desktop update may remove an old bundle during discovery.
      }
    }
  } catch {
    // The desktop app is optional; absent or unreadable bundles do not affect the PATH CLI.
  } finally {
    directory?.closeSync();
  }
  return candidates.sort();
}

interface Version {
  numbers: number[];
  prerelease: string[];
}

function versionOf(text: string | null): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([a-z\d-]+(?:\.[a-z\d-]+)*))?(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i.exec(text ?? '');
  if (!match) return null;
  const numbers = match.slice(1, 4).map(Number);
  if (!numbers.every(Number.isSafeInteger)) return null;
  return { numbers, prerelease: match[4]?.split('.') ?? [] };
}

function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
  if (!a.prerelease.length || !b.prerelease.length) return Number(!a.prerelease.length) - Number(!b.prerelease.length);
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === right) continue;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return Number(left) - Number(right);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

/** A manual override is authoritative. Automatic choices use successful version probes, preserving PATH on ties. */
export async function detectCodexRuntime(
  options: { env: NodeJS.ProcessEnv; pathCandidate: string | null; manual?: string; platform?: NodeJS.Platform },
  probe: (file: string) => Promise<ToolInfo>,
): Promise<ToolInfo> {
  const manual = options.manual?.trim();
  if (manual) {
    if (!fs.existsSync(manual)) return { name: 'codex', path: manual, version: null, error: 'Файл не существует' };
    return probe(manual);
  }
  const candidates = desktopCandidates(options.env, options.platform ?? process.platform);
  const files = [...new Set([...(options.pathCandidate ? [options.pathCandidate] : []), ...candidates])];
  const results = await Promise.all(files.map(probe));
  const pathResult = options.pathCandidate ? results.find((info) => info.path === options.pathCandidate) : undefined;
  let selected = pathResult && !pathResult.error ? pathResult : undefined;
  for (const info of results) {
    if (info.error) continue;
    const version = versionOf(info.version);
    if (!version) continue;
    const current = versionOf(selected?.version ?? null);
    if (!selected || !current || compareVersions(version, current) > 0) selected = info;
  }
  return (
    selected ??
    pathResult ??
    (results[0]
      ? { ...results[0], error: results[0].error ?? 'Не удалось определить версию Codex CLI' }
      : { name: 'codex', path: null, version: null, error: 'Не найден в PATH или установленном desktop-приложении Codex' })
  );
}
