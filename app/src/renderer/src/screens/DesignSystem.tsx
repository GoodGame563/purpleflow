// Вкладка «Система»: токены макета (цвета, числа, шрифты), темы и стили текста. Меняешь значение —
// меняется весь макет; правки — операциями, одна правка — один ⌘Z.
import { useMemo, useState, type ReactNode } from 'react';
import { FileCode, Library, Link2, Moon, Plus, Trash2, Type, X } from 'lucide-react';
import type { DesignOp, PenNode, RawPen } from '@purpleflow/design';
import { pathOf } from '../lib/designDoc';
import {
  cleanName,
  deleteToken,
  freeName,
  renameToken,
  retarget,
  tokenValue,
  styleFromText,
  styleOfVars,
  textStyles,
  tokensOf,
  usages,
  valueForTheme,
  withThemeValue,
  type Token,
  type TokenType,
} from '../lib/designTokens';
import { ColorField, NumField, TextField } from './DesignInspector';
import { DesignLint } from './DesignLint';

const DEFAULTS: Record<TokenType, unknown> = { color: '#8A74EE', number: 16, string: 'Inter', boolean: true };
const GROUPS: { type: TokenType; title: string; add: string; base: string }[] = [
  { type: 'color', title: 'Цвета', add: 'Цвет', base: 'color' },
  { type: 'number', title: 'Числа', add: 'Число', base: 'size' },
  { type: 'string', title: 'Шрифты и строки', add: 'Строка', base: 'font' },
];

/**
 * Набор токенов одного файла: макета или его общей системы (alias — её псевдоним в макете). Правки токенов —
 * в этот файл (commit); ссылки из макета на системные токены — в макет (commitMock).
 */
function TokenSet({
  raw,
  version,
  selected,
  commit,
  alias,
  mock,
  commitMock,
  themesHere = true,
}: {
  raw: RawPen | null;
  /** Меняется с каждой правкой: пересчитать токены и их использование. */
  version: unknown;
  selected: PenNode | null;
  commit: (ops: DesignOp[]) => void;
  alias?: string;
  mock?: RawPen | null;
  commitMock?: (ops: DesignOp[]) => void;
  /** Показывать темы этого файла (у токенов макета при общей системе — не нужно). */
  themesHere?: boolean;
}) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- raw меняется на месте, version — признак правки
  const tokens = useMemo(() => tokensOf(raw), [raw, version]);
  const used = useMemo(() => {
    const own = usages(raw);
    if (!alias || !mock) return own;
    // Системные токены используются в макете — «$ds:имя».
    for (const [k, n] of usages(mock))
      if (k.startsWith(`${alias}:`)) own.set(k.slice(alias.length + 1), (own.get(k.slice(alias.length + 1)) ?? 0) + n);
    return own;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, mock, alias, version]);
  const styles = useMemo(() => textStyles(tokens), [tokens]);
  const themes = (raw?.themes ?? {}) as Record<string, string[]>;
  const axis = Object.keys(themes)[0] ?? null;
  const values = axis ? themes[axis] : [];
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [styleName, setStyleName] = useState<string | null>(null);

  if (!raw) return null;
  const setValue = (t: Token, themeValue: string | null, v: unknown) =>
    commit([{ op: 'var', name: t.name, value: { type: t.type, value: withThemeValue(t, axis, values, themeValue, v) } }]);
  const add = (type: TokenType, base: string) => {
    const name = freeName(raw, base);
    commit([{ op: 'var', name, value: { type, value: DEFAULTS[type] } }]);
    setEditing(name);
  };
  const rename = (t: Token, to: string) => {
    setEditing(null);
    const name = cleanName(to);
    if (!name || name === t.name) return;
    if (raw.variables && name in raw.variables) return;
    commit(renameToken(raw, t, name));
    if (alias && mock && commitMock) commitMock(retarget(mock, `${alias}:${t.name}`, `$${alias}:${name}`));
  };
  const remove = (t: Token) => {
    setDeleting(null);
    commit(deleteToken(raw, t));
    if (alias && mock && commitMock) commitMock(retarget(mock, `${alias}:${t.name}`, tokenValue(t)));
  };
  const text = selected?.type === 'text' ? selected : null;

  return (
    <>
      {themesHere && (
        <DsGroup
          title="Темы"
          action={
            axis ? null : (
              <button
                type="button"
                className="insp-icon-btn"
                aria-label="Добавить тёмную тему"
                title="Добавить тёмную тему"
                onClick={() => commit([{ op: 'themes', value: { mode: ['light', 'dark'] } }])}
              >
                <Moon size={14} />
              </button>
            )
          }
        >
          {axis ? (
            <>
              <p className="ds-note">
                У цветов — значение для каждой темы. Тему фрейма выбирают в его свойствах; по умолчанию —{' '}
                {(THEME_NAMES[values[0]] ?? values[0]).toLowerCase()}.
              </p>
              <div className="ds-theme">
                {values.map((v) => (
                  <span key={v} className="ds-chip">
                    {THEME_NAMES[v] ?? v}
                  </span>
                ))}
                <button type="button" className="ds-link" onClick={() => commit([{ op: 'themes', value: null }])}>
                  Убрать темы
                </button>
              </div>
            </>
          ) : (
            <p className="ds-note">Одна тема. Тёмная — кнопкой справа: у цветов появится второе значение.</p>
          )}
        </DsGroup>
      )}

      {GROUPS.map((g) => {
        const list = tokens.filter((t) => t.type === g.type && !/^text-.+-(family|size|weight|line|tracking)$/.test(t.name));
        return (
          <DsGroup
            key={g.type}
            title={`${g.title}${list.length ? ` · ${list.length}` : ''}`}
            action={
              <button
                type="button"
                className="insp-icon-btn"
                aria-label={`Добавить: ${g.add.toLowerCase()}`}
                title={`Добавить: ${g.add.toLowerCase()}`}
                onClick={() => add(g.type, g.base)}
              >
                <Plus size={14} />
              </button>
            }
          >
            {!list.length && <p className="ds-note">Пока нет.</p>}
            {g.type === 'color' && axis && list.length > 0 && (
              <div className="ds-theme-cols" aria-hidden>
                {values.map((v) => (
                  <span key={v}>{THEME_NAMES[v] ?? v}</span>
                ))}
              </div>
            )}
            <ul className="ds-list" aria-label={g.title}>
              {list.map((t) => (
                <li key={t.name} className="ds-row">
                  {editing === t.name ? (
                    <input
                      className="ds-name-edit"
                      aria-label="Имя токена"
                      autoFocus
                      defaultValue={t.name}
                      onFocus={(e) => e.target.select()}
                      onBlur={(e) => rename(t, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        if (e.key === 'Escape') setEditing(null);
                      }}
                    />
                  ) : (
                    <button type="button" className="ds-name" title="Переименовать" onClick={() => setEditing(t.name)}>
                      ${t.name}
                    </button>
                  )}
                  <span className="ds-uses" title="Сколько раз используется">
                    {used.get(t.name) ?? 0}
                  </span>
                  <div className="ds-values">
                    {(g.type === 'color' && axis ? values : [null]).map((tv) => (
                      <TokenValue key={tv ?? '-'} token={t} theme={tv} axis={axis} onCommit={(v) => setValue(t, tv, v)} />
                    ))}
                  </div>
                  {deleting === t.name ? (
                    <span className="ds-confirm">
                      <button type="button" className="ds-link is-danger" onClick={() => remove(t)}>
                        Удалить
                      </button>
                      <button type="button" className="insp-icon-btn" aria-label="Не удалять" onClick={() => setDeleting(null)}>
                        <X size={13} />
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="insp-icon-btn ds-del"
                      aria-label={`Удалить $${t.name}`}
                      title={used.get(t.name) ? 'Удалить — там, где он стоял, останется его значение' : 'Удалить'}
                      onClick={() => setDeleting(t.name)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </DsGroup>
        );
      })}

      <DsGroup title={`Стили текста${styles.length ? ` · ${styles.length}` : ''}`}>
        {!styles.length && <p className="ds-note">Стиль — набор токенов текста: шрифт, кегль, начертание, интерлиньяж.</p>}
        <ul className="ds-list" aria-label="Стили текста">
          {styles.map((s) => {
            const val = (prop: string) => {
              const t = tokens.find((x) => x.name === s.props[prop]);
              return t ? valueForTheme(t, null, null) : undefined;
            };
            const size = Number(val('fontSize') ?? 14);
            return (
              <li key={s.name} className="ds-row ds-style">
                <span
                  className="ds-style-sample"
                  style={{
                    fontFamily: String(val('fontFamily') ?? 'inherit'),
                    fontWeight: String(val('fontWeight') ?? 400),
                    fontSize: Math.min(22, Math.max(11, size)),
                  }}
                >
                  Aa
                </span>
                <span className="ds-style-name">{s.name}</span>
                <span className="ds-uses">
                  {size}
                  {val('lineHeight') ? ` / ${String(val('lineHeight'))}` : ''}
                  {val('fontWeight') ? ` · ${String(val('fontWeight'))}` : ''}
                </span>
              </li>
            );
          })}
        </ul>
        {text && !styleOfVars(text.$.vars) && (
          <div className="ds-new-style">
            {styleName === null ? (
              <button type="button" className="insp-add" onClick={() => setStyleName('')}>
                <Type size={13} /> Стиль из выделенного текста
              </button>
            ) : (
              <TextField
                label="Имя стиля"
                glyph={<Type size={12} />}
                value={styleName}
                placeholder="h1, body, caption…"
                onCommit={(v) => {
                  const name = cleanName(v);
                  setStyleName(null);
                  if (!name) return;
                  const st = styleFromText(pathOf(text), name, text, alias);
                  if (alias && commitMock) {
                    commit(st.vars);
                    commitMock(st.bind);
                  } else commit([...st.vars, ...st.bind]);
                }}
              />
            )}
          </div>
        )}
      </DsGroup>
    </>
  );
}

/**
 * Вкладка «Система». Есть общая система (библиотека .lib.pen рядом с макетом) — она сверху, для всех макетов
 * папки; свои токены макета — ниже, их можно перенести в общую. Нет — токены макета и кнопка создать общую.
 */
export function DesignSystem({
  mock,
  version,
  selected,
  commit,
  library,
  missing,
  candidates,
  onCreate,
  onConnect,
  onExtract,
  imports,
  frame,
  onSelect,
  onExportTokens,
}: {
  /** Выгрузить токены для кода (CSS-переменные, тема Tailwind, JSON). */
  onExportTokens: (format: 'css' | 'tailwind' | 'json') => void;
  /** Библиотеки макета по псевдониму — для проверки. */
  imports: Record<string, RawPen>;
  /** Фрейм верхнего уровня выделенного — проверить его одного, задать строгость. */
  frame: PenNode | null;
  onSelect: (path: string) => void;
  mock: RawPen | null;
  version: unknown;
  selected: PenNode | null;
  commit: (ops: DesignOp[]) => void;
  library: { alias: string; file: string; raw: RawPen; commit: (ops: DesignOp[]) => void } | null;
  missing: string[];
  candidates: string[];
  onCreate: () => void;
  onConnect: (file: string) => void;
  onExtract: () => void;
}) {
  if (!mock) return null;
  const local = Object.keys(mock.variables ?? {}).length + Object.keys((mock.themes as object) ?? {}).length;
  const base = (f: string) => f.split(/[\\/]/).pop() ?? f;
  return (
    <div className="ds-panel">
      {library ? (
        <div className="ds-lib">
          <Library size={15} />
          <div>
            <strong>Общая система</strong>
            <span title={library.file}>{base(library.file)} · для всех макетов, где она подключена</span>
          </div>
        </div>
      ) : (
        <div className="ds-lib is-empty">
          <Library size={15} />
          <div>
            <strong>Общая система</strong>
            <span>
              {missing.length
                ? `Не найдена: ${missing.map(decodeURIComponent).join(', ')}`
                : 'Токены, темы и стили — одни на все макеты папки. Хранится рядом с макетом, Pen её тоже понимает.'}
            </span>
            {candidates.length ? (
              candidates.map((f) => (
                <button key={f} type="button" className="insp-add" onClick={() => onConnect(f)}>
                  <Link2 size={13} /> Подключить {base(f)}
                </button>
              ))
            ) : (
              <button type="button" className="insp-add" onClick={onCreate}>
                <Plus size={13} /> {local ? 'Создать из токенов этого макета' : 'Создать общую систему'}
              </button>
            )}
          </div>
        </div>
      )}
      <TokensExport onExport={onExportTokens} />
      <DesignLint mock={mock} imports={imports} version={version} frame={frame} commit={commit} library={library} onSelect={onSelect} />
      {library && (
        <TokenSet
          raw={library.raw}
          version={version}
          selected={selected}
          commit={library.commit}
          alias={library.alias}
          mock={mock}
          commitMock={commit}
        />
      )}
      {(!library || local > 0) && (
        <>
          {library && (
            <div className="ds-local-head">
              <h4>Только в этом макете</h4>
              <button type="button" className="ds-link" onClick={onExtract}>
                Перенести в общую систему
              </button>
            </div>
          )}
          <TokenSet raw={mock} version={version} selected={library ? null : selected} commit={commit} themesHere={!library} />
        </>
      )}
    </div>
  );
}

const THEME_NAMES: Record<string, string> = { light: 'Светлая', dark: 'Тёмная' };

function DsGroup({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="ds-group">
      <header className="ds-group-head">
        <h4>{title}</h4>
        {action}
      </header>
      {children}
    </section>
  );
}

/** Значение токена (для темы, если она есть): цвет — образцом и hex, число и строка — полем. */
function TokenValue({
  token,
  theme,
  axis,
  onCommit,
}: {
  token: Token;
  theme: string | null;
  axis: string | null;
  onCommit: (v: unknown) => void;
}) {
  const v = valueForTheme(token, axis, theme);
  const label = `$${token.name}${theme ? ` (${THEME_NAMES[theme] ?? theme})` : ''}`;
  if (token.type === 'color')
    return <ColorField label={label} value={typeof v === 'string' ? v : '#000000'} onCommit={(x) => x && onCommit(x)} bare />;
  if (token.type === 'number')
    return (
      <NumField
        label={label}
        glyph="#"
        value={typeof v === 'number' ? v : Number(v) || 0}
        step={Number.isInteger(v) ? 1 : 0.1}
        onCommit={onCommit}
      />
    );
  return <TextField label={label} value={String(v ?? '')} onCommit={(x) => onCommit(x)} />;
}

/** «Токены для кода»: выгрузить в проект CSS-переменные, тему Tailwind или JSON — в макете и в коде одни имена. */
function TokensExport({ onExport }: { onExport: (format: 'css' | 'tailwind' | 'json') => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ds-export">
      <button type="button" className="insp-add" aria-expanded={open} onClick={() => setOpen(!open)}>
        <FileCode size={13} /> Токены для кода…
      </button>
      {open && (
        <div className="ds-export-row">
          {(
            [
              ['css', 'CSS-переменные'],
              ['tailwind', 'Тема Tailwind'],
              ['json', 'JSON'],
            ] as const
          ).map(([f, label]) => (
            <button
              key={f}
              type="button"
              className="ds-chip is-btn"
              onClick={() => {
                setOpen(false);
                onExport(f);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
