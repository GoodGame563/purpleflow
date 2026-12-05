import type {
  BackgroundApi,
  BackgroundDispatch,
  BackgroundSchedule,
  BackgroundSchedulePreview,
  BackgroundScheduleView,
  HarnessRun,
} from '@purpleflow/core';

export function scheduleHistory(runs: HarnessRun[], project: string, scheduleId: string) {
  return runs
    .filter((run) => sameProjectPath(run.projectPath, project) && run.background?.claim.scheduleId === scheduleId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function sameProjectPath(a: string, b: string) {
  if (a === b) return true;
  // Core returns canonical Windows project paths; renderer selections can retain the user's casing/separators.
  const windowsAbsolute = /^(?:[a-z]:[\\/]|[\\/]{2})/i;
  if (!windowsAbsolute.test(a) || !windowsAbsolute.test(b)) return false;
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return normalize(a) === normalize(b);
}

export type ScheduleDraft = {
  id: string;
  expectedRevision: number | null;
  request: string;
  enabled: boolean;
  firstDue: string;
  minutes: string;
  timeZone: string;
};

export function newScheduleDraft(now = Date.now()): ScheduleDraft {
  return {
    id: crypto.randomUUID(),
    expectedRevision: null,
    request: '',
    enabled: true,
    // ISO includes the offset explicitly; changing the display zone cannot change this instant.
    firstDue: new Date(Math.ceil((now + 60_000) / 60_000) * 60_000).toISOString(),
    minutes: '60',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function scheduleFromDraft(draft: ScheduleDraft): BackgroundSchedule {
  if (!draft.request.trim()) throw new Error('Опишите задачу расписания');
  if (!/^\d+$/.test(draft.minutes) || !Number.isSafeInteger(Number(draft.minutes)) || Number(draft.minutes) < 1)
    throw new Error('Интервал должен быть целым числом минут, не меньше 1');
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(draft.firstDue)) throw new Error('Укажите первый срок в ISO с Z или смещением часового пояса');
  const firstDue = Date.parse(draft.firstDue);
  const periodMs = Number(draft.minutes) * 60_000;
  if (!Number.isFinite(firstDue) || !Number.isSafeInteger(periodMs)) throw new Error('Проверьте первый срок и интервал');
  try {
    new Intl.DateTimeFormat('ru-RU', { timeZone: draft.timeZone }).format(firstDue);
  } catch {
    throw new Error('Укажите действующий часовой пояс, например Europe/Moscow');
  }
  return {
    id: draft.id,
    revision: (draft.expectedRevision ?? 0) + 1,
    enabled: draft.enabled,
    firstDue,
    periodMs,
    timeZone: draft.timeZone,
  };
}

export type SchedulesState = {
  items: BackgroundScheduleView[];
  draft: ScheduleDraft | null;
  preview: BackgroundSchedulePreview | null;
  choice: 'deny' | 'allowExact';
  busy: boolean;
  loading: boolean;
  error: string;
  listError: string;
  notice: string;
};

/** One controller belongs to exactly one mounted project. Responses never grant rights. */
export class SchedulesOperations {
  private state: SchedulesState = {
    items: [],
    draft: null,
    preview: null,
    choice: 'deny',
    busy: false,
    loading: false,
    error: '',
    listError: '',
    notice: '',
  };
  private listeners = new Set<() => void>();
  private alive = true;
  private editEpoch = 0;
  private readEpoch = 0;
  private previewEpoch = 0;

  constructor(
    readonly project: string,
    private api: BackgroundApi,
  ) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  dispose() {
    this.alive = false;
    this.listeners.clear();
  }
  private update(patch: Partial<SchedulesState>) {
    if (!this.alive) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  async refresh() {
    if (!this.alive || this.state.busy) return;
    const epoch = ++this.readEpoch;
    this.update({ loading: true });
    try {
      const items = await this.api.listBackgroundSchedules(this.project);
      if (epoch === this.readEpoch) this.update({ items, listError: '' });
    } catch (error) {
      if (epoch === this.readEpoch) this.update({ listError: message(error) });
    } finally {
      if (epoch === this.readEpoch) this.update({ loading: false });
    }
  }
  edit(view?: BackgroundScheduleView) {
    if (this.state.busy) return;
    this.editEpoch++;
    this.previewEpoch++;
    const schedule = view?.state.schedule;
    this.update({
      draft: schedule
        ? {
            id: schedule.id,
            expectedRevision: schedule.revision,
            request: view!.snapshot.request,
            enabled: schedule.enabled,
            firstDue: new Date(schedule.firstDue).toISOString(),
            minutes: String(schedule.periodMs / 60_000),
            timeZone: schedule.timeZone,
          }
        : newScheduleDraft(),
      preview: null,
      choice: 'deny',
      error: '',
      notice: '',
    });
  }
  change(patch: Partial<ScheduleDraft>) {
    if (this.state.busy || !this.state.draft) return;
    this.editEpoch++;
    this.previewEpoch++;
    this.update({ draft: { ...this.state.draft, ...patch }, preview: null, choice: 'deny', error: '', notice: '' });
  }
  cancel() {
    if (this.state.busy) return;
    this.editEpoch++;
    this.previewEpoch++;
    this.update({ draft: null, preview: null, choice: 'deny' });
  }
  choose(choice: 'deny' | 'allowExact') {
    if (!this.state.busy && this.state.preview) this.update({ choice });
  }
  async preview() {
    if (!this.alive || this.state.busy || !this.state.draft) return;
    const edit = this.editEpoch;
    const epoch = ++this.previewEpoch;
    const draft = this.state.draft;
    this.update({ preview: null, choice: 'deny', error: '' });
    try {
      scheduleFromDraft(draft);
      const preview = await this.api.previewBackgroundSchedule(this.project, draft.request.trim());
      if (edit === this.editEpoch && epoch === this.previewEpoch) {
        if (!sameProjectPath(preview.snapshot.project, this.project) || preview.snapshot.request !== draft.request.trim())
          throw new Error('Проверка вернула другой проект или задачу. Повторите проверку');
        this.update({ preview });
      }
    } catch (error) {
      if (edit === this.editEpoch && epoch === this.previewEpoch) this.update({ error: message(error) });
    }
  }
  private async mutate(action: () => Promise<string | void>) {
    if (!this.alive || this.state.busy) return;
    this.readEpoch++;
    this.previewEpoch++;
    this.update({ busy: true, loading: false, error: '', notice: '' });
    try {
      const notice = await action();
      this.update({ notice: notice ?? '' });
    } catch (error) {
      this.update({ error: message(error) });
    } finally {
      this.update({ busy: false });
      if (this.alive) await this.refresh();
    }
  }
  save() {
    const { draft, preview, choice } = this.state;
    if (!draft || !preview) return Promise.resolve();
    return this.mutate(async () => {
      try {
        await this.api.saveBackgroundSchedule(this.project, scheduleFromDraft(draft), draft.expectedRevision, preview, choice);
      } catch (error) {
        this.update({ preview: null, choice: 'deny' });
        throw error;
      }
      this.editEpoch++;
      this.update({ draft: null, preview: null, choice: 'deny' });
      return choice === 'allowExact'
        ? 'Расписание сохранено с разрешением показанной версии'
        : 'Расписание сохранено без разрешения запуска на хосте';
    });
  }
  run(view: BackgroundScheduleView, onRun: (dispatch: BackgroundDispatch) => void) {
    return this.mutate(async () => {
      const result = await this.api.runBackgroundSchedule(this.project, view.state.schedule.id, view.state.schedule.revision);
      if (this.alive) onRun(result);
      return `${result.joined ? 'Уже выполняется, открыт прогон' : 'Создан прогон'} ${result.runId}`;
    });
  }
  resume(view: BackgroundScheduleView) {
    return this.mutate(async () => {
      await this.api.resumeBackgroundSchedule(this.project, view.state.schedule.id, view.state.schedule.revision);
      return 'Причина паузы проверена. Расписание возобновлено';
    });
  }
  revoke(view: BackgroundScheduleView) {
    return this.mutate(async () => {
      await this.api.revokeBackgroundSchedule(this.project, view.state.schedule.id, view.state.schedule.revision);
      // An unsaved permission decision must not survive revocation.
      this.editEpoch++;
      this.update({ preview: null, choice: 'deny' });
      return 'Разрешение отозвано. Остановка активного прогона выполняется отдельно';
    });
  }
  stop(view: BackgroundScheduleView) {
    const runId = view.state.activeRunId;
    if (!runId) return Promise.resolve();
    return this.mutate(async () => {
      const next = await this.api.stopBackgroundScheduleRun(this.project, view.state.schedule.id, runId);
      return `Запрос остановки ${runId} обработан. ${next.state.activeRunId ? 'Прогон остаётся активным; завершение не подтверждено.' : 'Активной выдачи нет; результат команды смотрите в прогоне.'} ${next.state.reason ?? ''}`;
    });
  }
}

function message(error: unknown) {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}
