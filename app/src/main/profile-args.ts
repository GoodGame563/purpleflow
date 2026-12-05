import path from 'node:path';

const PREFIX = '--background-profile=';
export function canonicalBackgroundProfile(value: string, platform = process.platform): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (!value || value.includes('\0') || !paths.isAbsolute(value) || paths.resolve(value) !== value)
    throw new Error('Invalid --background-profile: expected one canonical absolute path');
  return value;
}

/** Validate all explicit flags before choosing a profile; never fall back after invalid input. */
export function startupProfile(argv: readonly string[], explicitEnv?: string, platform = process.platform): string | null {
  const flags = argv.filter((arg) => arg === '--background-profile' || arg.startsWith(PREFIX));
  if (flags.length > 1 || (flags.length && (!argv.includes('--background') || !flags[0].startsWith(PREFIX))))
    throw new Error('Invalid --background-profile: requires --background and exactly one value');
  const selected = flags.length ? canonicalBackgroundProfile(flags[0].slice(PREFIX.length), platform) : null;
  return explicitEnv ? path.resolve(explicitEnv) : selected;
}

export function backgroundLoginArgs(profile: string, platform = process.platform): string[] {
  return ['--background', PREFIX + canonicalBackgroundProfile(profile, platform)];
}
