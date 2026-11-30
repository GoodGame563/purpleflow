// «Проверка» во вкладке «Система»: где в макете значения вписаны прямо, хотя для них есть токен (или почти такой
// же), и какие значения повторяются без токена. Найденное — группами по значению: привязать одной правкой.
import { useMemo, useState } from 'react';
import { ChevronRight, Diamond, Plus, ScanSearch, Wand2 } from 'lucide-react';
import {
  fixOps,
  lintDesign,
  lintMode,
  rawValues,
  tokensForLint,
  type DesignOp,
  type LintIssue,
  type PenNode,
  type RawPen,
} from '@purpleflow/design';
import { cleanName, freeName } from '../lib/designTokens';
import { Button } from '../components/ui';

type Group = { key: string; kind: 'exact' | 'near'; prop: string; value: string | number; token: string; issues: LintIssue[] };

const PROP_NAMES: Record<string, string> = {
  fill: 'заливка',
  stroke: 'обводка',
  effect: 'тень',
  fontSize: 'кегль',
  cornerRadius: 'скругление',
  gap: 'отступ',
  padding: 'поля',
  strokeWidth: 'толщина',
  fontFamily: 'шрифт',
  fontWeight: 'начертание',
};
const BASE: Record<string, string> = {
  fill: 'color',
  stroke: 'border-color',
  effect: 'shadow-color',
  fontSize: 'font-size',
  cornerRadius: 'radius',
  gap: 'space',
  padding: 'space',
  strokeWidth: 'border-width',
  fontFamily: 'font',
  fontWeight: 'font-weight',
};

export function DesignLint({
  mock,
  imports,
  version,
  frame,
  commit,
  library,
  onSelect,
}: {
  mock: RawPen;
  imports: Record<string, RawPen>;
  version: unknown;
  /** Фрейм верхнего уровня выделенного блока: проверить только его, задать ему строгость. */
  frame: PenNode | null;
  commit: (ops: DesignOp[]) => void;
  /** Общая система: новые токены — в неё (её commit и псевдоним). */
  library: { alias: string; raw: RawPen; commit: (ops: DesignOp[]) => void } | null;
  onSelect: (path: string) => void;
}) {
  const [on, setOn] = useState(false);
  const [scope, setScope] = useState<'all' | 'frame'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const root = scope === 'frame' && frame?.id ? frame.id : undefined;
  const issues = useMemo(
    () => (on ? lintDesign(mock, tokensForLint(mock as never, imports as never), { root }) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- исходник меняется на месте, version — признак правки
    [on, mock, imports, root, version],
  );
  const groups = useMemo(() => {
    const m = new Map<string, Group>();
    for (const i of issues) {
      if (i.kind === 'raw' || !i.token) continue;
      const key = `${i.kind}|${i.prop}|${String(i.value).toUpperCase()}|${i.token}`;
      const g = m.get(key) ?? { key, kind: i.kind, prop: i.prop, value: i.value, token: i.token, issues: [] };
      g.issues.push(i);
      m.set(key, g);
    }
    return [...m.values()].sort((a, b) => b.issues.length - a.issues.length);
  }, [issues]);
  const raws = useMemo(() => rawValues(issues).slice(0, 15), [issues]);
  const exact = groups.filter((g) => g.kind === 'exact');
  const near = groups.filter((g) => g.kind === 'near');
  const count = (l: Group[]) => l.reduce((s, g) => s + g.issues.length, 0);
  const fix = (l: Group[]) =>
    commit(
      fixOps(
        mock,
        l.flatMap((g) => g.issues),
      ),
    );
  const free = frame ? lintMode(frame as never) === 'free' : false;

  /** Значение без токена — в новый токен (в общую систему, если она есть) и привязать все его места. */
  const makeToken = (r: { type: string; value: string | number; props: string[] }, name: string) => {
    const target = library?.raw ?? mock;
    const n = freeName(target, cleanName(name) || BASE[r.props[0]] || 'token');
    const ref = library ? `${library.alias}:${n}` : n;
    const v: DesignOp = { op: 'var', name: n, value: { type: r.type, value: r.value } };
    const same = (i: LintIssue) => i.kind === 'raw' && String(i.value).toUpperCase() === String(r.value).toUpperCase() && i.type === r.type;
    const binds = fixOps(mock, issues.filter(same), () => ref);
    if (library) {
      library.commit([v]);
      commit(binds);
    } else commit([v, ...binds]);
  };

  if (!on)
    return (
      <div className="ds-lint">
        <Button tone="quiet" icon={<ScanSearch size={14} />} onClick={() => setOn(true)}>
          Проверить согласованность
        </Button>
      </div>
    );

  const swatch = (type: string, value: string | number) =>
    type === 'color' ? (
      <span className="insp-token-swatch" style={{ background: String(value) }} />
    ) : (
      <span className="ds-lint-num">{String(value)}</span>
    );

  return (
    <section className="ds-lint is-on" aria-label="Проверка">
      <header className="ds-group-head">
        <h4>Проверка</h4>
        <button type="button" className="ds-link" onClick={() => setOn(false)}>
          Скрыть
        </button>
      </header>
      {frame && (
        <div className="ds-lint-scope">
          <div
            className="insp-seg"
            role="radiogroup"
            aria-label="Что проверять"
            style={{ ['--n' as string]: 2, ['--i' as string]: scope === 'all' ? 0 : 1 }}
          >
            <span className="insp-seg-thumb" aria-hidden />
            {(
              [
                ['all', 'Весь макет'],
                ['frame', `«${frame.name ?? frame.id}»`],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={scope === v}
                className={scope === v ? 'is-on' : ''}
                onClick={() => setScope(v)}
              >
                <span className="insp-seg-text ds-ellipsis">{label}</span>
              </button>
            ))}
          </div>
          <label className="insp-check" title="Обложки, промо, эксперименты — без проверки">
            <input
              type="checkbox"
              checked={free}
              onChange={() => {
                const meta = { ...((frame.metadata as Record<string, unknown> | undefined) ?? {}) };
                if (free) delete meta.lint;
                else Object.assign(meta, { type: meta.type ?? 'purpleflow', lint: 'free' });
                const keep = Object.keys(meta).some((k) => k !== 'type' || meta.type !== 'purpleflow');
                commit([{ op: 'set', path: frame.id!, props: { metadata: keep ? meta : null } }]);
              }}
            />
            Фрейм свободный — не проверять
          </label>
        </div>
      )}

      {!groups.length && !raws.length && <p className="ds-note">Всё по системе: вписанных значений, для которых есть токен, нет.</p>}

      {[
        { list: exact, title: 'Совпадают с токеном', all: 'Привязать все' },
        { list: near, title: 'Почти совпадают', all: 'Привязать к ближайшим' },
      ].map(
        (sec) =>
          sec.list.length > 0 && (
            <div key={sec.title} className="ds-lint-sec">
              <div className="ds-lint-sec-head">
                <span>
                  {sec.title} · {count(sec.list)}
                </span>
                <button type="button" className="ds-link" onClick={() => fix(sec.list)}>
                  <Wand2 size={12} /> {sec.all}
                </button>
              </div>
              <ul className="ds-list" aria-label={sec.title}>
                {sec.list.slice(0, 30).map((g) => (
                  <li key={g.key} className="ds-lint-row">
                    <button
                      type="button"
                      className="ds-lint-main"
                      aria-expanded={open === g.key}
                      onClick={() => setOpen(open === g.key ? null : g.key)}
                    >
                      <ChevronRight size={12} className="ds-lint-chev" />
                      {swatch(g.issues[0].type, g.value)}
                      <span className="ds-lint-arrow">→</span>
                      <Diamond size={11} />
                      <span className="ds-lint-token">{g.token}</span>
                    </button>
                    <span className="ds-uses ds-lint-meta">
                      {PROP_NAMES[g.prop] ?? g.prop} · {g.issues.length}
                    </span>
                    <button type="button" className="ds-link ds-lint-act" onClick={() => fix([g])}>
                      Привязать
                    </button>
                    {open === g.key && (
                      <ul className="ds-lint-nodes">
                        {g.issues.slice(0, 20).map((i, k) => (
                          <li key={k}>
                            <button type="button" onClick={() => onSelect(i.path)}>
                              {i.name}
                            </button>
                          </li>
                        ))}
                        {g.issues.length > 20 && <li className="ds-note">…ещё {g.issues.length - 20}</li>}
                      </ul>
                    )}
                  </li>
                ))}
                {sec.list.length > 30 && (
                  <li className="ds-note">
                    …ещё {sec.list.length - 30} значений — «{sec.all}» возьмёт и их
                  </li>
                )}
              </ul>
            </div>
          ),
      )}

      {raws.length > 0 && (
        <div className="ds-lint-sec">
          <div className="ds-lint-sec-head">
            <span>Без токена — частые</span>
          </div>
          <ul className="ds-list" aria-label="Без токена">
            {raws.map((r) => {
              const key = `${r.type}|${String(r.value)}`;
              return (
                <li key={key} className="ds-lint-row is-raw">
                  <span className="ds-lint-main is-static">
                    {swatch(r.type, r.value)}
                    <span className="ds-uses">
                      {r.props.map((p) => PROP_NAMES[p] ?? p).join(', ')} · {r.count}
                    </span>
                  </span>
                  {naming === key ? (
                    <input
                      className="insp-picker-search"
                      autoFocus
                      aria-label="Имя нового токена"
                      defaultValue={BASE[r.props[0]] ?? 'token'}
                      onFocus={(e) => e.target.select()}
                      onBlur={() => setNaming(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setNaming(null);
                        if (e.key !== 'Enter') return;
                        makeToken(r, (e.target as HTMLInputElement).value);
                        setNaming(null);
                      }}
                    />
                  ) : (
                    <button type="button" className="ds-link" onClick={() => setNaming(key)}>
                      <Plus size={12} /> В токен
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
