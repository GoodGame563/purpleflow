// Вкладка «Макет» в чате: макет, по которому верстают, — на холсте только для просмотра. Выделил блок —
// «В чат» (или ⌘C → ⌘V в поле) кладёт указатель на него чипом «⌖…»: агент получит адрес узла и сверстает именно его.
import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, Maximize, MessageSquarePlus, PenTool, Plus, X } from 'lucide-react';
import type { ChatFile } from '@purpleflow/core';
import type { PenDocument, PenNode, RawPen } from '@purpleflow/design';
import { bridge, cleanErr } from '../lib/api';
import { buildDoc } from '../lib/designDoc';
import { closeLibs, importsOf, openLibs, type Lib } from '../lib/designLibs';
import { blockRef } from '../lib/designRef';
import { DesignResources } from '../lib/designResources';
import { DesignCanvas, type DesignCanvasApi } from '../components/DesignCanvas';
import { Button } from '../components/ui';
import { Select } from '../components/Dropdown';
import { TYPE_NAMES } from './DesignInspector';

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || p;

export function ChatDesignPane({ chat, onRef }: { chat: ChatFile; onRef: (ref: { label: string; full: string }) => void }) {
  const mockups = useMemo(() => chat.mockups ?? [], [chat.mockups]);
  const [active, setActive] = useState<string | null>(mockups[0] ?? null);
  const [adding, setAdding] = useState(false);
  // Только что подключённый макет ещё не дошёл до чата — не сбрасываем выбор, пока он не появится в списке.
  const pending = useRef<string | null>(null);
  useEffect(() => {
    if (pending.current && !mockups.includes(pending.current)) return;
    pending.current = null;
    if (!active || !mockups.includes(active)) setActive(mockups[0] ?? null);
  }, [mockups, active]);
  const attach = (file: string) => {
    setAdding(false);
    pending.current = file;
    setActive(file);
    if (!mockups.includes(file)) void bridge.core.updateChat(chat.id, { mockups: [...mockups, file] }).catch(() => {});
  };
  if (!active || adding)
    return <MockupPicker projectPath={chat.projectPath} onPick={attach} onCancel={mockups.length ? () => setAdding(false) : undefined} />;
  return (
    <MockupView
      key={active}
      file={active}
      files={mockups}
      onSwitch={setActive}
      onAdd={() => setAdding(true)}
      onDetach={() => void bridge.core.updateChat(chat.id, { mockups: mockups.filter((m) => m !== active) }).catch(() => {})}
      onRef={onRef}
    />
  );
}

/** Выбор макета: макеты проекта или файл с диска — он подключается к чату. */
function MockupPicker({ projectPath, onPick, onCancel }: { projectPath?: string; onPick: (f: string) => void; onCancel?: () => void }) {
  const [files, setFiles] = useState<{ path: string }[] | null>(projectPath ? null : []);
  useEffect(() => {
    if (!projectPath) return;
    let live = true;
    void bridge.core
      .listDesignFiles(projectPath)
      .then((f) => live && setFiles(f))
      .catch(() => live && setFiles([]));
    return () => {
      live = false;
    };
  }, [projectPath]);
  const fromDisk = async () => {
    const f = await bridge.pickDesign(projectPath);
    if (f) onPick(f);
  };
  return (
    <div className="chat-design-pick">
      <PenTool size={22} />
      <p>
        Макет, по которому верстаете: выделите блок — и он уйдёт в чат указателем, агент возьмёт его размеры, отступы и цвета из макета.
      </p>
      {files === null && <p className="muted">Ищу макеты в проекте…</p>}
      {!!files?.length && (
        <ul className="design-files" aria-label="Макеты проекта">
          {files
            .filter((f) => !/\.lib\.pen$/i.test(f.path))
            .map((f) => (
              <li key={f.path}>
                <button type="button" onClick={() => onPick(projectPath ? `${projectPath}/${f.path}` : f.path)}>
                  <PenTool size={14} />
                  <span>{baseName(f.path)}</span>
                  <span className="muted">{f.path}</span>
                </button>
              </li>
            ))}
        </ul>
      )}
      <div className="chat-design-pick-actions">
        <Button tone="quiet" icon={<FolderOpen size={14} />} onClick={() => void fromDisk()}>
          Открыть макет…
        </Button>
        {onCancel && (
          <Button tone="quiet" onClick={onCancel}>
            Отмена
          </Button>
        )}
      </div>
    </div>
  );
}

/** Холст макета только для просмотра: фреймы, выделение, указатель на блок. */
function MockupView({
  file,
  files,
  onSwitch,
  onAdd,
  onDetach,
  onRef,
}: {
  file: string;
  files: string[];
  onSwitch: (f: string) => void;
  onAdd: () => void;
  onDetach: () => void;
  onRef: (ref: { label: string; full: string }) => void;
}) {
  const [doc, setDoc] = useState<PenDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState<PenNode | null>(null);
  const [copied, setCopied] = useState(false);
  const api = useRef<DesignCanvasApi>(null);
  const resources = useMemo(() => new DesignResources(dirName(file), () => setTick((t) => t + 1)), [file]);
  const fitted = useRef(false);

  // Макет и его общая система — у хозяина документа; правят их в «Дизайне» — здесь перерисовываем.
  useEffect(() => {
    let live = true;
    let raw: RawPen | null = null;
    let libs: Lib[] = [];
    const rebuild = async () => {
      if (!raw) return;
      const d = await buildDoc(raw, resources, undefined, importsOf(libs));
      if (!live) return;
      setDoc(d);
      setSelected((s) => (s?.id ? (find(d.children, s.id) ?? null) : null));
    };
    const load = async () => {
      try {
        raw = (await bridge.design.open(file)).raw as unknown as RawPen;
        closeLibs(libs);
        libs = (await openLibs(file, raw)).libs;
        await rebuild();
      } catch (e) {
        if (live) setError(cleanErr(e));
      }
    };
    void load();
    const off = bridge.design.onEvent((e) => {
      if (e.type === 'focus') return;
      if (e.file === file || libs.some((l) => l.file === e.file)) void (e.file === file ? load() : rebuild());
    });
    return () => {
      live = false;
      off();
      void bridge.design.close(file).catch(() => {});
      closeLibs(libs);
      resources.dispose();
    };
  }, [file, resources]);
  useEffect(() => {
    if (!doc || fitted.current) return;
    fitted.current = true;
    requestAnimationFrame(() => api.current?.fitAll());
  }, [doc]);

  const ref = selected ? blockRef(selected, file) : null;
  const send = () => ref && onRef(ref);
  const copy = async () => {
    if (!ref) return;
    // Тот же формат, что у ⌘C в «Дизайне»: ⌘V в поле чата вставит чип.
    await navigator.clipboard.writeText(JSON.stringify({ purpleflowRef: ref }));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  if (error)
    return (
      <div className="chat-design-pick">
        <p className="muted">Макет не открылся: {error}</p>
        <Button tone="quiet" onClick={onDetach}>
          Отключить макет
        </Button>
      </div>
    );
  return (
    <div
      className="chat-design"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && ref) {
          e.preventDefault();
          void copy();
        }
        if (e.key === 'Escape') setSelected(null);
      }}
    >
      <div className="chat-design-bar">
        <Select<string>
          className="insp-select"
          ariaLabel="Макет"
          value={file}
          options={files.map((f) => ({ value: f, label: baseName(f), hint: f }))}
          onChange={onSwitch}
        />
        {doc && doc.children.length > 0 && (
          <Select<string>
            className="insp-select"
            ariaLabel="Фрейм"
            value=""
            options={[{ value: '', label: 'Фрейм…' }, ...doc.children.map((n) => ({ value: n.id ?? '', label: n.name ?? n.id ?? n.type }))]}
            onChange={(id) => {
              const n = doc.children.find((x) => x.id === id);
              if (n) {
                api.current?.fitNode(n);
                setSelected(n);
              }
            }}
          />
        )}
        <span className="grow" />
        <button
          type="button"
          className="insp-icon-btn"
          aria-label="Показать всё"
          title="Показать всё"
          onClick={() => api.current?.fitAll()}
        >
          <Maximize size={14} />
        </button>
        <button type="button" className="insp-icon-btn" aria-label="Ещё макет" title="Подключить ещё макет" onClick={onAdd}>
          <Plus size={14} />
        </button>
        <button type="button" className="insp-icon-btn" aria-label="Отключить макет" title="Отключить макет от чата" onClick={onDetach}>
          <X size={14} />
        </button>
      </div>
      <div className="chat-design-canvas">
        {doc && <DesignCanvas ref={api} doc={doc} resources={resources} selected={selected} onSelect={setSelected} tick={tick} />}
      </div>
      <div className={`chat-design-foot ${selected ? 'is-on' : ''}`}>
        {selected ? (
          <>
            <span className="chat-design-sel">
              <strong>{TYPE_NAMES[selected.type] ?? selected.type}</strong>
              {selected.name ? ` «${selected.name}»` : ''}
              <span className="muted">
                {' '}
                · {Math.round(selected.$.w)}×{Math.round(selected.$.h)}
              </span>
            </span>
            <button type="button" className="ds-link" onClick={() => void copy()} title="Скопировать указатель (⌘C) — ⌘V в поле чата">
              {copied ? 'Скопировано' : '⌘C'}
            </button>
            <Button tone="primary" icon={<MessageSquarePlus size={14} />} onClick={send}>
              В чат
            </Button>
          </>
        ) : (
          <span className="muted">Выделите блок, который верстать, — он уйдёт в чат указателем.</span>
        )}
      </div>
    </div>
  );
}

function find(list: PenNode[] | undefined, id: string): PenNode | undefined {
  for (const n of list ?? []) {
    if (n.id === id) return n;
    const r = find(n.children, id);
    if (r) return r;
  }
}
