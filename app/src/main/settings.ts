import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { enabledAgents, type AgentKind, type CoreSettings, type Efforts, type Role } from '@purpleflow/core';
import type { PublicSettings, SettingsPatch } from '../shared/ipc';
import { DEFAULT_THEME, themeOf, type WindowTheme } from '../shared/themes';
import { cleanStoredProxy, patchStoredProxy } from './proxy-policy';

interface StoredSettings {
  toolPaths: CoreSettings['toolPaths'];
  /** enabled: false — ключ сохранён, но агенты работают по своим подпискам. */
  proxy: { baseUrl: string; codexBaseUrl: string; apiKeyEnc: string; enabled: boolean };
  /** Legacy field; always disabled. */
  media: { enabled: boolean };
  models: CoreSettings['models'];
  /** Уровень рассуждений по ролям; нет — как в CLI. */
  efforts: Efforts;
  /** Роли конвейера; visual — по умолчанию claude, manager и scan — claude, если установлен, иначе codex. */
  agents: Record<Role, AgentKind> & { visual?: AgentKind; manager?: AgentKind; scan?: AgentKind };
  /** Какими CLI пользоваться; выключенный не выполняет ни одной роли. Хотя бы один включён. */
  enabledAgents: AgentKind[];
  agentTimeoutMin: number;
  testTimeoutMin: number;
  maxParallel: number;
  onboarded: boolean;
  windowGlass: boolean;
  /** Цветовая тема фона окна. */
  windowTheme: WindowTheme;
  /** Системные уведомления, когда прогон ждёт решения, готов или упал. */
  notify: boolean;
  /** Короткий звук в тех же случаях. */
  sound: boolean;
  claudeAuth: 'login' | 'env';
  /** Подключать агентам настройки пользователя: MCP, скиллы, плагины. */
  userConfig: boolean;
  /** Legacy field; credentials are discarded on load. */
  account: { tokenEnc: string; email: string; name: string; photo: string };
  /** Legacy field retained for old settings files. */
  authPrompted: boolean;
  /** Legacy field; always disabled. */
  diagnostics: boolean;
  /** Legacy identifier; discarded on load. */
  usageInstallId: string;
  /** Версия, чьё «Что нового» пользователь уже видел: выросла — после обновления показываем новое сами. */
  seenVersion: string;
}

const DEFAULTS: StoredSettings = {
  toolPaths: {},
  proxy: { baseUrl: '', codexBaseUrl: '', apiKeyEnc: '', enabled: false },
  media: { enabled: false },
  models: { planner: 'opus', executor: 'sonnet', reviewer: '', visual: '', manager: '', scan: '' },
  efforts: {},
  agents: { planner: 'claude', executor: 'claude', reviewer: 'codex' },
  enabledAgents: ['claude', 'codex'],
  agentTimeoutMin: 30,
  maxParallel: 2,
  testTimeoutMin: 10,
  onboarded: false,
  windowGlass: true,
  windowTheme: DEFAULT_THEME,
  notify: true,
  sound: true,
  claudeAuth: 'login',
  userConfig: true,
  account: { tokenEnc: '', email: '', name: '', photo: '' },
  authPrompted: false,
  diagnostics: false,
  usageInstallId: '',
  seenVersion: '',
};

const AGENT_SLOTS = ['planner', 'executor', 'reviewer', 'visual', 'manager', 'scan'] as const;

const file = () => path.join(app.getPath('userData'), 'settings.json');

let cache: StoredSettings | null = null;

type SettingsOnDisk = Partial<StoredSettings> & {
  /** Раньше — два выключателя; выключенный любой из них выключает общий. */
  errorReports?: boolean;
  usageEvents?: boolean;
};

function load(): StoredSettings {
  if (cache) return cache;
  const settingsFile = file();
  let text: string;
  try {
    text = fs.readFileSync(settingsFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    cache = structuredClone(DEFAULTS);
    return cache;
  }

  let raw: SettingsOnDisk;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError('Настройки должны быть объектом JSON');
    raw = parsed as SettingsOnDisk;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Разрешаем сброс только после сохранения копии повреждённого файла.
    fs.copyFileSync(settingsFile, `${settingsFile}.broken-${Date.now()}`, fs.constants.COPYFILE_EXCL);
    cache = structuredClone(DEFAULTS);
    return cache;
  }

  const { errorReports: _errorReports, usageEvents: _usageEvents, ...rest } = raw;
  cache = {
    ...DEFAULTS,
    ...rest,
    proxy: cleanStoredProxy(raw.proxy),
    media: { enabled: false },
    account: { ...DEFAULTS.account },
    models: { ...DEFAULTS.models, ...raw.models },
    efforts: { ...raw.efforts },
    agents: { ...DEFAULTS.agents, ...raw.agents },
    toolPaths: { ...raw.toolPaths },
    enabledAgents: enabledAgents({ enabledAgents: raw.enabledAgents }),
    windowTheme: themeOf(raw.windowTheme).id,
    diagnostics: false,
    usageInstallId: '',
  };
  return cache;
}

/** Чтение для интерфейса и запуска может повториться, когда файл снова станет доступен. */
function loadIfReadable(): StoredSettings | undefined {
  try {
    return load();
  } catch {
    return undefined;
  }
}

/** Файл настроек читается. Пока нет — ядро и окно работают на значениях по умолчанию. */
export const settingsReadable = () => loadIfReadable() !== undefined;

function persist(s: StoredSettings) {
  cache = s;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  // Через временный файл: падение посреди записи не оставит обрезанный JSON.
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file());
}

/** Ключ собственного прокси хранится только зашифрованным через safeStorage (Keychain / DPAPI / libsecret). */
function decryptKey(enc: string): string {
  if (!enc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return '';
  }
}

function encryptKey(value: string): string {
  if (!value) return '';
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Шифрование хранилища недоступно в этой системе — ключ не сохранён');
  return safeStorage.encryptString(value).toString('base64');
}

/** Версия, чьё «Что нового» уже показано. Первый запуск запоминает текущую: новичку показывать «новое» нечего. */
export function seenVersion(current: string): string {
  const s = loadIfReadable();
  if (!s) return current;
  if (!s.seenVersion) persist({ ...structuredClone(s), seenVersion: current });
  return s.seenVersion || current;
}

export function setSeenVersion(v: string) {
  persist({ ...structuredClone(load()), seenVersion: v });
}

export function publicSettings(): PublicSettings {
  const stored = loadIfReadable();
  const s = stored ?? DEFAULTS;
  return {
    toolPaths: s.toolPaths,
    proxy: { baseUrl: s.proxy.baseUrl, codexBaseUrl: s.proxy.codexBaseUrl, hasKey: Boolean(s.proxy.apiKeyEnc), enabled: s.proxy.enabled },
    media: { enabled: false },
    models: s.models,
    efforts: s.efforts,
    agents: s.agents,
    enabledAgents: s.enabledAgents,
    agentTimeoutMin: s.agentTimeoutMin,
    testTimeoutMin: s.testTimeoutMin,
    maxParallel: s.maxParallel,
    onboarded: s.onboarded,
    windowGlass: s.windowGlass,
    windowTheme: s.windowTheme,
    notify: s.notify,
    sound: s.sound,
    claudeAuth: s.claudeAuth,
    userConfig: s.userConfig,
    accountEnabled: false,
    account: null,
    authPrompted: s.authPrompted,
    diagnostics: false,
    unreadable: !stored,
  };
}

export function coreSettings(): CoreSettings {
  const s = loadIfReadable() ?? DEFAULTS;
  const saved = cleanStoredProxy(s.proxy);
  const key = saved.enabled ? decryptKey(saved.apiKeyEnc) : '';
  const apiKey = key.startsWith('ppk_') ? '' : key;
  return {
    toolPaths: s.toolPaths,
    // Есть включённый ключ — агенты идут через AI-прокси; нет или выключен — через собственный вход claude и codex.
    proxy: {
      baseUrl: apiKey ? saved.baseUrl : '',
      codexBaseUrl: apiKey ? saved.codexBaseUrl : '',
      apiKey,
    },
    models: s.models,
    efforts: s.efforts,
    agents: s.agents,
    enabledAgents: s.enabledAgents,
    claudeAuth: s.claudeAuth,
    userConfig: s.userConfig,
    agentTimeoutMin: s.agentTimeoutMin,
    testTimeoutMin: s.testTimeoutMin,
    maxParallel: s.maxParallel,
  };
}

export function updateSettings(patch: SettingsPatch): PublicSettings {
  const s = structuredClone(load());
  if (patch.toolPaths) s.toolPaths = { ...s.toolPaths, ...patch.toolPaths };
  if (patch.models) s.models = { ...s.models, ...patch.models };
  if (patch.agents) s.agents = { ...s.agents, ...patch.agents };
  if (patch.efforts) {
    // '' — снова «как в CLI».
    s.efforts = { ...s.efforts, ...patch.efforts };
    for (const r of Object.keys(s.efforts) as Role[]) if (!s.efforts[r]) delete s.efforts[r];
  }
  if (patch.enabledAgents) s.enabledAgents = enabledAgents(patch);
  // Роли на выключенном CLI переходят на включённый — с его моделью по умолчанию: имя модели одного CLI другому не подходит.
  for (const slot of AGENT_SLOTS) {
    const a = s.agents[slot];
    if (a && !s.enabledAgents.includes(a)) {
      s.agents[slot] = s.enabledAgents[0];
      s.models[slot] = '';
    }
  }
  if (patch.proxy) s.proxy = patchStoredProxy(s.proxy, patch.proxy, encryptKey);
  if (patch.agentTimeoutMin !== undefined) s.agentTimeoutMin = patch.agentTimeoutMin;
  if (patch.testTimeoutMin !== undefined) s.testTimeoutMin = patch.testTimeoutMin;
  if (patch.maxParallel !== undefined) s.maxParallel = patch.maxParallel;
  if (patch.onboarded !== undefined) s.onboarded = patch.onboarded;
  if (patch.windowGlass !== undefined) s.windowGlass = patch.windowGlass;
  if (patch.windowTheme !== undefined) s.windowTheme = themeOf(patch.windowTheme).id;
  if (patch.notify !== undefined) s.notify = patch.notify;
  if (patch.sound !== undefined) s.sound = patch.sound;
  if (patch.claudeAuth !== undefined) s.claudeAuth = patch.claudeAuth;
  if (patch.userConfig !== undefined) s.userConfig = patch.userConfig;
  if (patch.authPrompted !== undefined) s.authPrompted = patch.authPrompted;
  s.media = { enabled: false };
  s.account = { ...DEFAULTS.account };
  s.diagnostics = false;
  s.usageInstallId = '';
  persist(s);
  return publicSettings();
}
