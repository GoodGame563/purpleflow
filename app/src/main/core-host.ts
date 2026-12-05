// Ядро оркестратора в отдельном utilityProcess: окно не подвисает ни от агентов, ни от git.
import { Orchestrator, killAll, setChatWebBridge, setDesignBridge, loadLoginShellEnv, type CoreSettings } from '@purpleflow/core';
import { coreMethodNames, type CoreApi, type HostMessage, type HostRequest } from '../shared/ipc';
import { ignoreClosedOutput } from './stdio';
import { createBackgroundTimer } from './background-timer';

ignoreClosedOutput();

const port = process.parentPort;
let settings: CoreSettings;
let core: Orchestrator | null = null;

const send = (m: HostMessage) => port.postMessage(m);

/** Только методы из реестра: окно не может вызвать внутренности ядра по имени. */
function api(c: Orchestrator): CoreApi {
  return Object.fromEntries(coreMethodNames.map((m) => [m, c[m].bind(c)])) as unknown as CoreApi;
}

let methods: CoreApi | null = null;
let backgroundTimer: ReturnType<typeof createBackgroundTimer> | null = null;
let shuttingDown = false;

port.on('message', async (e: { data: HostRequest }) => {
  const msg = e.data;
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
        await backgroundTimer.start();
        send({ kind: 'background-status', error: null });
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

process.on('uncaughtException', (err) => {
  // Ядро не должно падать от одной ошибки в стадии.
  console.error('[core-host] uncaught', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[core-host] unhandled', err);
});
