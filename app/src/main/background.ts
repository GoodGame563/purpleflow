import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import type { BackgroundLoginStatus } from '../shared/background';
import { backgroundLoginArgs } from './profile-args';

export interface LoginItemPort {
  get(options: { path: string; args: string[] }): {
    openAtLogin: boolean;
    executableWillLaunchAtLogin: boolean;
    launchItems: { path: string; args: string[]; scope: 'user' | 'machine'; enabled: boolean }[];
  };
  set(options: { openAtLogin: boolean; enabled: boolean; path: string; args: string[] }): void;
}

export function nativeBackgroundEnabled(platform: NodeJS.Platform, hidden: boolean, packaged: boolean, testOptIn: boolean): boolean {
  return platform === 'win32' && (!hidden || (!packaged && testOptIn));
}

export function qaOffscreenRenderingEnabled(hidden: boolean, packaged: boolean, testOptIn: boolean): boolean {
  return hidden && !packaged && testOptIn;
}

/** Reads the exact current-user EXE/args, including Windows startup approval. Never registers on startup. */
export function backgroundLogin(platform: NodeJS.Platform, packaged: boolean, executable: string, port: LoginItemPort, profile: string) {
  const loginArgs = backgroundLoginArgs(profile, platform);
  const supported = platform === 'win32' && packaged;
  const status = (): BackgroundLoginStatus => {
    const result: BackgroundLoginStatus = { supported, enabled: false, executable, args: [...loginArgs], error: null };
    if (!supported) return result;
    try {
      const actual = port.get({ path: executable, args: [...loginArgs] });
      result.enabled =
        actual.openAtLogin &&
        actual.executableWillLaunchAtLogin &&
        actual.launchItems.some(
          (item) =>
            item.scope === 'user' &&
            item.enabled &&
            path.win32.normalize(item.path).toLowerCase() === path.win32.normalize(executable).toLowerCase() &&
            item.args.length === loginArgs.length &&
            item.args.every((arg, index) => arg === loginArgs[index]),
        );
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }
    return result;
  };
  return {
    status,
    set(enabled: boolean): BackgroundLoginStatus {
      if (typeof enabled !== 'boolean') throw new TypeError('Expected an explicit autostart choice');
      if (!supported) return { ...status(), error: 'Автозапуск доступен в установленном Harness для Windows' };
      try {
        port.set({ openAtLogin: enabled, enabled, path: executable, args: [...loginArgs] });
        const actual = status();
        if (!actual.error && actual.enabled !== enabled) actual.error = 'Windows не подтвердила выбранное состояние автозапуска';
        return actual;
      } catch (error) {
        return { ...status(), error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/** A stable private profile identity; malformed existing metadata is never silently replaced. */
export function backgroundProfileId(userData: string): string {
  const file = path.join(userData, 'background-profile-id');
  fs.mkdirSync(userData, { recursive: true });
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, randomUUID() + '\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const id = fs.readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    throw new Error('Invalid private background profile identity');
  return id;
}

/** expectedSha256 is bundled at build time, never derived from this runtime file. */
export function trustedBackgroundOwner(executable: string, expectedSha256: string | null): { exe: string; sha256: string } {
  if (!expectedSha256 || !/^[0-9a-f]{64}$/i.test(expectedSha256)) throw new Error('OWNER_UNAVAILABLE: trusted build identity is missing');
  const actual = createHash('sha256').update(fs.readFileSync(executable)).digest('hex');
  if (actual !== expectedSha256.toLowerCase()) throw new Error('OWNER_UNAVAILABLE: packaged helper digest mismatch');
  return { exe: executable, sha256: expectedSha256.toLowerCase() };
}
