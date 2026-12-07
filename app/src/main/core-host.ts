// Ядро оркестратора в отдельном utilityProcess: окно не подвисает ни от агентов, ни от git.
import { Orchestrator, killAll, setChatWebBridge, setDesignBridge, loadLoginShellEnv, type CoreSettings } from '@purpleflow/core';
import { coreMethodNames, type CoreApi, type HostMessage, type HostRequest } from '../shared/ipc';
import type { AdapterSecretHostRequest, HarnessOwnerHostRequest, HarnessWindowsHostMessage, JobAgentHostRequest } from '../shared/ipc';
import type { AdapterSecretResolve, HarnessWindowsEnvelope } from '@purpleflow/core';
import { ignoreClosedOutput } from './stdio';
import { createBackgroundTimer } from './background-timer';

ignoreClosedOutput();

const port = process.parentPort;
let settings: CoreSettings;
let core: Orchestrator | null = null;

const send = (m: HostMessage) => port.postMessage(m);
let secretSequence = 0;
const secretPending = new Map<
  number,
  { resolve(values: Record<string, string>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
>();
const secretError = (code: string) => Object.assign(new Error(code), { code });
function closeSecretRequests() {
  for (const pending of secretPending.values()) {
    clearTimeout(pending.timer);
    pending.reject(secretError('ADAPTER_SECRET_HOST_UNAVAILABLE'));
  }
  secretPending.clear();
}
function resolveSecrets(request: AdapterSecretResolve): Promise<Record<string, string>> {
  const id = ++secretSequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      secretPending.delete(id);
      reject(secretError('ADAPTER_SECRET_TIMEOUT'));
    }, 30000);
    secretPending.set(id, { resolve, reject, timer });
    try {
      port.postMessage({ kind: 'adapter-secret-resolve', id, request });
    } catch {
      clearTimeout(timer);
      secretPending.delete(id);
      reject(secretError('ADAPTER_SECRET_HOST_UNAVAILABLE'));
    }
  });
}

/** Только методы из реестра: окно не может вызвать внутренности ядра по имени. */
function api(c: Orchestrator): CoreApi {
  return Object.fromEntries(coreMethodNames.map((m) => [m, c[m].bind(c)])) as unknown as CoreApi;
}

let methods: CoreApi | null = null;
let backgroundTimer: ReturnType<typeof createBackgroundTimer> | null = null;
let backgroundReportedError = false;
let shuttingDown = false;
let windowsSequence = 0;
const windowsPending = new Map<
  number,
  { resolve(value: boolean | 'delivered' | 'failed' | 'unknown'): void; timer: ReturnType<typeof setTimeout> }
>();
function closeWindowsRequests() {
  for (const pending of windowsPending.values()) {
    clearTimeout(pending.timer);
    pending.resolve('unknown');
  }
  windowsPending.clear();
}
function windowsRequest(
  action: 'available' | 'send',
  input?: HarnessWindowsEnvelope,
): Promise<boolean | 'delivered' | 'failed' | 'unknown'> {
  if (shuttingDown) return Promise.resolve(action === 'available' ? false : 'unknown');
  const id = ++windowsSequence;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      windowsPending.delete(id);
      resolve(action === 'available' ? false : 'unknown');
    }, 10000);
    windowsPending.set(id, { resolve, timer });
    try {
      port.postMessage(
        action === 'available'
          ? ({ kind: 'harness-windows', id, action } satisfies HarnessWindowsHostMessage)
          : ({ kind: 'harness-windows', id, action, input: input! } satisfies HarnessWindowsHostMessage),
      );
    } catch {
      clearTimeout(timer);
      windowsPending.delete(id);
      resolve(action === 'available' ? false : 'unknown');
    }
  });
}

port.on('message', async (e: { data: HostRequest | AdapterSecretHostRequest | HarnessOwnerHostRequest | JobAgentHostRequest }) => {
  const msg = e.data;
  if (msg.kind === 'job-agent-read') {
    try {
      if (shuttingDown || !core) throw new Error('JOB_AGENT_SCOPE_UNAVAILABLE');
      const result = await core.jobAgentRead(msg.token, msg.raw);
      send({ kind: 'reply', id: msg.id, ok: true, result });
    } catch {
      send({ kind: 'reply', id: msg.id, ok: false, error: 'JOB_AGENT_SCOPE_UNAVAILABLE' });
    }
    return;
  }
  if (msg.kind === 'harness-windows-reply') {
    const pending = windowsPending.get(msg.id);
    if (!pending) return;
    windowsPending.delete(msg.id);
    clearTimeout(pending.timer);
    pending.resolve([true, false, 'delivered', 'failed', 'unknown'].includes(msg.result) ? msg.result : 'unknown');
    return;
  }
  if (msg.kind === 'harness-owner') {
    try {
      if (shuttingDown || !core) throw new Error('HARNESS_OWNER_UNAVAILABLE');
      const result = core.harnessOwner(msg.command);
      send({ kind: 'reply', id: msg.id, ok: true, result });
    } catch {
      send({ kind: 'reply', id: msg.id, ok: false, error: 'HARNESS_OWNER_UNAVAILABLE' });
    }
    return;
  }
  if (msg.kind === 'adapter-secret-reply') {
    const pending = secretPending.get(msg.id);
    if (!pending) return;
    secretPending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.ok) pending.resolve(msg.values);
    else pending.reject(secretError(/^ADAPTER_SECRET_[A-Z_]{1,60}$/.test(msg.code) ? msg.code : 'ADAPTER_SECRET_RESOLVE'));
    return;
  }
  if (msg.kind === 'adapter-secret-owner') {
    try {
      if (shuttingDown || !core) throw secretError('ADAPTER_SECRET_HOST_UNAVAILABLE');
      const result = await core.adapterSecretOwner(msg.command);
      send({ kind: 'reply', id: msg.id, ok: true, result });
    } catch (error) {
      const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/.test(error.message) ? error.message : 'ADAPTER_SECRET_SCOPE';
      send({ kind: 'reply', id: msg.id, ok: false, error: message });
    }
    return;
  }
  if (msg.kind === 'init') {
    try {
      settings = msg.settings as CoreSettings;
      if (msg.chatWeb) setChatWebBridge(msg.chatWeb);
      if (msg.design) setDesignBridge(msg.design);
      const env = loadLoginShellEnv(process.env);
      core = new Orchestrator({
        dataDir: msg.dataDir,
        promptsDir: msg.promptsDir,
        env,
        getSettings: () => settings,
        background: msg.background ? { ...msg.background, onChange: () => backgroundTimer?.changed() } : undefined,
        adapterSecrets: msg.background ? { profileId: msg.background.profileId, resolve: resolveSecrets } : undefined,
        windowsNotifications: msg.background
          ? {
              available: async () => (await windowsRequest('available')) === true,
              send: async (input) => {
                const result = await windowsRequest('send', input);
                return typeof result === 'string' ? result : 'unknown';
              },
            }
          : undefined,
      });
      if (msg.background)
        backgroundTimer = createBackgroundTimer(
          core,
          {
            now: Date.now,
            set: (delay, work) => setTimeout(work, delay),
            clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
          },
          (error) => {
            backgroundReportedError = true;
            console.error('[core-host] background', error);
            send({ kind: 'background-status', error: error instanceof Error ? error.message : String(error) });
          },
        );
      // Подписка до восстановления: события recover не должны теряться.
      core.on((event) => send({ kind: 'event', event }));
      methods = api(core);
    } catch (error) {
      console.error('[core-host] init', error);
      send({ kind: 'init-failed', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    try {
      await core.recover();
      if (backgroundTimer && !shuttingDown) {
        backgroundReportedError = false;
        await backgroundTimer.start();
        if (!backgroundReportedError) send({ kind: 'background-status', error: null });
      }
    } catch (err) {
      // Прогоны не восстановились — но остальное работает, а вызовы окна не должны висеть вечно.
      console.error('[core-host] recover', err);
      if (msg.background) send({ kind: 'background-status', error: err instanceof Error ? err.message : String(err) });
    }
    send({ kind: 'ready' });
    return;
  }
  if (msg.kind === 'settings') {
    settings = msg.settings as CoreSettings;
    core?.settingsChanged();
    backgroundTimer?.changed();
    return;
  }
  if (msg.kind === 'background-resume') {
    if (!shuttingDown) backgroundTimer?.changed();
    return;
  }
  if (msg.kind === 'shutdown') {
    shuttingDown = true;
    closeSecretRequests();
    closeWindowsRequests();
    try {
      await backgroundTimer?.close();
      await killAll();
      send({ kind: 'reply', id: msg.id, ok: true, result: null });
    } catch (error) {
      send({ kind: 'reply', id: msg.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (msg.kind === 'call') {
    try {
      if (shuttingDown) throw new Error('Ядро останавливается');
      if (!methods) throw new Error('Ядро ещё не запущено');
      const fn = Object.hasOwn(methods, msg.method) ? (methods[msg.method] as (...a: unknown[]) => Promise<unknown>) : undefined;
      if (!fn) throw new Error('Эта функция появилась в новой версии — перезапустите приложение.');
      const result = await fn(...msg.args);
      backgroundTimer?.changed();
      send({ kind: 'reply', id: msg.id, ok: true, result });
    } catch (err) {
      send({ kind: 'reply', id: msg.id, ok: false, error: (err as Error).message ?? String(err) });
    }
  }
});
process.once('exit', closeSecretRequests);
process.once('exit', closeWindowsRequests);

process.on('uncaughtException', (err) => {
  // Ядро не должно падать от одной ошибки в стадии.
  console.error('[core-host] uncaught', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[core-host] unhandled', err);
});
