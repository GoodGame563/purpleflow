import './style.css';
import { CLI_TOOLS, type CliId } from '../../shared/tools';
import type { InstallerUpdate, StepId, StepState } from '../../shared/types';

const api = window.installer;
const root = document.getElementById('root')!;
const steps = new Map<StepId, StepState>();
const wanted = new Set<CliId>(['claude', 'codex', 'openspec']);
let appWanted = true;
let loading = true;
let busy = false;
let error = '';
let copied = false;
let update: InstallerUpdate | null = null;
let updating = false;
let updateProgress = 0;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const state = (id: StepId): StepState => steps.get(id) ?? { id, status: 'unknown' };
const installed = (id: StepId) => ['ok', 'done'].includes(state(id).status);

function status(id: StepId) {
  const step = state(id);
  const labels = {
    unknown: 'Проверяем…',
    missing: 'Будет установлен',
    ok: 'Установлен',
    done: 'Готово',
    running: 'Устанавливаем…',
    waiting: 'Ждём подтверждения',
    failed: 'Ошибка',
  };
  return `<span class="status ${step.status}" role="status">${esc(step.detail || labels[step.status])}</span>${step.progress !== undefined && step.status === 'running' ? `<progress max="1" value="${step.progress}" aria-label="Ход скачивания"></progress>` : ''}`;
}

function row(id: StepId, title: string, hint: string, selected: boolean) {
  return `<label class="tool"><input type="checkbox" data-tool="${id}" ${selected || installed(id) ? 'checked' : ''} ${loading || busy || updating || installed(id) ? 'disabled' : ''}><span class="tool-body"><strong>${title}</strong><span class="hint">${esc(hint)}</span>${status(id)}</span></label>`;
}

function render() {
  const pending =
    (appWanted && !installed('harness')) || [...wanted].some((id) => !installed(id)) || !installed('node') || !installed('git');
  root.innerHTML = `<header class="drag"><span class="eyebrow">ЛИЧНОЕ РАБОЧЕЕ ОКРУЖЕНИЕ</span><h1>Установщик Harness</h1><p>Выберите приложение и инструменты. Вход в каждый CLI выполняется отдельно через вашу подписку или собственный ключ.</p></header>
    <div class="scroll">
    ${update ? `<section class="update"><div><strong>Доступен установщик ${esc(update.version)}</strong><span>${updating ? `Скачиваем: ${Math.round(updateProgress * 100)}%` : 'Обновление из персонального репозитория'}</span></div><button data-act="update" ${updating || busy || loading ? 'disabled' : ''}>Обновить</button></section>` : ''}
    <h2>Окружение</h2><div class="requirements"><div><strong>Node.js</strong>${status('node')}</div><div><strong>Git</strong>${status('git')}</div></div>
    <h2>Приложение</h2><div class="tools">${row('harness', 'Harness', 'Последний выпуск GoodGame563/purpleflow', appWanted)}</div>
    <h2>Инструменты</h2><div class="tools">${CLI_TOOLS.map((tool) => row(tool.id, tool.title, tool.pkg, wanted.has(tool.id))).join('')}</div>
    <p class="hint explanation">Установленные инструменты сохраняются. Настройки моделей, ключи и конфигурации редакторов вы задаёте в самих инструментах.</p></div>
    <footer>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}<div class="actions"><button class="primary" data-act="install" ${loading || busy || updating || !pending ? 'disabled' : ''}>${loading ? 'Проверяем…' : busy ? 'Устанавливаем…' : pending ? 'Установить выбранное' : 'Всё установлено'}</button>${installed('harness') ? `<button data-act="launch" ${busy || updating ? 'disabled' : ''}>Открыть Harness</button>` : ''}</div><div class="links"><button data-act="check" ${busy || loading || updating ? 'disabled' : ''}>Проверить снова</button><button data-act="downloads">Выпуски на GitHub</button><button data-act="report">${copied ? 'Отчёт скопирован' : 'Скопировать отчёт'}</button></div></footer>`;
}

async function check() {
  loading = true;
  render();
  try {
    for (const step of await api.check()) steps.set(step.id, step);
  } catch (e) {
    error = `Не удалось проверить окружение: ${(e as Error).message}`;
  } finally {
    loading = false;
    render();
  }
}

root.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  if (input.dataset.tool === 'harness') appWanted = input.checked;
  else if (CLI_TOOLS.some((tool) => tool.id === input.dataset.tool)) {
    const id = input.dataset.tool as CliId;
    if (input.checked) wanted.add(id);
    else wanted.delete(id);
  }
  render();
});

root.addEventListener('click', async (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
  if (!button || button.disabled) return;
  error = '';
  try {
    switch (button.dataset.act) {
      case 'install':
        busy = true;
        render();
        for (const step of (
          await api.apply({ harness: appWanted && !installed('harness'), tools: [...wanted].filter((id) => !installed(id)) })
        ).steps)
          steps.set(step.id, step);
        break;
      case 'launch': {
        const result = await api.launch();
        if (!result.ok) error = result.error || 'Не удалось открыть Harness.';
        break;
      }
      case 'check':
        await check();
        break;
      case 'downloads':
        await api.openDownloads();
        break;
      case 'report':
        await api.copyReport();
        copied = true;
        break;
      case 'update': {
        updating = true;
        render();
        const result = await api.selfUpdate.apply();
        if (!result.ok) error = result.error;
        else if (!result.relaunched) error = `Обновление открыто: ${result.path}`;
        break;
      }
    }
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
    updating = false;
    render();
  }
});

api.onStep((step) => {
  steps.set(step.id, step);
  render();
});
api.selfUpdate.onProgress((progress) => {
  updateProgress = progress;
  render();
});
void check();
void api.selfUpdate
  .check()
  .then((found) => {
    update = found;
    render();
  })
  .catch(() => {});
