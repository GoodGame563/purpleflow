// Настройки инструментов, моделей и приложения; черновик правок — в useSettingsDraft.
import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { PillTabs } from '../../components/PillTabs';
import { Mark } from '../../components/Sidebar';
import { Button, Topbar } from '../../components/ui';
import { bridge } from '../../lib/api';
import { useStore, type SettingsTab } from '../../lib/store';
import { AppTab } from './AppTab';
import { ModelsTab } from './ModelsTab';
import { SetupDialog } from './SetupDialog';
import { ToolsTab } from './ToolsTab';
import { useSettingsDraft } from './useSettingsDraft';
import { useToolSetup } from './useToolSetup';

export function SettingsScreen() {
  const { state, saveSettings, go } = useStore();
  const s = state.settings;
  const draft = useSettingsDraft();
  const { saving, saved, error, save, allFound } = draft;
  const setup = useToolSetup(draft);
  const [setupClosed, setSetupClosed] = useState(false);
  const view = state.view;
  const requested = view.name === 'settings' ? view.tab : undefined;
  const wanted = requested === 'models' || requested === 'window' ? requested : 'tools';
  // Файл настроек не читается — onboarded в нём неизвестен: не принимаем это за первый запуск.
  const [tab, setTab] = useState<SettingsTab>(wanted);
  // Переход на другую вкладку, пока настройки уже открыты.
  useEffect(() => {
    setTab(wanted);
  }, [view, wanted]);

  const firstRun = Boolean(s && !s.onboarded && !s.unreadable);
  if (!s) return null;
  const first = firstRun;
  const tools = state.tools;

  const finish = async () => {
    await save();
    await saveSettings({ onboarded: true });
    // Проектов ещё нет — ведём к первому: выбор папки, сканирование, подключение.
    const projects = await bridge.core.listProjects().catch(() => null);
    go(projects && projects.length === 0 ? { name: 'start' } : { name: 'home' });
  };

  return (
    <div className="screen">
      {first ? (
        <div className="welcome drag">
          <Mark size={46} />
          <div>
            <h1>Настроим Harness</h1>
            <p>
              Задача пройдёт по стадиям: план, реализация, тесты, ревью другой моделью и ваша приёмка. Работают уже установленные агенты —
              claude, codex или opencode: проверим, что они найдены, и выберем модели.
            </p>
          </div>
        </div>
      ) : (
        <Topbar title="Настройки" sub="Инструменты, модели и вид приложения" />
      )}

      {s.unreadable && (
        <div className="banner b-amber">
          <TriangleAlert size={18} />
          <div>
            <strong>Файл настроек не читается</strong>
            <p>
              Скорее всего, у приложения нет к нему доступа. Пока показаны значения по умолчанию, а сохранить изменения нельзя — сам файл не
              тронут. Как только доступ появится, настройки подхватятся сами.
            </p>
          </div>
        </div>
      )}

      <div className="settings-tabs">
        <PillTabs<SettingsTab>
          className="tabs"
          value={tab}
          onChange={setTab}
          items={[
            { id: 'tools', label: 'Инструменты', extra: tools && !allFound ? <span className="tab-badge b-coral">!</span> : undefined },
            { id: 'models', label: 'Модели' },
            { id: 'window', label: 'Приложение' },
          ]}
        />
      </div>

      <div className="scroll">
        <div className="settings tab-enter" key={tab}>
          {tab === 'tools' && <ToolsTab draft={draft} setup={setup} />}
          {tab === 'models' && <ModelsTab draft={draft} />}
          {tab === 'window' && <AppTab />}
        </div>
      </div>

      {/* Настройки приложения применяются сразу. */}
      {(first || tab !== 'window') && (
        <footer className="actionbar">
          {error && <span className="actionbar-error">{error}</span>}
          {saved && <span className="actionbar-ok">Сохранено</span>}
          <span className="grow" />
          {first ? (
            <Button tone="primary" busy={saving} onClick={() => void finish()}>
              {allFound ? 'Готово, к задаче' : 'Сохранить и продолжить'}
            </Button>
          ) : (
            <Button tone="primary" busy={saving} onClick={() => void save()}>
              Сохранить
            </Button>
          )}
        </footer>
      )}

      {first && !setupClosed && (
        <SetupDialog draft={draft} setup={setup} onClose={() => setSetupClosed(true)} onFinish={() => void finish()} />
      )}
    </div>
  );
}
