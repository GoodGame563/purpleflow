// Привязка поля свойств к токену дизайн-системы: ◇ у поля — выбрать токен или сделать его из значения;
// привязанное поле показывает токен вместо числа. Отвязать — значение остаётся, связь пропадает.
import { useRef, useState, type ReactNode } from 'react';
import { Diamond, Plus, Unlink } from 'lucide-react';
import type { PenNode } from '@purpleflow/design';
import { useOutside } from '../components/Dropdown';
import { cleanName, tokenValue, typeForProp, type Token } from '../lib/designTokens';

export interface BindApi {
  tokens: Token[];
  /** Привязать свойство к токену (null — отвязать, оставив значение). */
  bind: (prop: string, token: string | null) => void;
  /** Новый токен из текущего значения свойства — и сразу привязать. */
  create: (prop: string, name: string) => void;
}

const BASE: Record<string, string> = {
  fill: 'color',
  stroke: 'border',
  fontSize: 'font-size',
  fontFamily: 'font',
  fontWeight: 'font-weight',
  cornerRadius: 'radius',
  gap: 'gap',
  padding: 'padding',
  opacity: 'opacity',
  strokeWidth: 'border-width',
  lineHeight: 'line-height',
  letterSpacing: 'tracking',
};

export function Bind({ node, prop, api, children }: { node: PenNode; prop: string; api?: BindApi; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(open, [box], () => setOpen(false));
  if (!api) return <>{children}</>;
  const bound = node.$.vars?.[prop];
  const type = typeForProp(prop);
  const token = bound ? api.tokens.find((t) => t.name === bound) : undefined;
  return (
    <div className={`insp-bind ${bound ? 'is-bound' : ''}`} ref={box}>
      {bound ? (
        <div className="insp-token">
          <button type="button" className="insp-token-chip" title="Другой токен" onClick={() => setOpen(!open)}>
            {type === 'color' ? (
              <span
                className="insp-token-swatch"
                style={{ background: String(node[prop] ?? tokenValue(token ?? { name: '', type, value: '' })) }}
              />
            ) : (
              <Diamond size={11} />
            )}
            <span>{bound}</span>
          </button>
          <button
            type="button"
            className="insp-icon-btn"
            aria-label={`Отвязать от $${bound}`}
            title="Отвязать — значение останется"
            onClick={() => api.bind(prop, null)}
          >
            <Unlink size={13} />
          </button>
        </div>
      ) : (
        <>
          {children}
          <button
            type="button"
            className="insp-bind-btn"
            aria-label={`Токен: ${prop}`}
            title="Привязать к токену"
            onClick={() => setOpen(!open)}
          >
            <Diamond size={12} />
          </button>
        </>
      )}
      {open && <Picker prop={prop} api={api} current={bound} onDone={() => setOpen(false)} />}
    </div>
  );
}

function Picker({ prop, api, current, onDone }: { prop: string; api: BindApi; current?: string; onDone: () => void }) {
  const type = typeForProp(prop);
  const [q, setQ] = useState('');
  const [name, setName] = useState<string | null>(null);
  const list = api.tokens.filter((t) => t.type === type && t.name.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="insp-picker" role="listbox" aria-label="Токены">
      <input
        className="insp-picker-search"
        autoFocus
        placeholder="Найти токен"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label="Найти токен"
      />
      <div className="insp-picker-list">
        {!list.length && <p className="ds-note">Токенов этого типа нет — создайте из значения.</p>}
        {list.map((t) => {
          const v = tokenValue(t);
          return (
            <button
              key={t.name}
              type="button"
              role="option"
              aria-selected={t.name === current}
              className={`insp-picker-row ${t.name === current ? 'is-on' : ''}`}
              onClick={() => {
                api.bind(prop, t.name);
                onDone();
              }}
            >
              {type === 'color' ? <span className="insp-token-swatch" style={{ background: String(v) }} /> : <Diamond size={11} />}
              <span className="insp-picker-name">{t.name}</span>
              <span className="insp-picker-val">{type === 'color' ? '' : String(v)}</span>
            </button>
          );
        })}
      </div>
      {!current &&
        (name === null ? (
          <button type="button" className="insp-add" onClick={() => setName(BASE[prop] ?? prop)}>
            <Plus size={13} /> Токен из этого значения
          </button>
        ) : (
          <input
            className="insp-picker-search"
            autoFocus
            aria-label="Имя нового токена"
            value={name}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setName(null);
              if (e.key !== 'Enter') return;
              const n = cleanName(name);
              if (!n) return;
              api.create(prop, n);
              onDone();
            }}
          />
        ))}
    </div>
  );
}
