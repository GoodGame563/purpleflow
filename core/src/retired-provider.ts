import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoreSettings } from './types.js';

/** Retired service hosts are retained only to quarantine old profiles, never as destinations. */
const RETIRED_HOSTS = ['purpleschool.ru', 'purplecode.ru'];

export function retiredEndpoint(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/\.$/, '');
    return RETIRED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

export function explicitProxyUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || retiredEndpoint(url.href)) return '';
    return value.trim();
  } catch {
    return '';
  }
}

/** No default endpoints. A rejected address quarantines its key as well as both endpoint variants. */
export function personalProxy(proxy: CoreSettings['proxy'] | undefined): CoreSettings['proxy'] {
  const empty = { baseUrl: '', codexBaseUrl: '', apiKey: '' };
  if (!proxy || typeof proxy.apiKey !== 'string' || !proxy.apiKey || proxy.apiKey.startsWith('ppk_')) return empty;
  const baseUrl = explicitProxyUrl(proxy.baseUrl);
  const codexBaseUrl = explicitProxyUrl(proxy.codexBaseUrl);
  if ((!baseUrl && !codexBaseUrl) || (proxy.baseUrl && !baseUrl) || (proxy.codexBaseUrl && !codexBaseUrl)) return empty;
  return { baseUrl, codexBaseUrl, apiKey: proxy.apiKey };
}

/** Remove old account/media secrets and endpoint-bound credentials inherited from the login shell. */
export function personalEnv(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input };
  for (const name of Object.keys(env)) {
    if (
      /^PURPLEFLOW_(ACCOUNT|API_URL|PROXY_URL|CODEX_PROXY_URL|MEDIA_KEY|MEDIA_MCP_URL|OPENAI_API_KEY|ERROR_REPORTS|USAGE_EVENTS)(_|$)/i.test(
        name,
      )
    )
      delete env[name];
  }
  const groups = [
    ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_API_KEY'],
    ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'],
  ];
  for (const group of groups) {
    const names = Object.keys(env).filter((name) => group.includes(name.toUpperCase()));
    if (names.some((name) => env[name] && (retiredEndpoint(env[name]!) || env[name]!.startsWith('ppk_'))))
      for (const name of names) delete env[name];
  }
  return env;
}

/** Inspect endpoint declarations (including TOML profiles) without parsing or exposing stored secrets. */
export function retiredConfigError(
  agent: 'claude' | 'codex' | 'opencode' | 'agy',
  options: { env: NodeJS.ProcessEnv; cwd: string },
): string | undefined {
  const env = options.env;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const userFiles: Record<typeof agent, string[]> = {
    claude: [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'), path.join(home, '.claude.json')],
    codex: [path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml')],
    opencode: [
      ...new Set([path.join(xdg, 'opencode'), ...(env.OPENCODE_CONFIG_DIR ? [path.resolve(options.cwd, env.OPENCODE_CONFIG_DIR)] : [])]),
    ].flatMap((dir) => ['opencode.json', 'opencode.jsonc'].map((name) => path.join(dir, name))),
    agy: [
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      path.join(home, '.gemini', 'settings.json'),
      path.join(xdg, 'antigravity', 'settings.json'),
      path.join(xdg, 'antigravity-cli', 'settings.json'),
    ],
  };
  if (agent === 'opencode' && env.OPENCODE_CONFIG) userFiles.opencode.push(path.resolve(options.cwd, env.OPENCODE_CONFIG));
  const projectFiles: Record<typeof agent, string[]> = {
    claude: ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'],
    codex: ['.codex/config.toml'],
    opencode: ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'],
    agy: ['.gemini/settings.json'],
  };
  const files = new Set(userFiles[agent]);
  let current = path.resolve(options.cwd);
  // CLI project discovery can include parent directories; bound depth and file size.
  for (let depth = 0; depth < 64; depth++) {
    for (const name of projectFiles[agent]) files.add(path.join(current, name));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const sources: [string, string][] = [];
  if (agent === 'opencode' && env.OPENCODE_CONFIG_CONTENT) sources.push(['OPENCODE_CONFIG_CONTENT', env.OPENCODE_CONFIG_CONTENT]);
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024)
        return `${agent}: конфигурация недоступна для проверки: ${file}. Проверьте её перед запуском.`;
      sources.push([file, fs.readFileSync(file, 'utf8')]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        return `${agent}: не удалось проверить конфигурацию: ${file}. Проверьте доступ к файлу.`;
    }
  }
  for (const [source, text] of sources) {
    if (retiredReference(text))
      return `${agent}: в конфигурации ${source} указан отключённый сервис или его ключ. Удалите его адрес и связанный ключ либо настройте собственного провайдера. Harness не изменяет конфиги CLI.`;
  }
  return undefined;
}

/** Recognize endpoint references and legacy key material in CLI/MCP configs, without disclosing either. */
export function retiredReference(text: string): boolean {
  const urls = text.replaceAll('\\/', '/').match(/https?:\/\/[^\s"'<>\\]+/gi) ?? [];
  return urls.some(retiredEndpoint) || /\bppk_[A-Za-z0-9_-]+/.test(text);
}
