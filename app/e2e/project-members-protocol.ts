import type * as Electron from 'electron';

export type UI16Method = 'createProject' | 'attachProject' | 'getProjectAccess' | 'saveProjectAccess' | 'listProjectMembers';
export type UI16Outcome = 'ok' | 'reject';
export type UI16Call = {
  invocationId: number;
  entered: boolean;
  held: boolean;
  released: boolean;
  outcome: UI16Outcome | null;
  transitions: string[];
  method: UI16Method;
  args: unknown[];
  originalCalls: number;
  originalReturned: boolean;
  handlerReturned: boolean;
  reply?: unknown;
  error?: string;
  originalRejected?: boolean;
};
export type UI16GateTarget = {
  method: UI16Method;
  projectId?: string;
  repo?: string;
  parent?: string;
  name?: string;
};
export type UI16GatePublic = {
  closing: boolean;
  calls: number;
  ownerId: number | null;
  heldId: number | null;
  held: boolean;
  returned: boolean;
  released: boolean;
  outcome: UI16Outcome | null;
  heldArgs: unknown[] | null;
  callOrder: UI16Call[];
  saveArgs: unknown[][];
};
export type UI16GateWindow = UI16GatePublic & { release?: (outcome: UI16Outcome) => void; beginClose?: () => void; restore?: () => void };
export type UI16GateStatus = UI16GatePublic & { reply?: unknown };

// app.evaluate serializes these callbacks. Keep their runtime dependencies inside
// the function body, and verify that boundary in the VM contract controls.
export function installRegistryGateMain(
  { ipcMain }: Pick<typeof Electron, 'ipcMain'>,
  payload: { id: string; target: UI16GateTarget },
): void {
  type Handler = (event: unknown, method: string, args: unknown[]) => Promise<unknown>;
  const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
  const original = handlers.get('core:call');
  if (!original) throw new Error('Expected core:call invoke handler');
  const gate: UI16GateWindow = {
    closing: false,
    calls: 0,
    ownerId: null,
    heldId: null,
    held: false,
    returned: false,
    released: false,
    outcome: null,
    heldArgs: null,
    callOrder: [],
    saveArgs: [],
  };
  const pageGlobal = globalThis as typeof globalThis & { __ui16Gates?: Record<string, UI16GateWindow> };
  pageGlobal.__ui16Gates ??= {};
  pageGlobal.__ui16Gates[payload.id] = gate;
  let releasePromise: Promise<void> | null = null;
  let resolveRelease: (() => void) | null = null;
  let rejectRelease: ((error: Error) => void) | null = null;
  const matches = (method: string, args: unknown[]) => {
    if (method !== payload.target.method) return false;
    if (payload.target.method === 'createProject') {
      const request = args[0] as { parent?: unknown; name?: unknown } | undefined;
      return request?.parent === payload.target.parent && request?.name === payload.target.name;
    }
    if (payload.target.method === 'attachProject' && payload.target.repo !== undefined) return args[0] === payload.target.repo;
    return payload.target.projectId === undefined || args[0] === payload.target.projectId;
  };
  const wrapped: Handler = async (event, method, args) => {
    if (method === 'saveProjectAccess') gate.saveArgs.push(structuredClone(args));
    if (!matches(method, args)) return original(event, method, args);
    const invocationId = ++gate.calls;
    gate.ownerId ??= invocationId;
    const isOwner = gate.ownerId === invocationId;
    const record: UI16Call = {
      invocationId,
      entered: true,
      held: false,
      released: false,
      outcome: null,
      transitions: ['entry'],
      method: method as UI16Method,
      args: structuredClone(args),
      originalCalls: 0,
      originalReturned: false,
      handlerReturned: false,
    };
    gate.callOrder.push(record);
    try {
      record.originalCalls++;
      const reply = await original(event, method, args);
      record.reply = structuredClone(reply);
      record.originalReturned = true;
      record.transitions.push('real-return');
      if (isOwner && !gate.closing) {
        gate.heldId = invocationId;
        record.held = true;
        record.transitions.push('held');
        gate.held = true;
        gate.heldArgs = structuredClone(args);
        releasePromise = new Promise<void>((resolve, reject) => {
          resolveRelease = resolve;
          rejectRelease = reject;
        });
        gate.release = (outcome) => {
          if (gate.released) return;
          gate.released = true;
          gate.outcome = outcome;
          record.released = true;
          record.outcome = outcome;
          record.transitions.push(`release:${outcome}`);
          if (outcome === 'reject') rejectRelease?.(new Error('UI16 synthetic delayed reply rejection'));
          else resolveRelease?.();
        };
        try {
          await releasePromise;
        } catch (error) {
          record.error = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }
      if (isOwner && gate.closing && !record.held) record.transitions.push('close-skip-hold');
      return reply;
    } catch (error) {
      record.originalRejected = !record.originalReturned;
      record.transitions.push(record.originalRejected ? 'real-reject' : 'injected-reject');
      record.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      record.handlerReturned = true;
      record.transitions.push('finally');
      if (isOwner) gate.returned = true;
    }
  };
  ipcMain.removeHandler('core:call');
  ipcMain.handle('core:call', wrapped);
  gate.beginClose = () => {
    gate.closing = true;
    if (gate.held && !gate.released) gate.release?.('ok');
  };
  gate.restore = () => {
    if (handlers.get('core:call') !== wrapped) {
      const top = Object.entries(pageGlobal.__ui16Gates ?? {}).at(-1)?.[0] ?? 'unregistered';
      throw new Error(`UI18 restore ID=${payload.id}: active top=${top}; restore in reverse order`);
    }
    gate.beginClose?.();
    ipcMain.removeHandler('core:call');
    ipcMain.handle('core:call', original);
    delete pageGlobal.__ui16Gates?.[payload.id];
  };
}

export function commandRegistryGateMain(_electron: unknown, payload: { id: string; op: 'beginClose' | 'restore' }): void {
  const registry = (globalThis as typeof globalThis & { __ui16Gates?: Record<string, UI16GateWindow> }).__ui16Gates;
  const gate = registry?.[payload.id];
  if (!gate) return;
  const command = gate[payload.op];
  if (!command) throw new Error(`UI18 missing ${payload.op} ID=${payload.id}`);
  command();
}

export async function closeRegistryGate(ops: {
  beginClose(): Promise<void>;
  drain(): Promise<void>;
  restore(): Promise<void>;
}): Promise<void> {
  const failures: unknown[] = [];
  try {
    try {
      await ops.beginClose();
    } catch (error) {
      failures.push(error);
    }
    try {
      await ops.drain();
    } catch (error) {
      failures.push(error);
    }
  } finally {
    try {
      await ops.restore();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'UI18 gate close failed (beginClose/drain/restore order)', { cause: failures[0] });
}

export async function observeListCommit<
  S extends {
    statuses: string[];
    buttons: { label: string; disabled: boolean }[];
  },
>(
  freshReturned: boolean,
  mutation: 'add' | 'remove',
  ops: {
    sample(): Promise<S>;
    poll(check: () => Promise<boolean>): Promise<void>;
  },
): Promise<S> {
  if (!freshReturned) return ops.sample();
  const notice =
    mutation === 'add'
      ? 'Участник добавлен. Его права по умолчанию отсутствуют.'
      : 'Состав проекта обновлён; доступ удалённого участника отозван.';
  let accepted: S | undefined;
  await ops.poll(async () => {
    const sample = await ops.sample();
    const committed =
      sample.statuses.includes(notice) && sample.buttons.some((button) => button.label === 'Сохранить права' && !button.disabled);
    if (committed) accepted = sample;
    return committed;
  });
  if (!accepted) throw new Error(`UI18 renderer poll returned without ${mutation} commit`);
  return accepted;
}

// Only the protected panel's separate overflow hint is unrelated to operation
// ownership. Keep every other status, including duplicate or obsolete success.
export function operationStatuses(statuses: readonly string[]): string[] {
  return statuses.filter((status) => status !== 'Прокрутите таблицу по горизонтали, чтобы увидеть все репозитории.');
}
