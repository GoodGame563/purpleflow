import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { launch, makeSandbox, quit } from './harness';
import {
  installRegistryGateMain,
  commandRegistryGateMain,
  closeRegistryGate,
  observeListCommit,
  operationStatuses,
  type UI16GateTarget,
  type UI16GateWindow,
  type UI16GateStatus,
  type UI16Outcome,
} from './project-members-protocol';

type UI16Origin = 'create' | 'attach';
type UI16Level = 'none' | 'read' | 'write';
type UI16ProjectMember = { root: string; repoId: string };
type UI16ProjectMembers = { projectId: string; version: number; members: UI16ProjectMember[] };
type UI16Stages = Record<string, Record<string, UI16Level>>;
type UI16Access = { projectId: string; memberVersion: number; accessVersion: number; stages: UI16Stages };
type UI16StoredProject = UI16ProjectMembers & { accessVersion: number; access: UI16Stages };
type UI16RegistryFile = { projects: UI16StoredProject[] };
type UI16Core = {
  listProjectMembers(): Promise<UI16ProjectMembers[]>;
  getProjectAccess(projectId: string): Promise<UI16Access>;
  saveProjectAccess(projectId: string, memberVersion: number, accessVersion: number, stages: UI16Stages): Promise<UI16Access>;
};
type UI16PageWindow = Window & { purpleflow: { core: UI16Core } };
type UI16Gate = {
  id: string;
  waitHeld(): Promise<void>;
  waitReturned(): Promise<void>;
  waitForSubsequentCompletedCalls(count: number, timeoutMs?: number): Promise<boolean>;
  status(): Promise<UI16GateStatus>;
  release(outcome?: UI16Outcome): Promise<void>;
  restore(): Promise<void>;
};
type UI16ProjectRef = { id: string; root: string; repoId: string };
type UI16Fixture = {
  box: ReturnType<typeof makeSandbox>;
  l: Awaited<ReturnType<typeof launch>>;
  registry: Locator;
  a: UI16ProjectRef;
  b: UI16ProjectRef;
  gates: UI16Gate[];
  setFolder(root: string): Promise<void>;
  selectOnly(project: UI16ProjectRef): Promise<void>;
  select(project: UI16ProjectRef, executor?: UI16Level): Promise<void>;
  cleanup(primaryError?: unknown): Promise<void>;
};
type UI16Snapshot = {
  selectedId: string;
  roots: string[];
  rights: { label: string; value: UI16Level; disabled: boolean }[];
  name: string | null;
  fields: { label: string; value: string; disabled: boolean }[];
  buttons: { label: string; disabled: boolean }[];
  alerts: string[];
  statuses: string[];
  accessGeometry: { clientWidth: number; scrollWidth: number } | null;
};

const UI16_STAGES = [
  ['planner', 'Подготовка'],
  ['executor', 'Исполнитель'],
  ['checks', 'Проверки'],
  ['reviewer', 'Ревью'],
  ['visual', 'Визуальная приёмка'],
  ['auditor', 'Аудит'],
] as const;
let ui16GateSequence = 0;
const PERMISSION_LABEL: Record<UI16Level, string> = { none: 'Нет доступа', read: 'Чтение', write: 'Запись' };
async function permissionList(control: Locator): Promise<Locator> {
  await expect(control).toHaveAttribute('aria-expanded', 'true');
  const id = await control.getAttribute('aria-controls');
  expect(id).toBeTruthy();
  const list = control.page().locator(`[role="listbox"][id=${JSON.stringify(id)}]`);
  await expect(list).toHaveAttribute('aria-label', (await control.getAttribute('aria-label'))!);
  await expect(list).toBeVisible();
  return list;
}
async function choosePermission(control: Locator, level: UI16Level): Promise<void> {
  await expect(control).toHaveAttribute('aria-expanded', 'false');
  await control.click();
  const list = await permissionList(control);
  await list.getByRole('option', { name: PERMISSION_LABEL[level], exact: true }).click();
  await expect(control).toHaveText(PERMISSION_LABEL[level]);
  await expect(control).toHaveAttribute('aria-expanded', 'false');
}

async function ui16Bound<T>(work: () => Promise<T>, timeout: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`UI17 timeout: ${phase}`)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function ui16ListProjectMembers(f: UI16Fixture): Promise<UI16ProjectMembers[]> {
  return f.l.page.evaluate(() => (window as unknown as UI16PageWindow).purpleflow.core.listProjectMembers());
}

function ui16Disk(f: UI16Fixture): UI16RegistryFile {
  return JSON.parse(fs.readFileSync(path.join(f.box.profile, 'data', 'project-members.json'), 'utf8')) as UI16RegistryFile;
}

function ui16Stored(f: UI16Fixture, projectId: string): UI16StoredProject {
  const project = ui16Disk(f).projects.find((entry) => entry.projectId === projectId);
  if (!project) throw new Error(`Missing persisted project ${projectId}`);
  return project;
}

function ui16StoredForRoot(f: UI16Fixture, root: string): UI16StoredProject {
  const project = ui16Disk(f).projects.find((entry) => entry.members.some((member) => member.root === root));
  if (!project) throw new Error(`Missing persisted project for ${root}`);
  return project;
}

function ui16ProjectRef(projects: UI16ProjectMembers[], root: string): UI16ProjectRef {
  const matches = projects.filter((project) => project.members.some((member) => member.root === root));
  if (matches.length !== 1 || matches[0].members.length !== 1)
    throw new Error(`Expected exactly one one-member UI16 project for ${root}; found ${matches.length}`);
  return { id: matches[0].projectId, root, repoId: matches[0].members[0].repoId };
}

async function ui16MakeGitRepo(root: string, name: string): Promise<void> {
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  fs.writeFileSync(path.join(root, 'README.md'), `${name}\n`);
  execFileSync('git', ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'add', '--', 'README.md'], {
    cwd: root,
  });
  execFileSync('git', ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'commit', '-q', '-m', 'fixture'], {
    cwd: root,
  });
}

async function ui16CreateFixture(): Promise<UI16Fixture> {
  const box = makeSandbox();
  const isolated = Object.fromEntries(
    Object.entries({
      HOME: 'home',
      USERPROFILE: 'user-profile',
      APPDATA: 'appdata',
      LOCALAPPDATA: 'local-appdata',
      TMP: 'tmp',
      TEMP: 'temp',
      CODEX_HOME: 'codex-home',
      XDG_CONFIG_HOME: 'xdg-config',
      XDG_DATA_HOME: 'xdg-data',
      XDG_CACHE_HOME: 'xdg-cache',
      XDG_STATE_HOME: 'xdg-state',
    }).map(([key, folder]) => {
      const location = path.join(box.root, `isolated-${folder}`);
      fs.mkdirSync(location, { recursive: true });
      return [key, location];
    }),
  );
  const gitconfig = path.join(box.root, 'isolated-gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const l = await launch(box, { ...isolated, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' });
  const registry = l.page.locator('.project-registry');
  const gates: UI16Gate[] = [];
  let closed = false;
  const f = {
    box,
    l,
    registry,
    a: undefined as unknown as UI16ProjectRef,
    b: undefined as unknown as UI16ProjectRef,
    gates,
    async setFolder(root: string) {
      await l.app.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
      }, root);
    },
    async selectOnly(project: UI16ProjectRef) {
      const selector = registry.getByLabel('Зарегистрированный проект');
      await selector.selectOption(project.id);
      await expect(selector).toHaveValue(project.id);
    },
    async select(project: UI16ProjectRef, executor: UI16Level = 'none') {
      await f.selectOnly(project);
      await expect(registry.getByRole('combobox', { name: `Исполнитель, ${project.root}`, exact: true })).toHaveText(
        PERMISSION_LABEL[executor],
      );
    },
    async cleanup(primaryError?: unknown) {
      if (closed) return;
      closed = true;
      const failures: unknown[] = [];
      for (const gate of [...gates].reverse()) {
        try {
          await gate.restore();
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await ui16Bound(() => quit(l), 5000, 'fixture quit');
      } catch (error) {
        failures.push(error);
      }
      try {
        box.cleanup();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length)
        throw new AggregateError(
          primaryError === undefined ? failures : [primaryError, ...failures],
          'UI18 original failure and/or fixture cleanup failures',
          { cause: primaryError === undefined ? failures[0] : primaryError },
        );
    },
  } satisfies UI16Fixture;
  try {
    await f.setFolder(box.repo);
    await l.page
      .getByRole('button', { name: /Новый проект/ })
      .first()
      .click();
    await l.page.getByRole('button', { name: 'Выбрать папку…' }).click();
    await l.page.getByRole('button', { name: 'Настроить вручную' }).click();
    await l.page.getByRole('tab', { name: /Обзор/ }).click();
    await expect(registry.getByRole('button', { name: 'Подключить текущую папку' })).toBeVisible();
    await f.setFolder(box.root);
    await registry.getByPlaceholder('Имя папки').fill('ui16-project-a');
    await registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await expect(registry).toContainText('Дочерний Git-проект создан');
    await expect(registry.getByPlaceholder('Имя папки')).toHaveValue('');
    await registry.getByPlaceholder('Имя папки').fill('ui16-project-b');
    await registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await expect(registry).toContainText('Дочерний Git-проект создан');
    const projects = await ui16ListProjectMembers(f);
    f.a = ui16ProjectRef(projects, path.join(box.root, 'ui16-project-a'));
    f.b = ui16ProjectRef(projects, path.join(box.root, 'ui16-project-b'));
    await expect(registry.getByLabel('Зарегистрированный проект')).toHaveValue(f.b.id);
    await expect(registry.locator('.project-registry-member code[title]')).toHaveAttribute('title', f.b.root);
    await expect(registry.getByRole('combobox', { name: `Исполнитель, ${f.b.root}`, exact: true })).toHaveText(PERMISSION_LABEL['none']);
    return f;
  } catch (error) {
    await f.cleanup(error);
    throw error;
  }
}

async function ui16InstallGate(f: UI16Fixture, target: UI16GateTarget): Promise<UI16Gate> {
  const id = `ui16-${++ui16GateSequence}-${target.method}`;
  await f.l.app.evaluate(installRegistryGateMain, { id, target });

  let lastState: UI16GateStatus | undefined;
  let restored = false;
  const getState = async (): Promise<UI16GateStatus> => {
    const state = await ui16Bound(
      () =>
        f.l.app.evaluate((_, gateId) => {
          const gate = (globalThis as typeof globalThis & { __ui16Gates?: Record<string, UI16GateWindow> }).__ui16Gates?.[gateId];
          if (!gate) throw new Error(`Missing UI16 gate ${gateId}`);
          return {
            closing: gate.closing,
            calls: gate.calls,
            ownerId: gate.ownerId,
            heldId: gate.heldId,
            held: gate.held,
            returned: gate.returned,
            released: gate.released,
            outcome: gate.outcome,
            heldArgs: gate.heldArgs,
            callOrder: gate.callOrder,
            saveArgs: gate.saveArgs,
            reply: gate.callOrder[0]?.reply,
          };
        }, id),
      5000,
      `observe ID=${id} method=${target.method} state=${JSON.stringify(lastState)}`,
    );
    lastState = state;
    return state;
  };
  const poll = async (phase: string, predicate: (state: UI16GateStatus) => boolean, timeout = 5000) => {
    let last: UI16GateStatus | undefined;
    try {
      await ui16Bound(
        async () => {
          await expect
            .poll(
              async () => {
                last = await getState();
                return predicate(last);
              },
              { timeout, intervals: [0, 20, 50, 100] },
            )
            .toBe(true);
        },
        timeout,
        `${phase} ${id} ${target.method}`,
      );
    } catch (error) {
      throw new Error(`UI17 protocol ${phase} ID=${id} method=${target.method} state=${JSON.stringify(last)}`, { cause: error });
    }
  };
  const observeCompleted = async (count: number, timeout: number) => {
    try {
      await poll(
        'application-successor',
        (state) =>
          state.callOrder.filter((call) => call.invocationId !== state.ownerId && call.originalReturned && call.handlerReturned).length >=
          count,
        Math.min(timeout, 5000),
      );
      return true;
    } catch (error) {
      // The missing-successor mutation must continue through old-reply delivery.
      // Preserve the bounded protocol failure as evidence; the caller soft-fails it.
      await test.info().attach(`${id}-successor-timeout`, { body: String(error), contentType: 'text/plain' });
      return false;
    }
  };
  const gate: UI16Gate = {
    id,
    async status() {
      return getState();
    },
    async waitHeld() {
      await poll(
        'held',
        (state) =>
          state.heldId === state.ownerId &&
          state.callOrder.some(
            (call) => call.invocationId === state.ownerId && call.originalReturned && call.held && !call.handlerReturned,
          ),
      );
    },
    async waitReturned() {
      await poll('handler-finally', (state) => state.callOrder.some((call) => call.invocationId === state.ownerId && call.handlerReturned));
      const state = await getState();
      const owner = state.callOrder.find((call) => call.invocationId === state.ownerId)!;
      expect(owner.originalCalls).toBe(1);
      expect(owner.transitions.at(-1)).toBe('finally');
      if (state.held) {
        expect(state.heldId).toBe(owner.invocationId);
        expect(owner.originalReturned).toBe(true);
        expect(owner.released).toBe(true);
        expect(owner.outcome).toBe(state.outcome);
        expect(owner.originalRejected).not.toBe(true);
        expect(owner.error).toBe(state.outcome === 'reject' ? 'UI16 synthetic delayed reply rejection' : undefined);
        expect(owner.transitions).toEqual([
          'entry',
          'real-return',
          'held',
          `release:${state.outcome}`,
          ...(state.outcome === 'reject' ? ['injected-reject'] : []),
          'finally',
        ]);
      }
    },
    async waitForSubsequentCompletedCalls(count, timeoutMs = 5000) {
      return observeCompleted(count, timeoutMs);
    },
    async release(outcome = 'ok') {
      await f.l.app.evaluate(
        (_, { gateId, delivery }) => {
          const gate = (globalThis as typeof globalThis & { __ui16Gates?: Record<string, UI16GateWindow> }).__ui16Gates?.[gateId];
          if (!gate?.release) throw new Error(`UI16 gate ${gateId} is not held`);
          gate.release(delivery);
        },
        { gateId: id, delivery: outcome },
      );
    },
    async restore() {
      if (restored) return;
      await closeRegistryGate({
        beginClose: () =>
          ui16Bound(
            () => f.l.app.evaluate(commandRegistryGateMain, { id, op: 'beginClose' as const }),
            5000,
            `beginClose ID=${id} method=${target.method} state=${JSON.stringify(lastState)}`,
          ),
        drain: () =>
          poll(
            'teardown-owner-finally',
            (state) =>
              state.ownerId === null || state.callOrder.some((call) => call.invocationId === state.ownerId && call.handlerReturned),
          ),
        restore: async () => {
          await ui16Bound(
            () => f.l.app.evaluate(commandRegistryGateMain, { id, op: 'restore' as const }),
            5000,
            `restore ID=${id} method=${target.method} state=${JSON.stringify(lastState)}`,
          );
          restored = true;
        },
      });
    },
  };
  f.gates.push(gate);
  return gate;
}

async function ui16ObserveHeldSuccessor(gate: UI16Gate): Promise<boolean> {
  const completed = await gate.waitForSubsequentCompletedCalls(1);
  const state = await gate.status();
  await test.info().attach(`${gate.id}-before-release`, { body: JSON.stringify(state, null, 2), contentType: 'application/json' });
  const owner = state.callOrder.find((call) => call.invocationId === state.ownerId);
  expect.soft(state.ownerId).toBe(1);
  expect.soft(state.heldId).toBe(state.ownerId);
  expect.soft(owner).toMatchObject({ entered: true, originalReturned: true, held: true, released: false, handlerReturned: false });
  expect.soft(owner?.transitions).toEqual(['entry', 'real-return', 'held']);
  expect.soft(state.returned).toBe(false);
  expect.soft(state.released).toBe(false);
  expect.soft(completed).toBe(true);
  const successors = state.callOrder.filter((call) => call.invocationId !== state.ownerId && call.originalReturned && call.handlerReturned);
  expect.soft(successors.length).toBeGreaterThanOrEqual(1);
  for (const successor of successors) {
    expect.soft(successor.originalCalls).toBe(1);
    expect.soft(successor.invocationId).not.toBe(state.heldId);
    expect.soft(successor.transitions).toEqual(['entry', 'real-return', 'finally']);
  }
  return completed;
}

async function ui16Snapshot(f: UI16Fixture): Promise<UI16Snapshot> {
  return f.l.page.evaluate(() => {
    const root = document.querySelector('.project-registry');
    if (!root) throw new Error('Project registry is not mounted');
    const rights = [
      ...root.querySelectorAll('.project-access-table .project-access-row:not(.is-head) [role="cell"] button[role="combobox"][aria-label]'),
    ]
      .map((node) => {
        const control = node as HTMLButtonElement;
        const levels: Record<string, UI16Level> = { 'Нет доступа': 'none', Чтение: 'read', Запись: 'write' };
        const value = levels[control.textContent?.trim() ?? ''];
        if (!value) throw new Error('Unknown visible permission level');
        return { label: control.getAttribute('aria-label') ?? '', value, disabled: control.disabled };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
    const nameInput = root.querySelector('input[placeholder="Имя папки"]') as HTMLInputElement | null;
    const accessScroll = root.querySelector('.project-access-scroll');
    const fields = [...root.querySelectorAll('input, select, button[role="combobox"]')].map((node) => {
      const field = node as HTMLInputElement | HTMLSelectElement | HTMLButtonElement;
      const levels: Record<string, string> = { 'Нет доступа': 'none', Чтение: 'read', Запись: 'write' };
      return {
        label: field.getAttribute('aria-label') ?? field.getAttribute('placeholder') ?? field.parentElement?.textContent?.trim() ?? '',
        value: field instanceof HTMLButtonElement ? levels[field.textContent?.trim() ?? ''] : field.value,
        disabled: field.disabled,
      };
    });
    const buttons = [...root.querySelectorAll('button')]
      .filter((node) => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden')
      .map((node) => {
        const button = node as HTMLButtonElement;
        return { label: button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '', disabled: button.disabled };
      });
    return {
      selectedId: (root.querySelector('.project-registry-select select') as HTMLSelectElement | null)?.value ?? '',
      roots: [...root.querySelectorAll('.project-registry-member code[title]')].map((node) => (node as HTMLElement).title).sort(),
      rights,
      name: nameInput?.value ?? null,
      fields,
      buttons,
      alerts: [...root.querySelectorAll('[role="alert"]')].map((node) => node.textContent?.trim() ?? ''),
      statuses: [...root.querySelectorAll('[role="status"]')].map((node) => node.textContent?.trim() ?? ''),
      accessGeometry: accessScroll ? { clientWidth: accessScroll.clientWidth, scrollWidth: accessScroll.scrollWidth } : null,
    };
  });
}

async function ui16RecordSnapshot(phase: string, snapshot: UI16Snapshot): Promise<void> {
  // Retain raw statuses as well as the normalized assertions, including the
  // canonical overflow hint and all unexpected/obsolete operation notices.
  await test.info().attach(phase, { body: JSON.stringify(snapshot, null, 2), contentType: 'application/json' });
}

function ui16ExpectedRights(roots: string[], overrides: Record<string, UI16Level> = {}, disabled = false): UI16Snapshot['rights'] {
  return UI16_STAGES.flatMap(([, label]) =>
    roots.map((root) => {
      const name = `${label}, ${root}`;
      return { label: name, value: overrides[name] ?? 'none', disabled };
    }),
  ).sort((a, b) => a.label.localeCompare(b.label));
}

function ui16AssertMatrix(snapshot: UI16Snapshot, roots: string[], overrides: Record<string, UI16Level> = {}, disabled = false): void {
  expect(snapshot.roots).toEqual([...roots].sort());
  expect(snapshot.rights).toEqual(ui16ExpectedRights(roots, overrides, disabled));
}

async function ui16DrainAfterGate(f: UI16Fixture, gate: UI16Gate): Promise<void> {
  await gate.waitReturned();
  await test
    .info()
    .attach(`${gate.id}-after-finally`, { body: JSON.stringify(await gate.status(), null, 2), contentType: 'application/json' });
  await ui16Bound(
    () =>
      f.l.page.evaluate(async () => {
        await (window as unknown as UI16PageWindow).purpleflow.core.listProjectMembers();
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }),
    5000,
    `renderer-round-trip-and-frames ${gate.id} state=${JSON.stringify(await gate.status())}`,
  );
}

async function ui16EnsureBHasTwoMembers(f: UI16Fixture): Promise<string> {
  const root = path.join(f.box.root, 'ui16-seed-member');
  await ui16MakeGitRepo(root, 'ui16 seed member');
  await f.select(f.b);
  await f.setFolder(root);
  await f.registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
  await expect(f.registry).toContainText('Участник добавлен');
  const updated = (await ui16ListProjectMembers(f)).find((project) => project.projectId === f.b.id);
  if (!updated) throw new Error('UI16 B disappeared after adding its seed member');
  expect(updated.members.map((member) => member.root).sort()).toEqual([f.b.root, root].sort());
  return root;
}

async function ui16SaveAndAssert(
  f: UI16Fixture,
  project: UI16ProjectRef,
  root: string,
  stage: string,
  level: UI16Level,
): Promise<{ args: unknown[]; before: UI16StoredProject; after: UI16StoredProject }> {
  const before = ui16Stored(f, project.id);
  const gate = await ui16InstallGate(f, { method: 'saveProjectAccess' });
  await f.registry.getByRole('button', { name: 'Сохранить права' }).click();
  await gate.waitHeld();
  const status = await gate.status();
  const args = status.callOrder[0]?.args;
  if (!args) throw new Error('UI16 save gate did not capture service arguments');
  const after = ui16Stored(f, project.id);
  const expectedStages: UI16Stages = level === 'none' ? {} : { [stage]: { [project.repoId]: level } };
  expect(args[0]).toBe(project.id);
  expect(args[1]).toBe(before.version);
  expect(args[2]).toBe(before.accessVersion);
  expect(args[3]).toEqual(expectedStages);
  expect(after.version).toBe(before.version);
  expect(after.accessVersion).toBe(before.accessVersion + 1);
  expect(after.access).toEqual(expectedStages);
  expect(status.callOrder[0].originalReturned).toBe(true);
  await gate.release('ok');
  await ui16DrainAfterGate(f, gate);
  await expect
    .poll(async () => operationStatuses((await ui16Snapshot(f)).statuses), { timeout: 5000 })
    .toEqual(['Права этапов сохранены.']);
  return { args, before, after };
}

async function ui16SetRight(f: UI16Fixture, root: string, stage: string, level: UI16Level): Promise<void> {
  await choosePermission(f.registry.getByRole('combobox', { name: `${stage}, ${root}`, exact: true }), level);
}

async function ui16SeedPrimaryCase(f: UI16Fixture): Promise<void> {
  await f.l.page.evaluate(
    async ({ aId, bId, bRepoId }) => {
      const core = (window as unknown as UI16PageWindow).purpleflow.core;
      const a = await core.getProjectAccess(aId);
      await core.saveProjectAccess(a.projectId, a.memberVersion, a.accessVersion, {});
      const b = await core.getProjectAccess(bId);
      await core.saveProjectAccess(b.projectId, b.memberVersion, b.accessVersion, { executor: { [bRepoId]: 'write' } });
    },
    { aId: f.a.id, bId: f.b.id, bRepoId: f.b.repoId },
  );
  const a = ui16Stored(f, f.a.id);
  const b = ui16Stored(f, f.b.id);
  expect([a.version, a.accessVersion]).toEqual([b.version, b.accessVersion]);
  expect(a.access).toEqual({});
  expect(b.access).toEqual({ executor: { [f.b.repoId]: 'write' } });
}

async function ui16StartAction(f: UI16Fixture, origin: UI16Origin, name: string): Promise<UI16Gate> {
  let repo: string | undefined;
  if (origin === 'attach') {
    repo = f.box.repo;
    const existing = await ui16ListProjectMembers(f);
    expect(existing.flatMap((project) => project.members).filter((member) => member.root === repo)).toHaveLength(0);
  } else {
    await f.setFolder(f.box.root);
    await f.registry.getByPlaceholder('Имя папки').fill(name);
  }
  const gate = await ui16InstallGate(
    f,
    origin === 'create' ? { method: 'createProject', parent: f.box.root, name } : { method: 'attachProject', repo },
  );
  await f.registry.getByRole('button', { name: origin === 'create' ? 'Создать' : 'Подключить текущую папку', exact: true }).click();
  await gate.waitHeld();
  return gate;
}

function ui16ActionRoot(f: UI16Fixture, origin: UI16Origin, name: string): string {
  return origin === 'create' ? path.join(f.box.root, name) : f.box.repo;
}

test('UI16 getProjectAccess ABA keeps the newer A draft and saves it with the original CAS', async () => {
  const f = await ui16CreateFixture();
  try {
    const beforeA = ui16Stored(f, f.a.id);
    const beforeB = ui16Stored(f, f.b.id);
    const gate = await ui16InstallGate(f, { method: 'getProjectAccess', projectId: f.a.id });
    await f.selectOnly(f.a);
    await gate.waitHeld();
    await f.select(f.b);
    await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
    await f.registry.getByPlaceholder('Имя папки').fill('B draft');
    await f.select(f.a);
    await expect(f.registry.getByRole('combobox', { name: `Исполнитель, ${f.a.root}`, exact: true })).toHaveText(PERMISSION_LABEL['none']);
    await ui16SetRight(f, f.a.root, 'Исполнитель', 'write');
    await f.registry.getByPlaceholder('Имя папки').fill('A newer draft');
    await ui16ObserveHeldSuccessor(gate);
    await gate.release('ok');
    await ui16DrainAfterGate(f, gate);
    const snapshot = await ui16Snapshot(f);
    await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
    expect(snapshot.selectedId).toBe(f.a.id);
    expect(snapshot.name).toBe('A newer draft');
    expect(snapshot.alerts).toEqual([]);
    expect(operationStatuses(snapshot.statuses)).toEqual([]);
    ui16AssertMatrix(snapshot, [f.a.root], { [`Исполнитель, ${f.a.root}`]: 'write' });
    expect(ui16Stored(f, f.a.id)).toEqual(beforeA);
    expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
    await ui16SaveAndAssert(f, f.a, f.a.root, 'executor', 'write');
    expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
  } catch (error) {
    await f.cleanup(error);
    throw error;
  } finally {
    await f.cleanup();
  }
});

test('UI16 primary B persistence survives delayed A access reply without reselection', async () => {
  const f = await ui16CreateFixture();
  try {
    await ui16SeedPrimaryCase(f);
    const beforeA = ui16Stored(f, f.a.id);
    const beforeB = ui16Stored(f, f.b.id);
    expect([beforeA.version, beforeA.accessVersion]).toEqual([beforeB.version, beforeB.accessVersion]);
    expect(beforeA.access).toEqual({});
    expect(beforeB.access).toEqual({ executor: { [f.b.repoId]: 'write' } });
    const gate = await ui16InstallGate(f, { method: 'getProjectAccess', projectId: f.a.id });
    await f.selectOnly(f.a);
    await gate.waitHeld();
    await f.select(f.b, 'write');
    await gate.release('ok');
    await ui16DrainAfterGate(f, gate);
    const snapshot = await ui16Snapshot(f);
    await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
    expect.soft(snapshot.selectedId).toBe(f.b.id);
    expect.soft(snapshot.roots).toEqual([f.b.root]);
    expect.soft(snapshot.rights).toEqual(ui16ExpectedRights([f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' }));
    expect.soft(ui16Stored(f, f.a.id)).toEqual(beforeA);
    const save = await ui16InstallGate(f, { method: 'saveProjectAccess', projectId: f.b.id });
    await f.registry.getByRole('button', { name: 'Сохранить права' }).click();
    await save.waitHeld();
    const saveState = await save.status();
    const args = saveState.callOrder[0]?.args;
    expect.soft(args).toBeDefined();
    expect.soft(args?.slice(0, 3)).toEqual([f.b.id, beforeB.version, beforeB.accessVersion]);
    expect.soft(args?.[3]).toEqual({ executor: { [f.b.repoId]: 'write' } });
    const afterB = ui16Stored(f, f.b.id);
    expect.soft(afterB.version).toBe(beforeB.version);
    expect.soft(afterB.accessVersion).toBe(beforeB.accessVersion + 1);
    expect.soft(afterB.access).toEqual({ executor: { [f.b.repoId]: 'write' } });
    expect.soft(ui16Stored(f, f.a.id)).toEqual(beforeA);
    await save.release('ok');
    await ui16DrainAfterGate(f, save);
    await expect
      .poll(async () => operationStatuses((await ui16Snapshot(f)).statuses), { timeout: 5000 })
      .toEqual(['Права этапов сохранены.']);
  } catch (error) {
    await f.cleanup(error);
    throw error;
  } finally {
    await f.cleanup();
  }
});

for (const origin of ['create', 'attach'] as const) {
  test(`UI16 ${origin} stale-success preserves current B selection, draft, and immediate CAS save`, async () => {
    const f = await ui16CreateFixture();
    const name = `ui16-${origin}-stale-success`;
    try {
      await f.select(f.a);
      const beforeB = ui16Stored(f, f.b.id);
      const action = await ui16StartAction(f, origin, name);
      await f.select(f.b);
      await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
      await f.registry.getByPlaceholder('Имя папки').fill('current B name draft');
      if (origin === 'create') {
        await f.registry.getByPlaceholder('Имя папки').fill('edited away');
        await f.registry.getByPlaceholder('Имя папки').fill(name);
      }
      await action.release('ok');
      await ui16DrainAfterGate(f, action);
      const snapshot = await ui16Snapshot(f);
      await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
      expect(snapshot.selectedId).toBe(f.b.id);
      expect(snapshot.name).toBe(origin === 'create' ? name : 'current B name draft');
      ui16AssertMatrix(snapshot, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
      expect(snapshot.alerts).toEqual([]);
      expect(operationStatuses(snapshot.statuses)).toEqual([]);
      expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
      const registered = await ui16ListProjectMembers(f);
      expect(registered.filter((p) => p.members.some((m) => m.root === ui16ActionRoot(f, origin, name)))).toHaveLength(1);
      const createdProject = ui16StoredForRoot(f, ui16ActionRoot(f, origin, name));
      const saved = await ui16SaveAndAssert(f, f.b, f.b.root, 'executor', 'write');
      expect(saved.args.slice(0, 3)).toEqual([f.b.id, beforeB.version, beforeB.accessVersion]);
      expect(ui16Stored(f, f.b.id).accessVersion).toBe(beforeB.accessVersion + 1);
      expect(ui16Stored(f, createdProject.projectId)).toEqual(createdProject);
    } catch (error) {
      await f.cleanup(error);
      throw error;
    } finally {
      await f.cleanup();
    }
  });

  test(`UI16 ${origin} ABA keeps newer A draft after old successful operation reply`, async () => {
    const f = await ui16CreateFixture();
    const name = `ui16-${origin}-aba`;
    try {
      await f.select(f.a);
      const beforeA = ui16Stored(f, f.a.id);
      const beforeB = ui16Stored(f, f.b.id);
      const action = await ui16StartAction(f, origin, name);
      await f.select(f.b);
      await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
      await f.registry.getByPlaceholder('Имя папки').fill('B draft');
      await f.select(f.a);
      await ui16SetRight(f, f.a.root, 'Исполнитель', 'write');
      await f.registry.getByPlaceholder('Имя папки').fill('A newer name');
      if (origin === 'create') {
        await f.registry.getByPlaceholder('Имя папки').fill('temporarily changed');
        await f.registry.getByPlaceholder('Имя папки').fill(name);
      }
      await action.release('ok');
      await ui16DrainAfterGate(f, action);
      const snapshot = await ui16Snapshot(f);
      await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
      expect(snapshot.selectedId).toBe(f.a.id);
      expect(snapshot.name).toBe(origin === 'create' ? name : 'A newer name');
      ui16AssertMatrix(snapshot, [f.a.root], { [`Исполнитель, ${f.a.root}`]: 'write' });
      expect(snapshot.alerts).toEqual([]);
      expect(operationStatuses(snapshot.statuses)).toEqual([]);
      expect(ui16Stored(f, f.a.id)).toEqual(beforeA);
      expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
      expect((await ui16ListProjectMembers(f)).some((p) => p.members.some((m) => m.root === ui16ActionRoot(f, origin, name)))).toBe(true);
      const createdProject = ui16StoredForRoot(f, ui16ActionRoot(f, origin, name));
      const saved = await ui16SaveAndAssert(f, f.a, f.a.root, 'executor', 'write');
      expect(saved.args.slice(0, 3)).toEqual([f.a.id, beforeA.version, beforeA.accessVersion]);
      expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
      expect(ui16Stored(f, createdProject.projectId)).toEqual(createdProject);
    } catch (error) {
      await f.cleanup(error);
      throw error;
    } finally {
      await f.cleanup();
    }
  });

  test(`UI16 ${origin} obsolete reply rejection leaves newer B draft usable`, async () => {
    const f = await ui16CreateFixture();
    const name = `ui16-${origin}-obsolete-reject`;
    try {
      await f.select(f.a);
      const beforeB = ui16Stored(f, f.b.id);
      const action = await ui16StartAction(f, origin, name);
      await f.select(f.b);
      await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
      await f.registry.getByPlaceholder('Имя папки').fill('B after obsolete rejection');
      await action.release('reject');
      await ui16DrainAfterGate(f, action);
      const snapshot = await ui16Snapshot(f);
      await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
      expect(snapshot.selectedId).toBe(f.b.id);
      expect(snapshot.name).toBe('B after obsolete rejection');
      ui16AssertMatrix(snapshot, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
      expect(snapshot.alerts).toEqual([]);
      expect(operationStatuses(snapshot.statuses)).toEqual([]);
      expect(snapshot.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(false);
      expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
      expect((await ui16ListProjectMembers(f)).some((p) => p.members.some((m) => m.root === ui16ActionRoot(f, origin, name)))).toBe(true);
      const createdProject = ui16StoredForRoot(f, ui16ActionRoot(f, origin, name));
      const saved = await ui16SaveAndAssert(f, f.b, f.b.root, 'executor', 'write');
      expect(saved.args.slice(0, 3)).toEqual([f.b.id, beforeB.version, beforeB.accessVersion]);
      expect(ui16Stored(f, createdProject.projectId)).toEqual(createdProject);
    } catch (error) {
      await f.cleanup(error);
      throw error;
    } finally {
      await f.cleanup();
    }
  });

  test(`UI16 ${origin} newer B save stays busy across old successful reply`, async () => {
    const f = await ui16CreateFixture();
    const name = `ui16-${origin}-newer-busy`;
    try {
      await f.select(f.a);
      const beforeA = ui16Stored(f, f.a.id);
      const action = await ui16StartAction(f, origin, name);
      await f.select(f.b);
      const beforeB = ui16Stored(f, f.b.id);
      await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
      await f.registry.getByPlaceholder('Имя папки').fill('B save held');
      const save = await ui16InstallGate(f, { method: 'saveProjectAccess', projectId: f.b.id });
      await f.registry.getByRole('button', { name: 'Сохранить права' }).click();
      await save.waitHeld();
      const saveState = await save.status();
      const args = saveState.callOrder[0]?.args;
      expect(args).toBeDefined();
      expect(args?.slice(0, 3)).toEqual([f.b.id, beforeB.version, beforeB.accessVersion]);
      expect(args?.[3]).toEqual({ executor: { [f.b.repoId]: 'write' } });
      expect(ui16Stored(f, f.b.id)).toMatchObject({
        version: beforeB.version,
        accessVersion: beforeB.accessVersion + 1,
        access: { executor: { [f.b.repoId]: 'write' } },
      });
      await expect(f.registry.getByRole('button', { name: 'Сохранить права' })).toBeDisabled();
      await expect(f.registry.getByRole('combobox', { name: `Исполнитель, ${f.b.root}`, exact: true })).toBeDisabled();
      await action.release('ok');
      await ui16DrainAfterGate(f, action);
      const whileSaving = await ui16Snapshot(f);
      await ui16RecordSnapshot('while-newer-save-held', whileSaving);
      expect(whileSaving.selectedId).toBe(f.b.id);
      expect(whileSaving.name).toBe('B save held');
      ui16AssertMatrix(whileSaving, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' }, true);
      expect(whileSaving.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(true);
      expect(whileSaving.rights.every((control) => control.disabled)).toBe(true);
      expect(whileSaving.alerts).toEqual([]);
      expect(operationStatuses(whileSaving.statuses)).toEqual([]);
      expect(ui16Stored(f, f.a.id)).toEqual(beforeA);
      await save.release('ok');
      await ui16DrainAfterGate(f, save);
      await expect
        .poll(async () => operationStatuses((await ui16Snapshot(f)).statuses), { timeout: 5000 })
        .toEqual(['Права этапов сохранены.']);
      const afterSave = await ui16Snapshot(f);
      await ui16RecordSnapshot('after-newer-save', afterSave);
      expect(afterSave.selectedId).toBe(f.b.id);
      expect(afterSave.name).toBe('B save held');
      ui16AssertMatrix(afterSave, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
      expect(operationStatuses(afterSave.statuses)).toEqual(['Права этапов сохранены.']);
      expect(afterSave.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(false);
      expect(afterSave.rights.every((control) => !control.disabled)).toBe(true);
      expect(afterSave.alerts).toEqual([]);
      expect(ui16Stored(f, f.b.id).accessVersion).toBe(beforeB.accessVersion + 1);
      expect((await ui16ListProjectMembers(f)).some((p) => p.members.some((m) => m.root === ui16ActionRoot(f, origin, name)))).toBe(true);
    } catch (error) {
      await f.cleanup(error);
      throw error;
    } finally {
      await f.cleanup();
    }
  });

  test(`UI16 ${origin} unmount reply cannot affect a newly mounted B registry`, async () => {
    const f = await ui16CreateFixture();
    const name = `ui16-${origin}-unmount`;
    const rendererErrors: string[] = [];
    f.l.page.on('pageerror', (error) => rendererErrors.push(error.message));
    try {
      await f.select(f.a);
      const beforeB = ui16Stored(f, f.b.id);
      const action = await ui16StartAction(f, origin, name);
      await f.l.page.getByRole('button', { name: 'Проекты', exact: true }).click();
      const menu = f.l.page.getByRole('menu', { name: 'Последние проекты' });
      await menu.getByRole('menuitem', { name: 'Все проекты' }).click();
      const card = f.l.page.locator('.project-card:not(.is-add)').filter({ hasText: 'ui16-project-b' });
      await expect(card).toBeVisible();
      await card.click();
      await expect(f.l.page.getByRole('tab', { name: /Обзор/ })).toBeVisible();
      const freshRegistry = f.l.page.locator('.project-registry');
      await freshRegistry.getByLabel('Зарегистрированный проект').selectOption(f.b.id);
      await expect(freshRegistry.getByRole('combobox', { name: `Исполнитель, ${f.b.root}`, exact: true })).toHaveText(
        PERMISSION_LABEL['none'],
      );
      await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
      await freshRegistry.getByPlaceholder('Имя папки').fill('new mount draft');
      const beforeDelivery = await ui16Snapshot(f);
      await ui16RecordSnapshot('before-old-delivery', beforeDelivery);
      expect(beforeDelivery.selectedId).toBe(f.b.id);
      ui16AssertMatrix(beforeDelivery, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
      expect(beforeDelivery.name).toBe('new mount draft');
      expect(beforeDelivery.alerts).toEqual([]);
      expect(beforeDelivery.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(false);
      await action.release('ok');
      await ui16DrainAfterGate(f, action);
      const afterDelivery = await ui16Snapshot(f);
      await ui16RecordSnapshot('after-old-delivery', afterDelivery);
      expect(afterDelivery.selectedId).toBe(f.b.id);
      expect(afterDelivery.name).toBe('new mount draft');
      ui16AssertMatrix(afterDelivery, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
      expect(afterDelivery.alerts).toEqual([]);
      expect(operationStatuses(afterDelivery.statuses)).toEqual([]);
      expect(afterDelivery.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(false);
      expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
      expect(
        (await ui16ListProjectMembers(f)).filter((p) => p.members.some((m) => m.root === ui16ActionRoot(f, origin, name))),
      ).toHaveLength(1);
      expect(rendererErrors).toEqual([]);
    } catch (error) {
      await f.cleanup(error);
      throw error;
    } finally {
      await f.cleanup();
    }
  });
}

test('UI16 genuine create refusal retains current owner and existing child', async () => {
  const f = await ui16CreateFixture();
  const name = 'ui16-existing-child';
  const root = path.join(f.box.root, name);
  try {
    await ui16MakeGitRepo(root, 'existing child data');
    await f.select(f.b);
    const beforeB = ui16Stored(f, f.b.id);
    const beforeProjects = await ui16ListProjectMembers(f);
    await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
    await f.registry.getByPlaceholder('Имя папки').fill(name);
    await f.setFolder(f.box.root);
    const refusal = await ui16InstallGate(f, { method: 'createProject', parent: f.box.root, name });
    await f.registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await refusal.waitReturned();
    const refusedCall = (await refusal.status()).callOrder[0];
    expect(refusedCall.originalRejected).toBe(true);
    expect(refusedCall.originalReturned).toBe(false);
    expect(refusedCall.error).toContain('Папка уже существует');
    expect(refusedCall.transitions).toEqual(['entry', 'real-reject', 'finally']);
    await expect(f.registry.getByRole('alert')).toContainText('Папка уже существует');
    const snapshot = await ui16Snapshot(f);
    await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
    expect(snapshot.selectedId).toBe(f.b.id);
    expect(snapshot.name).toBe(name);
    ui16AssertMatrix(snapshot, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
    expect(snapshot.buttons.find((button) => button.label === 'Создать')?.disabled).toBe(false);
    expect(snapshot.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(false);
    expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
    expect(await ui16ListProjectMembers(f)).toEqual(beforeProjects);
    expect(fs.readFileSync(path.join(root, 'README.md'), 'utf8')).toBe('existing child data\n');
    expect(fs.existsSync(path.join(root, '.git'))).toBe(true);
  } catch (error) {
    await f.cleanup(error);
    throw error;
  } finally {
    await f.cleanup();
  }
});

test('UI16 genuine attach refusal keeps original registration and current draft', async () => {
  const f = await ui16CreateFixture();
  try {
    // Register the actual current app repository once, then submit it again so
    // attachProject itself rejects a duplicate before changing the registry.
    await f.registry.getByRole('button', { name: 'Подключить текущую папку' }).click();
    await expect(f.registry).toContainText('Репозиторий подключён как отдельный проект');
    await f.select(f.b);
    const beforeB = ui16Stored(f, f.b.id);
    const beforeProjects = await ui16ListProjectMembers(f);
    const initialRootCount = beforeProjects.flatMap((project) => project.members).filter((member) => member.root === f.box.repo).length;
    expect(initialRootCount).toBe(1);
    await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
    await f.registry.getByPlaceholder('Имя папки').fill('preserved attach name');
    const refusal = await ui16InstallGate(f, { method: 'attachProject', repo: f.box.repo });
    await f.registry.getByRole('button', { name: 'Подключить текущую папку' }).click();
    await refusal.waitReturned();
    const refusedCall = (await refusal.status()).callOrder[0];
    expect(refusedCall.originalRejected).toBe(true);
    expect(refusedCall.originalReturned).toBe(false);
    expect(refusedCall.error).toContain('Этот Git-корень уже зарегистрирован');
    expect(refusedCall.transitions).toEqual(['entry', 'real-reject', 'finally']);
    await expect(f.registry.getByRole('alert')).toContainText('Этот Git-корень уже зарегистрирован');
    const snapshot = await ui16Snapshot(f);
    await ui16RecordSnapshot('atomic-registry-snapshot', snapshot);
    expect(snapshot.selectedId).toBe(f.b.id);
    expect(snapshot.name).toBe('preserved attach name');
    ui16AssertMatrix(snapshot, [f.b.root], { [`Исполнитель, ${f.b.root}`]: 'write' });
    expect(snapshot.buttons.find((button) => button.label === 'Подключить текущую папку')?.disabled).toBe(false);
    expect(snapshot.buttons.find((button) => button.label === 'Сохранить права')?.disabled).toBe(false);
    expect(ui16Stored(f, f.b.id)).toEqual(beforeB);
    expect(await ui16ListProjectMembers(f)).toEqual(beforeProjects);
    expect(
      (await ui16ListProjectMembers(f)).flatMap((project) => project.members).filter((member) => member.root === f.box.repo),
    ).toHaveLength(1);
  } catch (error) {
    await f.cleanup(error);
    throw error;
  } finally {
    await f.cleanup();
  }
});

for (const mutation of ['add', 'remove'] as const) {
  for (const oldOutcome of ['ok', 'reject'] as const) {
    test(`UI16 ${mutation} old-list ${oldOutcome} keeps post-write B membership`, async () => {
      const f = await ui16CreateFixture();
      let heldList: UI16Gate | undefined;
      try {
        let changedRoot: string;
        if (mutation === 'add') {
          changedRoot = path.join(f.box.root, 'ui16-added-member');
          await ui16MakeGitRepo(changedRoot, 'added member');
        } else {
          changedRoot = await ui16EnsureBHasTwoMembers(f);
        }
        await f.select(f.a);
        const beforeA = ui16Stored(f, f.a.id);
        const beforeB = ui16Stored(f, f.b.id);
        heldList = await ui16InstallGate(f, { method: 'listProjectMembers' });
        await f.select(f.b);
        await heldList.waitHeld();
        if (mutation === 'add') await f.setFolder(changedRoot);
        const button =
          mutation === 'add'
            ? f.registry.getByRole('button', { name: 'Добавить репозиторий' })
            : f.registry.getByRole('button', { name: `Удалить участника ${changedRoot}` });
        await button.click();
        const expectedRoots = mutation === 'add' ? [f.b.root, changedRoot].sort() : [f.b.root];
        await expect.poll(() => ui16Stored(f, f.b.id).version).toBe(beforeB.version + 1);
        const afterWrite = ui16Stored(f, f.b.id);
        expect(afterWrite.accessVersion).toBe(beforeB.accessVersion + 1);
        expect(ui16Stored(f, f.a.id)).toEqual(beforeA);
        const freshReturned = await ui16ObserveHeldSuccessor(heldList);
        const ownerBeforeCommit = await heldList.status();
        let lastCommitSnapshot: UI16Snapshot | undefined;
        const snapshotBeforeRelease = await observeListCommit(freshReturned, mutation, {
          sample: async () => {
            lastCommitSnapshot = await ui16Snapshot(f);
            return lastCommitSnapshot;
          },
          poll: async (check) => {
            try {
              await ui16Bound(
                async () => {
                  await expect.poll(check, { timeout: 5000, intervals: [0, 20, 50, 100] }).toBe(true);
                },
                5000,
                `renderer-list-commit ${heldList!.id} ${mutation}`,
              );
            } catch (error) {
              throw new Error(
                `UI18 renderer-list-commit ID=${heldList!.id} method=listProjectMembers mutation=${mutation} snapshot=${JSON.stringify(lastCommitSnapshot)} owner=${JSON.stringify(ownerBeforeCommit)}`,
                { cause: error },
              );
            }
          },
        });
        await ui16RecordSnapshot('before-old-list-release', snapshotBeforeRelease);
        const heldStatus = await heldList.status();
        expect.soft(freshReturned).toBe(true);
        expect.soft(heldStatus.calls).toBe(2);
        expect.soft(heldStatus.held).toBe(true);
        expect.soft(heldStatus.released).toBe(false);
        expect.soft(snapshotBeforeRelease.selectedId).toBe(f.b.id);
        expect.soft(snapshotBeforeRelease.roots).toEqual(expectedRoots);
        expect.soft(snapshotBeforeRelease.rights).toEqual(ui16ExpectedRights(expectedRoots));
        expect.soft(snapshotBeforeRelease.alerts).toEqual([]);
        expect.soft(snapshotBeforeRelease.buttons.find((item) => item.label === 'Сохранить права')?.disabled).toBe(false);
        const expectedNotice =
          mutation === 'add'
            ? 'Участник добавлен. Его права по умолчанию отсутствуют.'
            : 'Состав проекта обновлён; доступ удалённого участника отозван.';
        expect.soft(operationStatuses(snapshotBeforeRelease.statuses)).toEqual([expectedNotice]);
        await heldList.release(oldOutcome);
        await ui16DrainAfterGate(f, heldList);
        const finalSnapshot = await ui16Snapshot(f);
        await ui16RecordSnapshot('after-old-list-release', finalSnapshot);
        expect.soft(finalSnapshot.selectedId).toBe(f.b.id);
        expect.soft(finalSnapshot.roots).toEqual(expectedRoots);
        expect.soft(finalSnapshot.rights).toEqual(ui16ExpectedRights(expectedRoots));
        expect.soft(finalSnapshot.alerts).toEqual([]);
        expect.soft(finalSnapshot.buttons.find((item) => item.label === 'Сохранить права')?.disabled).toBe(false);
        expect.soft(finalSnapshot.rights.every((control) => !control.disabled)).toBe(true);
        expect.soft(operationStatuses(finalSnapshot.statuses)).toEqual([expectedNotice]);
        const project = (await ui16ListProjectMembers(f)).find((item) => item.projectId === f.b.id);
        expect(project?.members.map((member) => member.root).sort()).toEqual(expectedRoots);
        await ui16SetRight(f, f.b.root, 'Исполнитель', 'write');
        const saved = await ui16SaveAndAssert(f, f.b, f.b.root, 'executor', 'write');
        expect(saved.args.slice(0, 3)).toEqual([f.b.id, afterWrite.version, afterWrite.accessVersion]);
        expect(ui16Stored(f, f.a.id)).toEqual(beforeA);
      } catch (error) {
        await f.cleanup(error);
        throw error;
      } finally {
        await f.cleanup();
      }
    });
  }
}

test('registry distinguishes create, attach and add-member; rights are explicit and durable', async () => {
  // The added Windows lifecycle gates each make a real local project and add
  // native folder-picker latency; retain per-action Playwright expect limits.
  test.setTimeout(180_000);
  const box = makeSandbox();
  const isolated = Object.fromEntries(
    Object.entries({
      HOME: 'home',
      USERPROFILE: 'user-profile',
      APPDATA: 'appdata',
      LOCALAPPDATA: 'local-appdata',
      TMP: 'tmp',
      TEMP: 'temp',
      CODEX_HOME: 'codex-home',
      XDG_CONFIG_HOME: 'xdg-config',
      XDG_DATA_HOME: 'xdg-data',
      XDG_CACHE_HOME: 'xdg-cache',
      XDG_STATE_HOME: 'xdg-state',
    }).map(([key, folder]) => {
      const location = path.join(box.root, `isolated-${folder}`);
      fs.mkdirSync(location, { recursive: true });
      return [key, location];
    }),
  );
  const gitconfig = path.join(box.root, 'isolated-gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const l = await launch(box, { ...isolated, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' });
  const { page } = l;
  try {
    const makeRepo = (root: string, label: string) => {
      fs.mkdirSync(root, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
      fs.writeFileSync(path.join(root, 'README.md'), `${label}\n`);
      execFileSync('git', ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'add', '--', 'README.md'], {
        cwd: root,
      });
      execFileSync(
        'git',
        ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'commit', '-q', '-m', 'fixture'],
        { cwd: root },
      );
    };
    const secondRepo = path.join(box.root, 'very-long-company-integration-service-adapter-directory', 'service');
    const thirdRepo = path.join(box.root, 'very-long-company-integration-worker-runtime-directory', 'service');
    makeRepo(secondRepo, 'synthetic api');
    makeRepo(thirdRepo, 'synthetic worker');
    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, box.repo);
    await page
      .getByRole('button', { name: /Новый проект/ })
      .first()
      .click();
    await page.getByRole('button', { name: 'Выбрать папку…' }).click();
    await page.getByRole('button', { name: 'Настроить вручную' }).click();
    await page.getByRole('tab', { name: /Обзор/ }).click();
    const registry = page.locator('.project-registry');
    const openProjectsGrid = async () => {
      const button = page.getByRole('button', { name: 'Проекты', exact: true });
      const all = page.getByRole('menu', { name: 'Последние проекты' }).getByRole('menuitem', { name: 'Все проекты' });
      const grid = page.locator('.project-grid');
      let route = 'pending';
      await button.click();
      await expect
        .poll(async () => {
          route =
            (await button.getAttribute('aria-expanded')) === 'true' && (await all.isVisible())
              ? 'menu'
              : (await grid.isVisible()) && (await registry.count()) === 0
                ? 'grid'
                : 'pending';
          return route;
        })
        .not.toBe('pending');
      if (route === 'menu') await all.click();
      await expect(registry).toHaveCount(0);
      await expect(grid).toBeVisible();
    };
    await expect(registry).toContainText('Проекты Harness');
    await expect(registry.getByRole('button', { name: 'Подключить текущую папку' })).toBeVisible();
    await expect(registry.getByRole('button', { name: 'Добавить репозиторий' })).toBeDisabled();
    await registry.getByRole('button', { name: 'Подключить текущую папку' }).click();
    await expect(registry).toContainText('Репозиторий подключён как отдельный проект');
    await expect(registry.locator('.project-registry-member')).toHaveCount(1);

    // The test chooses the sandbox parent; the UI still performs a normal native-folder selection call.
    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, box.root);
    await registry.getByPlaceholder('Имя папки').fill('harness-child');
    await registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await expect(registry).toContainText('Дочерний Git-проект создан');
    await expect(registry.getByPlaceholder('Имя папки')).toHaveValue('');
    const child = path.join(box.root, 'harness-child');
    await expect(registry.locator('.project-registry-member')).toContainText(child);
    expect(
      execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: child, encoding: 'utf8' }).trim().split(/\r?\n/).sort(),
    ).toEqual(['.gitignore', '.harness/project.json']);

    // Controlled cross-project response race: use the real service and defer the
    // successful A reply only after the IPC handler has completed its disk write.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const pair = await page.evaluate(async () => {
      const api = (window as any).purpleflow.core;
      const all = await api.listProjectMembers();
      const childEntry = all.find((p: any) => p.members.some((m: any) => m.root.endsWith('harness-child')))!;
      const otherEntry = all.find((p: any) => p.projectId !== childEntry.projectId)!;
      const a = await api.getProjectAccess(otherEntry.projectId);
      const aSaved = await api.saveProjectAccess(a.projectId, a.memberVersion, a.accessVersion, {});
      const b = await api.getProjectAccess(childEntry.projectId);
      const repoId = childEntry.members.find((m: any) => m.root.endsWith('harness-child'))!.repoId;
      const bSaved = await api.saveProjectAccess(b.projectId, b.memberVersion, b.accessVersion, { executor: { [repoId]: 'write' } });
      return { a: aSaved, b: bSaved, repoId, aRoot: otherEntry.members[0].root, aRepoId: otherEntry.members[0].repoId };
    });
    expect([pair.a.memberVersion, pair.a.accessVersion]).toEqual([pair.b.memberVersion, pair.b.accessVersion]);
    expect(pair.b.stages.executor?.[pair.repoId]).toBe('write');
    await l.app.evaluate(({ ipcMain }, id) => {
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => Promise<any>>;
      const original = handlers.get('core:call');
      if (!original) throw new Error('Expected core:call invoke handler');
      let release!: () => void;
      const gate = { held: false, released: false, saveArgs: null as unknown[] | null, done: false, finished: false };
      (globalThis as any).__projectRace = {
        gate,
        restore() {
          if (handlers.has('core:call')) ipcMain.removeHandler('core:call');
          ipcMain.handle('core:call', original as any);
          if (gate.held && !gate.released) release();
        },
        release() {
          gate.released = true;
          release();
        },
      };
      ipcMain.removeHandler('core:call');
      ipcMain.handle('core:call', async (event, method: string, args: unknown[]) => {
        if (method === 'saveProjectAccess') gate.saveArgs = args;
        const reply = await original(event, method, args);
        if (method === 'getProjectAccess' && args[0] === id && !gate.held) {
          gate.held = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          gate.finished = true;
        }
        if (method === 'saveProjectAccess') gate.done = true;
        return reply;
      });
    }, pair.a.projectId);
    const raceSelector = registry.getByLabel('Зарегистрированный проект');
    const bExecutor = registry.getByRole('combobox', { name: `Исполнитель, ${child}`, exact: true });
    try {
      await raceSelector.selectOption(pair.a.projectId);
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.held)).toBe(true);
      await expect.soft(registry.getByRole('button', { name: 'Сохранить права' })).toHaveCount(0);
      await raceSelector.selectOption(pair.b.projectId);
      const executor = registry.getByRole('combobox', { name: `Исполнитель, ${child}`, exact: true });
      await expect(executor).toHaveText(PERMISSION_LABEL['write']);
      // Change A while its first response is held, then return to A for a newer
      // request. The old A reply must not replace this distinct same-owner draft.
      const aRoot = pair.aRoot;
      await page.evaluate(
        async ({ id, repoId }) => {
          const api = (window as any).purpleflow.core;
          const access = await api.getProjectAccess(id);
          return api.saveProjectAccess(id, access.memberVersion, access.accessVersion, { planner: { [repoId]: 'read' } });
        },
        { id: pair.a.projectId, repoId: pair.aRepoId },
      );
      await raceSelector.selectOption(pair.a.projectId);
      const planner = registry.getByRole('combobox', { name: `Подготовка, ${aRoot}`, exact: true });
      await expect(planner).toHaveText(PERMISSION_LABEL['read']);
      await raceSelector.selectOption(pair.b.projectId);
      await expect(executor).toHaveText(PERMISSION_LABEL['write']);
      await l.app.evaluate(() => (globalThis as any).__projectRace.release());
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
      await page.evaluate(async () => {
        await (window as any).purpleflow.core.listProjectMembers();
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const liveSnapshot = await page.evaluate((root) => {
        const executor = [...document.querySelectorAll('button[role="combobox"][aria-label^="Исполнитель,"]')].find(
          (select) => select.getAttribute('aria-label') === `Исполнитель, ${root}`,
        ) as HTMLButtonElement | undefined;
        return {
          selected: (document.querySelector('.project-registry-select select') as HTMLSelectElement).value,
          executor: ({ 'Нет доступа': 'none', Чтение: 'read', Запись: 'write' } as Record<string, string>)[
            executor?.textContent?.trim() ?? ''
          ],
          saveAvailable: [...document.querySelectorAll('button')].some(
            (button) => button.textContent?.includes('Сохранить права') && !(button as HTMLButtonElement).disabled,
          ),
        };
      }, child);
      expect.soft(liveSnapshot).toEqual({ selected: pair.b.projectId, executor: 'write', saveAvailable: true });
      await registry.getByRole('button', { name: 'Сохранить права' }).click();
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.done)).toBe(true);
      const savedArgs = await l.app.evaluate(() => (globalThis as any).__projectRace.gate.saveArgs as unknown[]);
      expect.soft(savedArgs?.[0]).toBe(pair.b.projectId);
      expect.soft(savedArgs?.[1]).toBe(pair.b.memberVersion);
      expect.soft(savedArgs?.[2]).toBe(pair.b.accessVersion);
      expect.soft((savedArgs?.[3] as any)?.executor?.[pair.repoId]).toBe('write');
      const persisted = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as any;
      const persistedB = persisted.projects.find((p: any) => p.projectId === pair.b.projectId);
      expect.soft(persistedB.access.executor?.[pair.repoId]).toBe('write');
      const persistedA = persisted.projects.find((p: any) => p.projectId === pair.a.projectId);
      expect.soft(persistedA.access.planner?.[pair.aRepoId]).toBe('read');
    } finally {
      await l.app.evaluate(() => (globalThis as any).__projectRace?.restore());
    }
    await raceSelector.selectOption(pair.b.projectId);
    await expect(registry.locator('.project-registry-member')).toHaveCount(1);

    const armIpcGate = async (method: string, projectId: string | { name: string; parent: string } | null) => {
      await l.app.evaluate(
        ({ ipcMain }, target) => {
          const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => Promise<any>>;
          const original = handlers.get('core:call');
          if (!original) throw new Error('Expected core:call invoke handler');
          const gate: any = { held: false, released: false, calls: 0, args: null, saveArgs: null, done: false, finished: false };
          gate.release = (reject = false) => {
            gate.released = true;
            gate.deliver(reject ? new Error('synthetic stale access rejection') : undefined);
          };
          gate.restore = () => {
            if (handlers.has('core:call')) ipcMain.removeHandler('core:call');
            ipcMain.handle('core:call', original as any);
            if (gate.held && !gate.released) gate.release();
          };
          (globalThis as any).__projectRace = { gate };
          ipcMain.removeHandler('core:call');
          ipcMain.handle('core:call', async (event, callMethod: string, args: unknown[]) => {
            if (callMethod === 'saveProjectAccess') gate.saveArgs = args;
            const matchesTarget =
              !target.projectId ||
              (target.method === 'createProject' && typeof target.projectId === 'object'
                ? (args[0] as any)?.name === target.projectId.name && (args[0] as any)?.parent === target.projectId.parent
                : args[0] === target.projectId);
            if (callMethod !== target.method || !matchesTarget) return original(event, callMethod, args);
            gate.calls++;
            const reply = await original(event, callMethod, args);
            if (!gate.held) {
              gate.held = true;
              gate.args = args;
              try {
                await new Promise<void>((resolve, reject) => {
                  gate.deliver = (error?: Error) => (error ? reject(error) : resolve());
                });
              } finally {
                gate.finished = true;
              }
            }
            if (callMethod === 'saveProjectAccess') gate.done = true;
            return reply;
          });
        },
        { method, projectId },
      );
    };
    const gateIsHeld = () => l.app.evaluate(() => (globalThis as any).__projectRace.gate.held);
    const releaseGate = (reject = false) =>
      l.app.evaluate((_, shouldReject) => (globalThis as any).__projectRace.gate.release(shouldReject), reject);
    const restoreGate = () => l.app.evaluate(() => (globalThis as any).__projectRace?.gate.restore());
    const armSecondaryGate = async (method: string, projectId: string) => {
      await l.app.evaluate(
        ({ ipcMain }, target) => {
          const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => Promise<any>>;
          const original = handlers.get('core:call');
          if (!original) throw new Error('Expected core:call invoke handler');
          const gate: any = { held: false, released: false, args: null };
          gate.release = () => {
            gate.released = true;
            gate.deliver();
          };
          gate.restore = () => {
            if (handlers.has('core:call')) ipcMain.removeHandler('core:call');
            ipcMain.handle('core:call', original as any);
            if (gate.held && !gate.released) gate.release();
          };
          (globalThis as any).__projectRaceSecondary = { gate };
          ipcMain.removeHandler('core:call');
          ipcMain.handle('core:call', async (event, callMethod: string, args: unknown[]) => {
            const reply = await original(event, callMethod, args);
            if (callMethod === target.method && args[0] === target.projectId && !gate.held) {
              gate.held = true;
              gate.args = args;
              await new Promise<void>((resolve) => {
                gate.deliver = resolve;
              });
            }
            return reply;
          });
        },
        { method, projectId },
      );
    };
    const secondaryHeld = () => l.app.evaluate(() => (globalThis as any).__projectRaceSecondary.gate.held);
    const releaseSecondary = () => l.app.evaluate(() => (globalThis as any).__projectRaceSecondary.gate.release());
    const restoreSecondary = () => l.app.evaluate(() => (globalThis as any).__projectRaceSecondary?.gate.restore());

    // A create committed by the original service cannot take ownership back
    // after the user has selected B and started a new name/draft.
    await raceSelector.selectOption(pair.a.projectId);
    await l.app.evaluate(({ dialog }, root) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [root] })) as typeof dialog.showOpenDialog;
    }, box.root);
    const nameInput = registry.getByPlaceholder('Имя папки');
    await nameInput.fill('late-create-child');
    await armIpcGate('createProject', { parent: box.root, name: 'late-create-child' });
    try {
      await registry.getByRole('button', { name: 'Создать', exact: true }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await raceSelector.selectOption(pair.b.projectId);
      await choosePermission(bExecutor, 'none');
      await nameInput.fill('next-child-draft');
      await releaseGate();
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
      await page.evaluate(async () => {
        await (window as any).purpleflow.core.listProjectMembers();
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const afterCreate = await page.evaluate(() => ({
        selected: (document.querySelector('.project-registry-select select') as HTMLSelectElement).value,
        executor: ({ 'Нет доступа': 'none', Чтение: 'read', Запись: 'write' } as Record<string, string>)[
          (
            document.querySelector('button[role="combobox"][aria-label^="Исполнитель,"]') as HTMLButtonElement | null
          )?.textContent?.trim() ?? ''
        ],
        name: (document.querySelector('input[placeholder="Имя папки"]') as HTMLInputElement | null)?.value,
        disabled: [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Сохранить права'))?.disabled,
      }));
      expect.soft(afterCreate.selected).toBe(pair.b.projectId);
      expect.soft(afterCreate.executor).toBe('none');
      expect.soft(afterCreate.name).toBe('next-child-draft');
      const disk = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as any;
      expect(disk.projects.some((project: any) => project.members.some((member: any) => member.root.endsWith('late-create-child')))).toBe(
        true,
      );
      expect(disk.projects.find((project: any) => project.projectId === pair.b.projectId).access.executor?.[pair.repoId]).toBe('write');
      expect(afterCreate.disabled).toBe(false);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(registry.getByRole('status').filter({ hasText: 'Дочерний Git-проект создан' })).toHaveCount(0);
    } finally {
      await restoreGate();
    }

    // Same owner, same final text, different input revision: preserve the
    // user's later intent instead of clearing a merely equal string.
    await nameInput.fill('next-child-draft');
    await armIpcGate('createProject', { parent: box.root, name: 'next-child-draft' });
    try {
      await registry.getByRole('button', { name: 'Создать', exact: true }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await nameInput.fill('temporary-name');
      await nameInput.fill('next-child-draft');
      await releaseGate();
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
      await expect(registry).toContainText('Дочерний Git-проект создан');
      await expect(nameInput).toHaveValue('next-child-draft');
      const currentOwnerCreate = await page.evaluate(
        async (root) => {
          const selected = (document.querySelector('.project-registry-select select') as HTMLSelectElement).value;
          const projects = await (window as any).purpleflow.core.listProjectMembers();
          return {
            selected,
            registered: projects.some(
              (project: any) => project.projectId === selected && project.members.some((member: any) => member.root === root),
            ),
          };
        },
        path.join(box.root, 'next-child-draft'),
      );
      expect(currentOwnerCreate.registered).toBe(true);
    } finally {
      await restoreGate();
    }

    // A real current-owner service commit followed by a transport rejection
    // keeps the submitted name and reports the rejection to its owner.
    await nameInput.fill('current-rejected-create');
    await armIpcGate('createProject', { parent: box.root, name: 'current-rejected-create' });
    try {
      await registry.getByRole('button', { name: 'Создать', exact: true }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await releaseGate(true);
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
      await expect(registry.getByRole('alert')).toContainText('synthetic stale access rejection');
      await expect(nameInput).toHaveValue('current-rejected-create');
      const rejectedCreateCommitted = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as any;
      expect(
        rejectedCreateCommitted.projects.some((project: any) =>
          project.members.some((member: any) => member.root.endsWith('current-rejected-create')),
        ),
      ).toBe(true);
    } finally {
      await restoreGate();
    }
    await raceSelector.selectOption(pair.b.projectId);

    const raceRepo = path.join(box.root, 'late-member-mutation', 'service');
    makeRepo(raceRepo, 'synthetic late member');

    // Keep an old list reply pending in the same selection generation while a
    // real add and remove each commit. The post-write list must actually run
    // before the old reply is released.
    await raceSelector.selectOption(pair.a.projectId);
    await armIpcGate('listProjectMembers', '');
    try {
      await raceSelector.selectOption(pair.b.projectId);
      await expect.poll(gateIsHeld).toBe(true);
      await l.app.evaluate(({ dialog }, root) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [root] })) as typeof dialog.showOpenDialog;
      }, raceRepo);
      await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
      await expect(registry).toContainText('Участник добавлен');
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.calls)).toBeGreaterThan(1);
      const diskAfterAdd = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as any;
      const addedB = diskAfterAdd.projects.find((project: any) => project.projectId === pair.b.projectId);
      expect(addedB.members.some((member: any) => member.root === raceRepo)).toBe(true);
      await expect(registry.locator('.project-registry-member')).toHaveCount(2);
      await releaseGate(true);
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(registry.locator('.project-registry-member')).toHaveCount(2);
    } finally {
      await restoreGate();
    }

    await raceSelector.selectOption(pair.a.projectId);
    await armIpcGate('listProjectMembers', '');
    try {
      await raceSelector.selectOption(pair.b.projectId);
      await expect.poll(gateIsHeld).toBe(true);
      await registry.getByRole('button', { name: `Удалить участника ${raceRepo}` }).click();
      await expect(registry).toContainText('Состав проекта обновлён');
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.calls)).toBeGreaterThan(1);
      const diskAfterRemove = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as any;
      const removedB = diskAfterRemove.projects.find((project: any) => project.projectId === pair.b.projectId);
      expect(removedB.members.some((member: any) => member.root === raceRepo)).toBe(false);
      await expect(registry.locator('.project-registry-member')).toHaveCount(1);
      await releaseGate();
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(registry.locator('.project-registry-member')).toHaveCount(1);
    } finally {
      await restoreGate();
    }

    // A folder dialog is unresolved while the user changes projects. Its eventual
    // path must not dispatch changeMembers for the formerly selected project.
    await raceSelector.selectOption(pair.a.projectId);
    const plannerA = registry.getByRole('combobox', { name: `Подготовка, ${pair.aRoot}`, exact: true });
    await expect(plannerA).toHaveText(PERMISSION_LABEL['read']);
    await armIpcGate('changeMembers', pair.a.projectId);
    await l.app.evaluate(({ dialog }, root) => {
      const original = dialog.showOpenDialog;
      let release!: () => void;
      const picker: any = { open: false, released: false };
      picker.release = () => {
        picker.released = true;
        release();
      };
      picker.restore = () => {
        dialog.showOpenDialog = original;
        if (picker.open && !picker.released) picker.release();
      };
      (globalThis as any).__projectPicker = picker;
      dialog.showOpenDialog = (async () => {
        picker.open = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { canceled: false, filePaths: [root] };
      }) as typeof dialog.showOpenDialog;
    }, raceRepo);
    try {
      await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectPicker.open)).toBe(true);
      await raceSelector.selectOption(pair.b.projectId);
      const checksB = registry.getByRole('combobox', { name: `Проверки, ${child}`, exact: true });
      await expect(bExecutor).toHaveText(PERMISSION_LABEL['write']);
      await choosePermission(checksB, 'read');
      await l.app.evaluate(() => (globalThis as any).__projectPicker.release());
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.calls)).toBe(0);
      await expect(checksB).toHaveText(PERMISSION_LABEL['read']);
      expect(
        await page.evaluate(
          async (id) => (await (window as any).purpleflow.core.listProjectMembers()).find((p: any) => p.projectId === id).members.length,
          pair.a.projectId,
        ),
      ).toBe(1);
    } finally {
      await l.app.evaluate(() => (globalThis as any).__projectPicker?.restore());
      await restoreGate();
    }

    // The real add mutation reaches A's service/disk before its reply is held.
    // B remains editable after switching, and A's late completion cannot publish.
    await raceSelector.selectOption(pair.a.projectId);
    await expect(plannerA).toHaveText(PERMISSION_LABEL['read']);
    await armIpcGate('changeMembers', pair.a.projectId);
    await l.app.evaluate(({ dialog }, root) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [root] })) as typeof dialog.showOpenDialog;
    }, raceRepo);
    try {
      await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
      await expect.poll(gateIsHeld).toBe(true);
      const persistedMembers = await page.evaluate(
        async (id) => (await (window as any).purpleflow.core.listProjectMembers()).find((p: any) => p.projectId === id).members.length,
        pair.a.projectId,
      );
      expect(persistedMembers).toBe(2);
      await raceSelector.selectOption(pair.b.projectId);
      const checksB = registry.getByRole('combobox', { name: `Проверки, ${child}`, exact: true });
      await choosePermission(checksB, 'read');
      const bBeforeSave = await page.evaluate(async (id) => (window as any).purpleflow.core.getProjectAccess(id), pair.b.projectId);
      await armSecondaryGate('saveProjectAccess', pair.b.projectId);
      try {
        await registry.getByRole('button', { name: 'Сохранить права' }).click();
        await expect.poll(secondaryHeld).toBe(true);
        await expect(registry.getByRole('button', { name: 'Сохранить права' })).toBeDisabled();
        await releaseGate();
        await expect.poll(() => l.app.evaluate(() => (globalThis as any).__projectRace.gate.finished)).toBe(true);
        await page.evaluate(async () => {
          await (window as any).purpleflow.core.listProjectMembers();
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        });
        // A's old finally must not release B's still active save lock.
        await expect(registry.getByRole('button', { name: 'Сохранить права' })).toBeDisabled();
        await expect(checksB).toBeDisabled();
        const args = await l.app.evaluate(() => (globalThis as any).__projectRaceSecondary.gate.args as unknown[]);
        expect(args?.[0]).toBe(pair.b.projectId);
        expect(args?.[1]).toBe(bBeforeSave.memberVersion);
        expect(args?.[2]).toBe(bBeforeSave.accessVersion);
        expect((args?.[3] as any)?.checks?.[pair.repoId]).toBe('read');
        await releaseSecondary();
        await expect(registry).toContainText('Права этапов сохранены');
        await expect(checksB).toHaveText(PERMISSION_LABEL['read']);
        await expect(registry.getByRole('alert')).toHaveCount(0);
        await expect(registry.getByRole('status').filter({ hasText: 'Участник добавлен' })).toHaveCount(0);
      } finally {
        await restoreSecondary();
      }
    } finally {
      await restoreGate();
    }

    // Remove A's late operation through A→B→A. The new A generation has a
    // different draft which must survive the old mutation reply as well.
    await raceSelector.selectOption(pair.a.projectId);
    await expect(plannerA).toHaveText(PERMISSION_LABEL['read']);
    await armIpcGate('changeMembers', pair.a.projectId);
    try {
      await registry.getByRole('button', { name: `Удалить участника ${raceRepo}` }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await expect(registry.getByRole('button', { name: `Удалить участника ${raceRepo}` })).toBeDisabled();
      const persistedMembers = await page.evaluate(
        async (id) => (await (window as any).purpleflow.core.listProjectMembers()).find((p: any) => p.projectId === id).members.length,
        pair.a.projectId,
      );
      expect(persistedMembers).toBe(1);
      await raceSelector.selectOption(pair.b.projectId);
      await raceSelector.selectOption(pair.a.projectId);
      await expect(plannerA).toHaveText(PERMISSION_LABEL['read']);
      await choosePermission(plannerA, 'write');
      await releaseGate();
      await expect(plannerA).toHaveText(PERMISSION_LABEL['write']);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(registry.getByRole('status').filter({ hasText: 'Состав проекта обновлён' })).toHaveCount(0);
      const aAfterOldReply = await page.evaluate(() => ({
        selected: (document.querySelector('.project-registry-select select') as HTMLSelectElement).value,
        planner: ({ 'Нет доступа': 'none', Чтение: 'read', Запись: 'write' } as Record<string, string>)[
          (document.querySelector('button[role="combobox"][aria-label^="Подготовка,"]') as HTMLButtonElement).textContent?.trim() ?? ''
        ],
      }));
      expect(aAfterOldReply).toEqual({ selected: pair.a.projectId, planner: 'write' });
    } finally {
      await restoreGate();
    }

    // A real save completes on B but its renderer reply is delayed. Re-selecting
    // B loads the persisted snapshot; a newer unsaved edit survives the old reply.
    await raceSelector.selectOption(pair.b.projectId);
    const checksB = registry.getByRole('combobox', { name: `Проверки, ${child}`, exact: true });
    await expect(checksB).toHaveText(PERMISSION_LABEL['read']);
    await choosePermission(checksB, 'write');
    await armIpcGate('saveProjectAccess', pair.b.projectId);
    try {
      await registry.getByRole('button', { name: 'Сохранить права' }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await expect(checksB).toBeDisabled();
      await expect(registry.getByRole('button', { name: 'Сохранить права' })).toBeDisabled();
      await raceSelector.selectOption(pair.a.projectId);
      await expect(plannerA).toHaveText(PERMISSION_LABEL['read']);
      await raceSelector.selectOption(pair.b.projectId);
      await expect(checksB).toHaveText(PERMISSION_LABEL['write']);
      await choosePermission(checksB, 'read');
      await releaseGate();
      await expect(checksB).toHaveText(PERMISSION_LABEL['read']);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      const persistedB = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')).projects.find(
        (p: any) => p.projectId === pair.b.projectId,
      );
      expect(persistedB.access.checks?.[pair.repoId]).toBe('write');
      await choosePermission(checksB, 'write');
      await registry.getByRole('button', { name: 'Сохранить права' }).click();
      await expect(registry).toContainText('Права этапов сохранены');
    } finally {
      await restoreGate();
    }

    // The failed renderer reply is obsolete even though the real save already
    // committed. Its error must not leak into the newer B draft or create notice.
    await armIpcGate('saveProjectAccess', pair.b.projectId);
    try {
      await registry.getByRole('button', { name: 'Сохранить права' }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await raceSelector.selectOption(pair.a.projectId);
      await expect(plannerA).toHaveText(PERMISSION_LABEL['read']);
      await raceSelector.selectOption(pair.b.projectId);
      const checksB = registry.getByRole('combobox', { name: `Проверки, ${child}`, exact: true });
      await expect(checksB).toHaveText(PERMISSION_LABEL['write']);
      await choosePermission(checksB, 'read');
      await releaseGate(true);
      await expect(checksB).toHaveText(PERMISSION_LABEL['read']);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(registry.getByRole('status').filter({ hasText: 'Права этапов сохранены' })).toHaveCount(0);
      const savedBeforeRejection = JSON.parse(
        fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8'),
      ).projects.find((p: any) => p.projectId === pair.b.projectId);
      expect(savedBeforeRejection.access.checks?.[pair.repoId]).toBe('write');
    } finally {
      await restoreGate();
    }

    // A current operation whose own list refresh fails reports the failure and
    // does not also claim success. Restore B's intended persisted value after.
    await raceSelector.selectOption(pair.b.projectId);
    const checksBeforeListError = registry.getByRole('combobox', { name: `Проверки, ${child}`, exact: true });
    await expect(checksBeforeListError).toHaveText(PERMISSION_LABEL['read']);
    await page.evaluate(async () => {
      await (window as any).purpleflow.core.listProjectMembers();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await choosePermission(checksBeforeListError, 'write');
    await armIpcGate('listProjectMembers', '');
    try {
      await registry.getByRole('button', { name: 'Сохранить права' }).click();
      await expect.poll(gateIsHeld).toBe(true);
      await releaseGate(true);
      await expect(registry.getByRole('alert')).toContainText('synthetic stale access rejection');
      await expect(registry.getByRole('status').filter({ hasText: 'Права этапов сохранены' })).toHaveCount(0);
      const savedAtListError = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')).projects.find(
        (p: any) => p.projectId === pair.b.projectId,
      );
      expect(savedAtListError.access.checks?.[pair.repoId]).toBe('write');
    } finally {
      await restoreGate();
    }
    await choosePermission(checksBeforeListError, 'write');
    await registry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(registry).toContainText('Права этапов сохранены');

    // A superseded list refresh rejection must not publish after the newer B
    // list succeeds, even though A and B share one mounted panel instance.
    await armIpcGate('listProjectMembers', '');
    try {
      await raceSelector.selectOption(pair.a.projectId);
      await expect.poll(gateIsHeld).toBe(true);
      await raceSelector.selectOption(pair.b.projectId);
      await expect(bExecutor).toHaveText(PERMISSION_LABEL['write']);
      await releaseGate(true);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(bExecutor).toHaveText(PERMISSION_LABEL['write']);
    } finally {
      await restoreGate();
    }

    // Reject an obsolete A request with a recognizable synthetic error; neither
    // its error nor its alert may leak into selected B.
    await armIpcGate('getProjectAccess', pair.a.projectId);
    try {
      await raceSelector.selectOption(pair.a.projectId);
      await expect.poll(gateIsHeld).toBe(true);
      await raceSelector.selectOption(pair.b.projectId);
      await expect(bExecutor).toHaveText(PERMISSION_LABEL['write']);
      await releaseGate(true);
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(bExecutor).toHaveText(PERMISSION_LABEL['write']);
    } finally {
      await restoreGate();
    }

    // Unmount while A's real read reply is held, then reopen the registry. The
    // next mount must fetch a fresh B draft from the durable service state.
    await armIpcGate('getProjectAccess', pair.a.projectId);
    try {
      await raceSelector.selectOption(pair.a.projectId);
      await expect.poll(gateIsHeld).toBe(true);
      await openProjectsGrid();
      await expect(registry).toHaveCount(0);
      await releaseGate();
      const childCardForUnmount = page.locator('.project-card:not(.is-add)').filter({ hasText: 'harness-child' });
      await childCardForUnmount.click();
      await expect(page.getByRole('tab', { name: /Обзор/ })).toBeVisible();
      const reopened = page.locator('.project-registry');
      await reopened.getByLabel('Зарегистрированный проект').selectOption(pair.b.projectId);
      await expect(reopened.getByRole('combobox', { name: `Проверки, ${child}`, exact: true })).toHaveText(PERMISSION_LABEL['write']);
      await expect(reopened.getByRole('alert')).toHaveCount(0);
    } finally {
      await restoreGate();
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */

    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, secondRepo);
    await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
    await expect(registry).toContainText('Участник добавлен');
    await expect(registry.locator('.project-registry-member')).toHaveCount(2);
    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, thirdRepo);
    await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
    await expect(registry).toContainText('Участник добавлен');
    await expect(registry.locator('.project-registry-member')).toHaveCount(3);

    for (const root of [child, secondRepo, thirdRepo]) {
      const removeButton = registry.getByRole('button', { name: `Удалить участника ${root}` });
      await expect(removeButton).toBeVisible();
      await expect(removeButton).toHaveText('Удалить участника');
      await expect(registry.getByRole('columnheader', { name: root })).toHaveAttribute('title', root);
      await expect(registry.locator('.project-registry-member code').filter({ hasText: root })).toHaveAttribute('title', root);
    }
    const controls = registry.locator('.project-access-row:not(.is-head) button[role="combobox"]');
    await expect(controls).toHaveCount(18);
    const stages = ['Подготовка', 'Исполнитель', 'Проверки', 'Ревью', 'Визуальная приёмка', 'Аудит'];
    for (const stage of stages) {
      for (const root of [child, secondRepo, thirdRepo])
        await expect(registry.getByRole('combobox', { name: `${stage}, ${root}` })).toHaveCount(1);
    }

    const contrastAtCurrentSize = async () =>
      registry.locator('[role="columnheader"]').evaluateAll((headers) => {
        const parse = (value: string) => {
          const parts = value.match(/[\d.]+/g)?.map(Number) ?? [];
          return parts.length >= 3 ? [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1] : null;
        };
        const composite = (front: number[], back: number[]) => {
          const alpha = front[3];
          return [0, 1, 2, 3].map((i) => (i === 3 ? alpha + back[3] * (1 - alpha) : front[i] * alpha + back[i] * (1 - alpha)));
        };
        const luminance = (color: number[]) => {
          const linear = color.slice(0, 3).map((part) => {
            const value = part / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
        };
        return headers.map((header) => {
          const foreground = parse(getComputedStyle(header).color)!;
          let background = [0, 0, 0, 1];
          const ancestors: Element[] = [];
          for (let node = header.parentElement; node; node = node.parentElement) ancestors.push(node);
          for (const ancestor of ancestors.reverse()) {
            const color = parse(getComputedStyle(ancestor).backgroundColor);
            if (color && color[3] > 0) background = composite(color, background);
          }
          const front = luminance(composite(foreground, background));
          const back = luminance(background);
          return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
        });
      });
    await page.setViewportSize({ width: 900, height: 900 });
    await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
    const scroller = registry.getByRole('region', { name: 'Права участников проекта по этапам, прокручиваемая таблица' });
    await expect(scroller).toBeVisible();
    await expect(registry.locator('.project-access-scroll-hint')).toContainText('Прокрутите таблицу по горизонтали');
    expect(await registry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const probeRoleLabels = async (end: boolean) => {
      const expectedLabels = ['Этап', ...stages];
      const headers = [
        registry.getByRole('columnheader', { name: 'Этап', exact: true }),
        ...stages.map((name) => registry.getByRole('rowheader', { name, exact: true })),
      ];
      for (const [index, header] of headers.entries()) {
        await expect(header).toHaveText(expectedLabels[index]);
        const probe = await header.evaluate((el, right) => {
          const port = el.closest<HTMLElement>('.project-access-scroll')!;
          el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          port.scrollLeft = right ? port.scrollWidth - port.clientWidth : 0;
          const left = port.getBoundingClientRect().left + port.clientLeft;
          const limit = left + port.clientWidth;
          const range = document.createRange();
          range.selectNodeContents(el);
          const fragments = Array.from(range.getClientRects(), (rect) => {
            const y = (rect.top + rect.bottom) / 2;
            return {
              x: rect.left,
              end: rect.right,
              visible: rect.width > 0 && [rect.left + 1, rect.right - 1].every((x) => el.contains(document.elementFromPoint(x, y))),
            };
          });
          const node = el.firstChild!;
          const wordLines = Array.from((node.textContent ?? '').matchAll(/\S+/gu), (match) => {
            const part = document.createRange();
            part.setStart(node, match.index!);
            part.setEnd(node, match.index! + match[0].length);
            return { word: match[0], tops: [...new Set(Array.from(part.getClientRects(), (rect) => Math.round(rect.top)))] };
          });
          return {
            left,
            limit,
            offset: port.scrollLeft,
            max: port.scrollWidth - port.clientWidth,
            fragments,
            wordLines,
          };
        }, end);
        expect(probe.offset).toBe(end ? probe.max : 0);
        expect(probe.fragments.length).toBeGreaterThan(0);
        expect(probe.wordLines.map((word) => word.word)).toEqual(expectedLabels[index].split(/\s+/u));
        for (const word of probe.wordLines) expect(word.tops, JSON.stringify({ label: expectedLabels[index], end, word })).toHaveLength(1);
        for (const fragment of probe.fragments)
          expect(
            fragment.x >= probe.left - 0.5 && fragment.end <= probe.limit + 0.5 && fragment.visible,
            JSON.stringify({ label: expectedLabels[index], end, probe }),
          ).toBe(true);
      }
    };
    const probeControls = async (end: boolean, checkActionability: boolean) => {
      const roots = end ? [child, secondRepo, thirdRepo] : [child, secondRepo];
      for (const stage of stages) {
        for (const root of roots) {
          const field = registry.getByRole('combobox', { name: `${stage}, ${root}`, exact: true });
          const access = await field.evaluate((el, right) => {
            const port = el.closest<HTMLElement>('.project-access-scroll')!;
            el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            port.scrollLeft = right ? port.scrollWidth - port.clientWidth : 0;
            const rect = el.getBoundingClientRect();
            const portRect = port.getBoundingClientRect();
            const y = (rect.top + rect.bottom) / 2;
            return {
              visible: rect.left >= portRect.left + port.clientLeft && rect.right <= portRect.left + port.clientLeft + port.clientWidth,
              hit: [rect.left + 1, (rect.left + rect.right) / 2, rect.right - 1].every((x) => el.contains(document.elementFromPoint(x, y))),
            };
          }, end);
          expect(access.visible && access.hit, JSON.stringify({ stage, root, end, access })).toBe(true);
          if (checkActionability && (!end || root === thirdRepo)) await field.click({ trial: true, timeout: 5000 });
        }
      }
    };
    const originalTheme = await page.locator('html').getAttribute('data-theme');
    try {
      for (const theme of ['graphite', 'black']) {
        await page.evaluate((id) => (document.documentElement.dataset.theme = id), theme);
        for (const [width, height] of [
          [900, 900],
          [1440, 1000],
        ]) {
          await page.setViewportSize({ width, height });
          await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
          const scrollMetrics = await scroller.evaluate((el) => ({ width: el.clientWidth, total: el.scrollWidth }));
          if (width === 900) {
            expect(scrollMetrics.total).toBeGreaterThan(scrollMetrics.width);
            await expect(registry.locator('.project-access-scroll-hint')).toContainText('Прокрутите таблицу по горизонтали');
          } else {
            expect(scrollMetrics.total).toBe(scrollMetrics.width);
            await expect(registry.locator('.project-access-scroll-hint')).toHaveCount(0);
          }
          expect(await registry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
          await probeRoleLabels(false);
          await probeRoleLabels(true);
          const checkActionability = theme === 'graphite' && width === 900;
          await probeControls(false, checkActionability);
          await probeControls(true, checkActionability);
        }
      }
    } finally {
      await page.evaluate((id) => {
        if (id === null) delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = id;
      }, originalTheme);
    }
    await page.setViewportSize({ width: 900, height: 900 });
    await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
    const controlHeights = await controls.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(Math.min(...controlHeights)).toBeGreaterThanOrEqual(32);
    const currentTheme = await page.locator('html').getAttribute('data-theme');
    try {
      for (const theme of ['graphite', 'black']) {
        await page.evaluate((id) => (document.documentElement.dataset.theme = id), theme);
        for (const control of [controls.first(), controls.last()]) {
          await control.scrollIntoViewIfNeeded();
          await control.click();
          const popup = await permissionList(control);
          await expect(popup).toHaveCSS('opacity', '1');
          await expect(popup.getByRole('option')).toHaveText(['Нет доступа', 'Чтение', 'Запись']);
          const geometry = await popup.evaluate((el) => {
            const port = el.closest<HTMLElement>('.project-access-scroll')!;
            const r = el.getBoundingClientRect(),
              p = port.getBoundingClientRect();
            const style = getComputedStyle(el);
            return {
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              portLeft: p.left,
              portRight: p.right,
              portTop: p.top,
              portBottom: p.bottom,
              background: style.backgroundColor,
              color: style.color,
              height: r.height,
            };
          });
          expect(geometry.left).toBeGreaterThanOrEqual(geometry.portLeft);
          expect(geometry.right).toBeLessThanOrEqual(geometry.portRight);
          expect(geometry.top).toBeGreaterThanOrEqual(geometry.portTop);
          expect(geometry.bottom).toBeLessThanOrEqual(geometry.portBottom);
          expect(geometry.height).toBeGreaterThanOrEqual(96);
          expect(geometry.background).not.toBe('rgba(0, 0, 0, 0)');
          expect(geometry.color).not.toBe('rgba(0, 0, 0, 0)');
          await control.press('Escape');
          await expect(control).toHaveAttribute('aria-expanded', 'false');
          await expect(control).toBeFocused();
        }
      }
    } finally {
      await page.evaluate((id) => {
        if (id === null) delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = id;
      }, currentTheme);
    }
    const removeLast = registry.getByRole('button', { name: `Удалить участника ${thirdRepo}` });
    await removeLast.focus();
    await page.keyboard.press('Tab');
    await expect(scroller).toBeFocused();
    await page.keyboard.press('ArrowRight');
    expect(await scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await page.keyboard.press('Tab');
    await expect(controls.first()).toBeFocused();
    const focusedFieldStyles = await controls.first().evaluate((el) => {
      const style = getComputedStyle(el);
      return { outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth) };
    });
    expect(focusedFieldStyles.outlineStyle).toBe('solid');
    expect(focusedFieldStyles.outlineWidth).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < 18; index++) await page.keyboard.press('Tab');
    await expect(controls.last()).toBeFocused();
    const horizontallyVisible = (locator: ReturnType<typeof registry.getByRole>) =>
      locator.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= window.innerWidth;
      });
    await expect(registry.getByText('Права по этапам', { exact: true })).toBeVisible();
    await expect(registry.getByRole('button', { name: 'Сохранить права' })).toBeVisible();
    expect(await horizontallyVisible(registry.getByText('Права по этапам', { exact: true }))).toBe(true);
    expect(await horizontallyVisible(registry.getByRole('button', { name: 'Сохранить права' }))).toBe(true);
    const lastControlBounds = await controls.last().boundingBox(),
      scrollerBounds = await scroller.boundingBox();
    expect(lastControlBounds).not.toBeNull();
    expect(scrollerBounds).not.toBeNull();
    expect(lastControlBounds!.x).toBeGreaterThanOrEqual(scrollerBounds!.x);
    expect(lastControlBounds!.x + lastControlBounds!.width).toBeLessThanOrEqual(scrollerBounds!.x + scrollerBounds!.width);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
    await expect(registry.locator('.project-access-scroll-hint')).toHaveCount(0);
    expect(await registry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    const permissionValues = ['none', 'read', 'write'] as const;
    const stageIds = ['planner', 'executor', 'checks', 'reviewer', 'visual', 'auditor'];
    const expectedPermissions: Record<string, (typeof permissionValues)[number]> = {};
    for (const [stageIndex, stage] of stages.entries()) {
      for (const [repoIndex, root] of [child, secondRepo, thirdRepo].entries()) {
        const key = `${stage}, ${root}`;
        const value = permissionValues[(stageIndex + repoIndex) % permissionValues.length];
        expectedPermissions[key] = value;
        await choosePermission(registry.getByRole('combobox', { name: key, exact: true }), value);
      }
    }

    const picker = registry.getByRole('combobox', { name: `${stages[0]}, ${secondRepo}`, exact: true });
    const neighbor = registry.getByRole('combobox', { name: `${stages[0]}, ${child}`, exact: true });
    const neighborText = await neighbor.textContent();
    await registry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(registry).toContainText('Права этапов сохранены');
    const persistedPath = path.join(box.profile, 'data', 'project-members.json');
    let persistedBeforePicker = fs.readFileSync(persistedPath, 'utf8');
    await choosePermission(picker, 'read');
    const activeOption = async (popup: Locator) => {
      const id = await picker.getAttribute('aria-activedescendant');
      expect(id).toBeTruthy();
      const option = popup.locator(`[role="option"][id=${JSON.stringify(id)}]`);
      await expect(option).toHaveCount(1);
      return option;
    };
    for (const opener of ['pointer', ' ', 'Enter', 'Alt+ArrowDown', 'F4']) {
      await picker.focus();
      if (opener === 'pointer') await picker.click();
      else await picker.press(opener);
      const popup = await permissionList(picker);
      await expect(await activeOption(popup)).toHaveText('Чтение');
      await picker.press('ArrowDown');
      await expect(await activeOption(popup)).toHaveText('Запись');
      await expect(popup.getByRole('option', { name: 'Чтение', exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect(await activeOption(popup)).toHaveAttribute('aria-selected', 'false');
      await expect(await activeOption(popup)).toHaveClass(/is-active/);
      await expect(await activeOption(popup)).not.toHaveClass(/is-on/);
      await expect(popup.getByRole('option', { name: 'Чтение', exact: true })).toHaveClass(/is-on/);
      await expect(picker).toHaveText('Чтение');
      await expect(picker).toBeFocused();
      await picker.press('Escape');
      await expect(picker).toHaveAttribute('aria-expanded', 'false');
      await expect(picker).not.toHaveAttribute('aria-controls');
      await expect(picker).not.toHaveAttribute('aria-activedescendant');
      await expect(popup).toHaveCount(0);
      await expect(picker).toHaveText('Чтение');
      await expect(picker).toBeFocused();
      await nameInput.click();
      await expect(picker).toHaveText('Чтение');
      await expect(neighbor).toHaveText(neighborText!);
      expect(fs.readFileSync(persistedPath, 'utf8')).toBe(persistedBeforePicker);
      if (opener === 'pointer') {
        // Persist immediately after cancel/blur, before any other permission edit.
        const cancelledProjectId = await registry.getByLabel('Зарегистрированный проект').inputValue();
        const readCancelledProject = () => {
          const disk = JSON.parse(fs.readFileSync(persistedPath, 'utf8')) as {
            projects: { projectId: string; accessVersion: number }[];
          };
          return disk.projects.find((project) => project.projectId === cancelledProjectId)!;
        };
        const beforeCancelSaveVersion = readCancelledProject().accessVersion;
        await registry.getByRole('button', { name: 'Сохранить права' }).click();
        await expect.poll(() => readCancelledProject().accessVersion).toBe(beforeCancelSaveVersion + 1);
        await expect(registry).toContainText('Права этапов сохранены');
        const disk = JSON.parse(fs.readFileSync(persistedPath, 'utf8')) as {
          projects: { members: { root: string; repoId: string }[]; access: Record<string, Record<string, string>> }[];
        };
        const project = disk.projects.find((entry) => entry.members.some((member) => member.root === child))!;
        const member = project.members.find((entry) => entry.root === secondRepo)!;
        expect(project.access.planner?.[member.repoId]).toBe('read');
        const selector = registry.getByLabel('Зарегистрированный проект');
        const selected = await selector.inputValue();
        const alternate = await selector
          .locator('option')
          .evaluateAll(
            (options, current) => (options as HTMLOptionElement[]).find((option) => option.value && option.value !== current)?.value,
            selected,
          );
        expect(alternate).toBeDefined();
        await selector.selectOption(alternate!);
        await selector.selectOption(selected);
        await expect(picker).toHaveText('Чтение');
        persistedBeforePicker = fs.readFileSync(persistedPath, 'utf8');
      }
    }
    // One held Enter gesture opens only; repeated keydowns cannot confirm.
    await picker.focus();
    await page.keyboard.down('Enter');
    await permissionList(picker);
    await picker.press('ArrowDown');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await expect(picker).toHaveAttribute('aria-expanded', 'true');
    await expect(picker).toHaveText('Чтение');
    await page.keyboard.up('Enter');
    await picker.press('Escape');
    await expect(picker).toHaveText('Чтение');
    await picker.click();
    let popup = await permissionList(picker);
    await picker.press('Home');
    await picker.press('ArrowUp');
    await expect(await activeOption(popup)).toHaveText('Нет доступа');
    await picker.press('End');
    await picker.press('ArrowDown');
    await expect(await activeOption(popup)).toHaveText('Запись');
    await page.keyboard.down('Enter');
    await expect(picker).toHaveText('Запись');
    await page.keyboard.down('Enter');
    await expect(picker).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.up('Enter');
    await expect(picker).toHaveText('Запись');
    await expect(picker).toBeFocused();
    await picker.press('Escape');
    await expect(picker).toHaveText('Запись');
    // An unsaved opening draft is unchanged by cancel.
    await picker.click();
    popup = await permissionList(picker);
    await picker.press('ArrowUp');
    await picker.press('Escape');
    await expect(picker).toHaveText('Запись');
    await choosePermission(picker, 'read');
    // Dismissals never confirm highlighted options or steal natural focus.
    for (const key of ['Tab', 'Shift+Tab']) {
      await picker.click();
      await picker.press('ArrowDown');
      await picker.press(key);
      await expect(picker).toHaveAttribute('aria-expanded', 'false');
      await expect(picker).toHaveText('Чтение');
      await expect(picker).not.toBeFocused();
      await expect(
        key === 'Tab' ? registry.getByRole('combobox', { name: `${stages[0]}, ${thirdRepo}`, exact: true }) : neighbor,
      ).toBeFocused();
    }
    await picker.click();
    await picker.press('ArrowDown');
    await nameInput.click();
    await expect(nameInput).toBeFocused();
    await expect(picker).toHaveText('Чтение');
    await picker.click();
    await picker.click();
    await expect(picker).toHaveAttribute('aria-expanded', 'false');
    await expect(picker).toHaveText('Чтение');
    // Closed arrows commit one bounded step; closed Escape is unrelated.
    await picker.focus();
    await picker.press('ArrowUp');
    await expect(picker).toHaveText('Нет доступа');
    await picker.press('ArrowUp');
    await expect(picker).toHaveText('Нет доступа');
    await picker.press('ArrowDown');
    await picker.press('Escape');
    await expect(picker).toHaveText('Чтение');
    expect(fs.readFileSync(persistedPath, 'utf8')).toBe(persistedBeforePicker);

    await registry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(registry).toContainText('Права этапов сохранены');
    const saved = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as {
      projects: { members: { root: string; repoId: string }[]; access: Record<string, Record<string, string>> }[];
    };
    const savedChild = saved.projects.find((p) => p.members.some((m) => m.root === child));
    expect(savedChild).toBeDefined();
    expect(savedChild?.members).toHaveLength(3);
    for (const [key, value] of Object.entries(expectedPermissions)) {
      const [stage, root] = key.split(', ');
      const member = savedChild!.members.find((entry) => entry.root === root)!;
      expect(savedChild!.access[stageIds[stages.indexOf(stage)]]?.[member.repoId] ?? 'none', key).toBe(value);
    }

    const projectSelector = registry.getByLabel('Зарегистрированный проект');
    const currentProjectId = await projectSelector.inputValue();
    const otherProjectId = await projectSelector
      .locator('option')
      .evaluateAll(
        (options, current) => (options as HTMLOptionElement[]).find((option) => option.value && option.value !== current)?.value,
        currentProjectId,
      );
    expect(otherProjectId).toBeDefined();
    await projectSelector.selectOption(otherProjectId!);
    await projectSelector.selectOption(currentProjectId);
    await expect(registry.locator('.project-registry-member')).toHaveCount(3);
    for (const [key, value] of Object.entries(expectedPermissions))
      await expect(registry.getByRole('combobox', { name: key, exact: true })).toHaveText(PERMISSION_LABEL[value]);

    await registry.getByRole('button', { name: `Удалить участника ${thirdRepo}` }).click();
    await expect(registry).toContainText('Состав проекта обновлён');
    await expect(registry.locator('.project-registry-member')).toHaveCount(2);
    await openProjectsGrid();
    const firstGrid = page.locator('.project-grid');
    await expect(firstGrid).toBeVisible();
    await firstGrid.evaluate(async (el) =>
      Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))),
    );
    const visibleTwoMemberTags = page.getByText('Harness · участников: 2', { exact: true });
    await expect(visibleTwoMemberTags).toHaveCount(2);
    await expect(visibleTwoMemberTags.first()).toBeVisible();
    await expect(page.getByText('Harness · участников: 3', { exact: true })).toHaveCount(0);
    const childCard = page.locator('.project-card:not(.is-add)').filter({ hasText: 'harness-child' });
    await expect(childCard).toBeVisible();
    await childCard.click();
    await expect(page.getByRole('tab', { name: /Обзор/ })).toBeVisible();
    const reopenedRegistry = page.locator('.project-registry');
    const updated = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as {
      projects: {
        projectId: string;
        version: number;
        accessVersion: number;
        members: { root: string }[];
        access: Record<string, Record<string, string>>;
      }[];
    };
    const liveProject = updated.projects.find((p) => p.members.some((m) => m.root === child))!;
    await reopenedRegistry.getByLabel('Зарегистрированный проект').selectOption(liveProject.projectId);
    await expect(reopenedRegistry.locator('.project-registry-member')).toHaveCount(2);
    await page.evaluate(
      async ({ projectId, version, accessVersion, access }) =>
        (
          window as unknown as {
            purpleflow: {
              core: {
                saveProjectAccess: (
                  id: string,
                  memberVersion: number,
                  currentAccessVersion: number,
                  stages: Record<string, Record<string, string>>,
                ) => Promise<unknown>;
              };
            };
          }
        ).purpleflow.core.saveProjectAccess(projectId, version, accessVersion, access),
      {
        projectId: liveProject.projectId,
        version: liveProject.version,
        accessVersion: liveProject.accessVersion,
        access: liveProject.access,
      },
    );
    await reopenedRegistry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(reopenedRegistry.getByRole('alert')).toContainText('Права проекта уже изменились; обновите список');

    await openProjectsGrid();
    const grid = page.locator('.project-grid');
    await expect(grid).toBeVisible();
    await grid.evaluate(async (el) =>
      Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))),
    );
    const oneMemberTags = page.getByText('Harness · участников: 1', { exact: true });
    await expect(oneMemberTags).toHaveCount(4);
    await expect(oneMemberTags.first()).toBeVisible();
    const twoMemberTags = page.getByText('Harness · участников: 2', { exact: true });
    await expect(twoMemberTags).toHaveCount(2);
    await expect(twoMemberTags.first()).toBeVisible();
    await expect(page.getByText('Harness · участников: 3', { exact: true })).toHaveCount(0);
    const visibleCards = page.locator('.project-card:not(.is-add)');
    await expect(visibleCards.filter({ hasText: 'Harness · участников: 1' }).first()).toBeVisible();

    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('a late successful attach cannot take ownership from a newer project', async () => {
  test.setTimeout(90_000);
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const box = makeSandbox();
  const isolated = Object.fromEntries(
    Object.entries({
      HOME: 'home',
      USERPROFILE: 'user-profile',
      APPDATA: 'appdata',
      LOCALAPPDATA: 'local-appdata',
      TMP: 'tmp',
      TEMP: 'temp',
      CODEX_HOME: 'codex-home',
      XDG_CONFIG_HOME: 'xdg-config',
      XDG_DATA_HOME: 'xdg-data',
      XDG_CACHE_HOME: 'xdg-cache',
      XDG_STATE_HOME: 'xdg-state',
    }).map(([key, folder]) => {
      const location = path.join(box.root, `isolated-${folder}`);
      fs.mkdirSync(location, { recursive: true });
      return [key, location];
    }),
  );
  const gitconfig = path.join(box.root, 'isolated-gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const l = await launch(box, { ...isolated, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' });
  const { page } = l;
  try {
    await page
      .getByRole('button', { name: /Новый проект/ })
      .first()
      .click();
    await page.getByRole('button', { name: 'Выбрать папку…' }).click();
    await page.getByRole('button', { name: 'Настроить вручную' }).click();
    await page.getByRole('tab', { name: /Обзор/ }).click();
    const registry = page.locator('.project-registry');
    await expect(registry.getByRole('button', { name: 'Подключить текущую папку' })).toBeVisible();
    const nameInput = registry.getByPlaceholder('Имя папки');
    await l.app.evaluate(({ dialog }, root) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [root] })) as typeof dialog.showOpenDialog;
    }, box.root);
    await nameInput.fill('attach-owner-a');
    await registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await expect(registry).toContainText('Дочерний Git-проект создан');
    await nameInput.fill('attach-owner-b');
    await registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await expect(registry).toContainText('Дочерний Git-проект создан');

    const projects = await page.evaluate(() => (window as any).purpleflow.core.listProjectMembers());
    const aRoot = path.join(box.root, 'attach-owner-a');
    const bRoot = path.join(box.root, 'attach-owner-b');
    const a = projects.find((project: any) => project.members.some((member: any) => member.root === aRoot));
    const b = projects.find((project: any) => project.members.some((member: any) => member.root === bRoot));
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    const selector = registry.getByLabel('Зарегистрированный проект');
    await selector.selectOption(a.projectId);

    await l.app.evaluate(({ ipcMain }, repo) => {
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => Promise<any>>;
      const original = handlers.get('core:call');
      if (!original) throw new Error('Expected core:call invoke handler');
      const gate: any = { held: false, finished: false, released: false };
      gate.release = () => {
        gate.released = true;
        gate.deliver();
      };
      gate.restore = () => {
        if (handlers.has('core:call')) ipcMain.removeHandler('core:call');
        ipcMain.handle('core:call', original as any);
        if (gate.held && !gate.released) gate.release();
      };
      (globalThis as any).__attachRace = { gate };
      ipcMain.removeHandler('core:call');
      ipcMain.handle('core:call', async (event, method: string, args: unknown[]) => {
        const reply = await original(event, method, args);
        if (method === 'attachProject' && args[0] === repo && !gate.held) {
          gate.held = true;
          await new Promise<void>((resolve) => {
            gate.deliver = resolve;
          });
          gate.finished = true;
        }
        return reply;
      });
    }, box.repo);
    const gateHeld = () => l.app.evaluate(() => (globalThis as any).__attachRace.gate.held);
    const releaseGate = () => l.app.evaluate(() => (globalThis as any).__attachRace.gate.release());
    const restoreGate = () => l.app.evaluate(() => (globalThis as any).__attachRace?.gate.restore());
    try {
      await registry.getByRole('button', { name: 'Подключить текущую папку' }).click();
      await expect.poll(gateHeld).toBe(true);
      await selector.selectOption(b.projectId);
      const bExecutor = registry.getByRole('combobox', { name: `Исполнитель, ${bRoot}`, exact: true });
      await choosePermission(bExecutor, 'write');
      await releaseGate();
      await expect.poll(() => l.app.evaluate(() => (globalThis as any).__attachRace.gate.finished)).toBe(true);
      await page.evaluate(async () => {
        await (window as any).purpleflow.core.listProjectMembers();
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const snapshot = await page.evaluate(() => ({
        selected: (document.querySelector('.project-registry-select select') as HTMLSelectElement).value,
        executor: ({ 'Нет доступа': 'none', Чтение: 'read', Запись: 'write' } as Record<string, string>)[
          (
            document.querySelector('button[role="combobox"][aria-label^="Исполнитель,"]') as HTMLButtonElement | null
          )?.textContent?.trim() ?? ''
        ],
      }));
      expect(snapshot).toEqual({ selected: b.projectId, executor: 'write' });
      const persisted = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as any;
      expect(persisted.projects.some((project: any) => project.members.some((member: any) => member.root === box.repo))).toBe(true);
      expect(persisted.projects.find((project: any) => project.projectId === b.projectId).access.executor).toBeUndefined();
      await expect(registry.getByRole('alert')).toHaveCount(0);
      await expect(registry.getByRole('status').filter({ hasText: 'Репозиторий подключён' })).toHaveCount(0);
    } finally {
      await restoreGate();
    }
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
});
