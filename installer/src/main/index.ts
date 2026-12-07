import path from 'node:path';
import os from 'node:os';
import { BrowserWindow, app, clipboard, ipcMain, shell } from 'electron';
import { loadLoginShellEnv, which } from '@core/env';
import { run } from '@core/proc';
import { installNpmGlobal } from '@core/services/setup';
import { RELEASES_PAGE } from '../shared/manifest';
import { selectedTools } from '../shared/tools';
import type { ApplyRequest, ApplyResult, StepId, StepState } from '../shared/types';
import { applyInstallerUpdate, checkInstallerUpdate, updatePage } from './selfupdate';
import { checkGit, checkNode, ensureGit, ensureNode } from './environment';
import { checkHarness, ensureHarness, launchHarness } from './application';
import { checkTools, installTools, type ToolRuntime } from './tools';

const env = Object.assign(process.env, loadLoginShellEnv());
const steps = new Map<StepId, StepState>();
let win: BrowserWindow | null = null;
let applying: Promise<ApplyResult> | null = null;

const tools: ToolRuntime = {
  async version(command) {
    const executable = which(command, env);
    if (!executable) return undefined;
    const result = await run(executable, ['--version'], { cwd: os.homedir(), env, timeoutMs: 15_000 });
    return result.code === 0 ? result.stdout.trim().split('\n')[0] || undefined : undefined;
  },
  install: (command, pkg, args) => installNpmGlobal(command, pkg, env, args),
};

function emit(s: StepState) {
  steps.set(s.id, s);
  win?.webContents.send('installer:step', s);
}

async function check(): Promise<StepState[]> {
  const [appState, node, git, cli] = await Promise.all([checkHarness(), checkNode(env), checkGit(env), checkTools(tools)]);
  const list = [appState, node, git, ...cli];
  list.forEach(emit);
  return list;
}

async function apply(req: ApplyRequest): Promise<ApplyResult> {
  const selected = selectedTools(req?.tools);
  await Promise.all([
    req?.harness === true ? ensureHarness(emit) : Promise.resolve(true),
    ensureGit(env, emit),
    (async () => {
      if (await ensureNode(env, emit))
        await installTools(
          selected.map((t) => t.id),
          tools,
          emit,
        );
      else selected.forEach((tool) => emit({ id: tool.id, status: 'failed', detail: 'Сначала установите Node.js.' }));
    })(),
  ]);
  return { steps: [...steps.values()] };
}

function report(): string {
  return [
    `Установщик Harness ${app.getVersion()}`,
    `${process.platform} ${process.arch}, ${process.getSystemVersion()}`,
    '',
    ...[...steps.values()].map((s) => `${s.id}: ${s.status}${s.detail ? ` — ${s.detail}` : ''}`),
  ].join('\n');
}

function createWindow() {
  win = new BrowserWindow({
    width: 800,
    height: 780,
    minWidth: 640,
    minHeight: 600,
    show: false,
    title: 'Установщик Harness',
    backgroundColor: '#0a0b0d',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => (win = null));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

ipcMain.handle('installer:check', () => check());
ipcMain.handle('installer:apply', (_e, req: ApplyRequest) => {
  applying ??= apply(req).finally(() => (applying = null));
  return applying;
});
ipcMain.handle('installer:launch', async () => {
  const result = await launchHarness();
  if (result.ok) setTimeout(() => app.quit(), 1500);
  return result;
});
ipcMain.handle('installer:report', () => clipboard.writeText(report()));
ipcMain.handle('selfupdate:check', () => checkInstallerUpdate());
ipcMain.handle('selfupdate:apply', () => applyInstallerUpdate((p) => win?.webContents.send('selfupdate:progress', p)));
ipcMain.handle('selfupdate:page', () => shell.openExternal(updatePage()));
ipcMain.handle('installer:downloads', () => shell.openExternal(RELEASES_PAGE));
ipcMain.on('installer:quit', () => app.quit());

if (!app.isPackaged && process.env.HARNESS_INSTALLER_USER_DATA) app.setPath('userData', process.env.HARNESS_INSTALLER_USER_DATA);
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => win?.focus());
app.whenReady().then(() => {
  if (!app.isPackaged && process.platform === 'darwin') app.dock?.setIcon(path.join(__dirname, '../../build/icon-mac.png'));
  createWindow();
});
app.on('window-all-closed', () => app.quit());
