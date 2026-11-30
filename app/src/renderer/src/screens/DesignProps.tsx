// Свойства блока сверх основных: режим размера (задан / растянуть / по содержимому), выравнивание в родителе,
// скругление по углам, несколько заливок, тени и размытие, экспорт с масштабом. Всё — в формате .pen (как у Pen).
import { useRef, useState, type ReactNode } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignStartVertical,
  ArrowLeftRight,
  ArrowUpDown,
  Blend,
  CircleDot,
  Download,
  Droplet,
  Eye,
  EyeOff,
  Lock,
  Minus,
  MoveDiagonal,
  FlipHorizontal2,
  FlipVertical2,
  Plus,
  RotateCw,
  RotateCwSquare,
  Scan,
  Shrink,
  SquareRoundCorner,
} from 'lucide-react';
import type { PenNode } from '@purpleflow/design';
import { Button } from '../components/ui';
import { useOutside } from '../components/Dropdown';
import { ColorField, NumField, Segmented } from './DesignInspector';

type Props = Record<string, unknown>;
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

// ——— Размер: задан / растянуть / по содержимому ———

export type SizeMode = 'fixed' | 'fill' | 'hug';

/** Режим размера по оси: из значения в файле (у текста «по содержимому» — его textGrowth). */
export function sizeMode(n: PenNode, axis: 'width' | 'height'): SizeMode {
  const v = n[axis];
  if (typeof v === 'string' && v.startsWith('fill_container')) return 'fill';
  if (typeof v === 'string' && v.startsWith('fit_content')) return 'hug';
  if (n.type === 'text') {
    const g = n.textGrowth ?? 'auto';
    if (axis === 'width') return g === 'auto' ? 'hug' : 'fixed';
    return g === 'fixed-width-height' ? 'fixed' : 'hug';
  }
  return v === undefined && (n.type === 'frame' || n.type === 'group') && n.children?.length ? 'hug' : 'fixed';
}

/** Свойства для нового режима. Текст «по содержимому» — его рост (textGrowth), у остальных — fit_content. */
export function sizeProps(n: PenNode, axis: 'width' | 'height', mode: SizeMode): Props {
  const cur = Math.round(axis === 'width' ? n.$.w : n.$.h);
  if (n.type === 'text') {
    const other = sizeMode(n, axis === 'width' ? 'height' : 'width');
    const growth = (w: SizeMode, h: SizeMode) => (w === 'hug' ? 'auto' : h === 'hug' ? 'fixed-width' : 'fixed-width-height');
    const w = axis === 'width' ? mode : other;
    const h = axis === 'height' ? mode : other;
    return {
      textGrowth: growth(w === 'fill' ? 'fixed' : w, h === 'fill' ? 'fixed' : h),
      [axis]: mode === 'fill' ? 'fill_container' : mode === 'hug' ? null : cur,
      // «По содержимому» по ширине — и высота по содержимому (иначе текст не знает, где переносить).
      ...(axis === 'width' && mode === 'hug' ? { height: null } : {}),
    };
  }
  return { [axis]: mode === 'fill' ? 'fill_container' : mode === 'hug' ? 'fit_content' : cur };
}

export function SizeModes({ node, disabled, set }: { node: PenNode; disabled: boolean; set: (p: Props) => void }) {
  const parent = node.$.parent;
  // Растянуть — только в раскладке родителя; по содержимому — у текста и у фреймов с детьми.
  const inFlow = !!parent && parent.type === 'frame' && (parent.layout ?? 'horizontal') !== 'none' && node.layoutPosition !== 'absolute';
  const canHug = node.type === 'text' || ((node.type === 'frame' || node.type === 'group') && !!node.children?.length);
  if (!inFlow && !canHug) return null;
  const row = (axis: 'width' | 'height') => {
    const options = [
      { value: 'fixed', label: axis === 'width' ? 'Ширина задана' : 'Высота задана', icon: <Lock size={13} /> },
      ...(inFlow
        ? [
            {
              value: 'fill',
              label: axis === 'width' ? 'Растянуть по ширине' : 'Растянуть по высоте',
              icon: axis === 'width' ? <ArrowLeftRight size={13} /> : <ArrowUpDown size={13} />,
            },
          ]
        : []),
      ...(canHug
        ? [{ value: 'hug', label: axis === 'width' ? 'Ширина по содержимому' : 'Высота по содержимому', icon: <Shrink size={13} /> }]
        : []),
    ];
    return (
      <div className="insp-size-row">
        <span className="insp-caption">{axis === 'width' ? 'Ширина' : 'Высота'}</span>
        <Segmented
          label={axis === 'width' ? 'Режим ширины' : 'Режим высоты'}
          value={sizeMode(node, axis)}
          disabled={disabled}
          options={options}
          onChange={(v) => set(sizeProps(node, axis, v as SizeMode))}
        />
      </div>
    );
  };
  return (
    <>
      {row('width')}
      {row('height')}
    </>
  );
}

// ——— Выравнивание внутри родителя (свободная раскладка) ———

export function AlignInParent({ node, disabled, set }: { node: PenNode; disabled: boolean; set: (p: Props) => void }) {
  const p = node.$.parent;
  if (!p) return null;
  const { w, h } = node.$;
  const pw = p.$.w;
  const ph = p.$.h;
  const btn = (label: string, icon: ReactNode, props: Props) => (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={() => set(props)}>
      {icon}
    </button>
  );
  return (
    <div className="insp-align" role="group" aria-label="Выровнять в родителе">
      <div className="insp-align-group">
        {btn('По левому краю', <AlignStartVertical size={14} />, { x: 0 })}
        {btn('По центру по горизонтали', <AlignCenterVertical size={14} />, { x: Math.round((pw - w) / 2) })}
        {btn('По правому краю', <AlignEndVertical size={14} />, { x: Math.round(pw - w) })}
      </div>
      <div className="insp-align-group">
        {btn('По верху', <AlignStartHorizontal size={14} />, { y: 0 })}
        {btn('По центру по вертикали', <AlignCenterHorizontal size={14} />, { y: Math.round((ph - h) / 2) })}
        {btn('По низу', <AlignEndHorizontal size={14} />, { y: Math.round(ph - h) })}
      </div>
    </div>
  );
}

// ——— Скругление: одно на все углы или по каждому ———

export function CornerRadius({
  node,
  disabled,
  set,
  field,
}: {
  node: PenNode;
  disabled: boolean;
  set: (p: Props) => void;
  field: ReactNode;
}) {
  const r = node.cornerRadius;
  const each = Array.isArray(r);
  const v = each ? (r as unknown[]).map((x) => num(x)) : [num(r), num(r), num(r), num(r)];
  const toggle = (
    <button
      type="button"
      className={`insp-icon-btn ${each ? 'is-on' : ''}`}
      aria-label="Скругление по углам"
      aria-pressed={each}
      title={each ? 'Одно скругление на все углы' : 'Скругление по каждому углу'}
      disabled={disabled}
      onClick={() => set({ cornerRadius: each ? v[0] || null : [v[0], v[0], v[0], v[0]] })}
    >
      <MoveDiagonal size={13} />
    </button>
  );
  if (!each)
    return (
      <div className="insp-with-btn">
        {field}
        {toggle}
      </div>
    );
  const names = ['Левый верхний', 'Правый верхний', 'Правый нижний', 'Левый нижний'];
  return (
    <div className="insp-corners">
      <div className="insp-grid">
        {v.map((x, i) => (
          <NumField
            key={i}
            glyph={<SquareRoundCorner size={12} style={{ transform: `rotate(${i * 90}deg)` }} />}
            label={`Скругление: ${names[i].toLowerCase()}`}
            min={0}
            value={x}
            disabled={disabled}
            onCommit={(n) => set({ cornerRadius: v.map((old, j) => (j === i ? n : old)) })}
          />
        ))}
      </div>
      {toggle}
    </div>
  );
}

// ——— Заливки: несколько слоёв, у каждого — непрозрачность и видимость ———

type PaintObj = { type?: string; color?: string; opacity?: number; enabled?: boolean; url?: string; [k: string]: unknown };
const asList = (f: unknown): unknown[] => (f == null ? [] : Array.isArray(f) ? f : [f]);
const asObj = (p: unknown): PaintObj => (typeof p === 'string' ? { type: 'color', color: p } : ((p ?? {}) as PaintObj));
/** Обратно в формат .pen: одна сплошная заливка без настроек — просто цвет. */
function packFills(list: PaintObj[]): unknown {
  if (!list.length) return null;
  const plain = (p: PaintObj) =>
    p.type === 'color' && p.enabled !== false && (p.opacity ?? 1) === 1 && Object.keys(p).every((k) => k === 'type' || k === 'color');
  if (list.length === 1 && plain(list[0])) return list[0].color;
  return list;
}

export function FillList({
  node,
  prop,
  disabled,
  set,
  onPickImage,
  bound,
}: {
  node: PenNode;
  prop: 'fill' | 'stroke';
  disabled: boolean;
  set: (p: Props) => void;
  onPickImage?: () => void;
  /** Поле одной заливки с привязкой к токену — когда слой один и он сплошной. */
  bound?: ReactNode;
}) {
  const list = asList(node[prop]).map(asObj);
  const write = (next: PaintObj[]) => set({ [prop]: packFills(next) });
  const label = prop === 'fill' ? 'заливку' : 'обводку';
  const [openGrad, setOpenGrad] = useState<number | null>(null);
  if (list.length <= 1 && bound && (list[0]?.type ?? 'color') === 'color' && list[0]?.enabled !== false && (list[0]?.opacity ?? 1) === 1)
    return <>{bound}</>;
  return (
    <ul className="insp-paints" aria-label={prop === 'fill' ? 'Заливки' : 'Обводки'}>
      {list.map((p, i) => {
        const upd = (q: Partial<PaintObj>) => write(list.map((x, j) => (j === i ? { ...x, ...q } : x)));
        return (
          <li key={i} className={`insp-paint ${p.enabled === false ? 'is-off' : ''}`}>
            {p.type === 'color' ? (
              <ColorField
                label={`Цвет: ${label} ${i + 1}`}
                value={p.color ?? '#000000'}
                disabled={disabled}
                bare
                onCommit={(c) => c && upd({ color: c })}
              />
            ) : p.type === 'image' ? (
              <button
                type="button"
                className="insp-paint-kind"
                disabled={disabled || !onPickImage}
                onClick={onPickImage}
                title="Заменить картинку"
              >
                Картинка ·{' '}
                {String(p.url ?? '')
                  .split('/')
                  .pop()}
              </button>
            ) : (
              <button
                type="button"
                className={`insp-paint-kind is-grad ${openGrad === i ? 'is-open' : ''}`}
                aria-label={`Градиент: ${label} ${i + 1}`}
                aria-expanded={openGrad === i}
                disabled={disabled}
                onClick={() => setOpenGrad(openGrad === i ? null : i)}
              >
                <span className="insp-grad-swatch" style={{ background: gradientCss(p) }} />
                {GRAD_NAMES[String(p.gradientType ?? 'linear')] ?? 'Градиент'}
              </button>
            )}
            <NumField
              glyph={<Blend size={12} />}
              label={`Непрозрачность: ${label} ${i + 1}`}
              suffix="%"
              min={0}
              max={100}
              value={Math.round(num(p.opacity, 1) * 100)}
              disabled={disabled}
              onCommit={(v) => upd({ opacity: v >= 100 ? undefined : v / 100 })}
            />
            <button
              type="button"
              className="insp-icon-btn"
              aria-label={p.enabled === false ? `Показать ${label} ${i + 1}` : `Скрыть ${label} ${i + 1}`}
              disabled={disabled}
              onClick={() => upd({ enabled: p.enabled === false ? undefined : false })}
            >
              {p.enabled === false ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
            <button
              type="button"
              className="insp-icon-btn"
              aria-label={`Убрать ${label} ${i + 1}`}
              disabled={disabled}
              onClick={() => write(list.filter((_, j) => j !== i))}
            >
              <Minus size={13} />
            </button>
            {openGrad === i && p.type === 'gradient' && (
              <GradientEditor paint={p} label={`${label} ${i + 1}`} disabled={disabled} onChange={(q) => upd(q)} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

const GRAD_NAMES: Record<string, string> = { linear: 'Линейный', radial: 'Радиальный', angular: 'Угловой' };
type Stop = { color: string; position: number };
const stopsOf = (p: PaintObj): Stop[] =>
  (Array.isArray(p.colors) ? (p.colors as Stop[]) : []).map((c) => ({ color: String(c.color ?? '#000000'), position: num(c.position) }));

/** Образец градиента для кнопки — тем же CSS, что и правило отрисовки (rotation — как в CSS). */
export function gradientCss(p: PaintObj): string {
  const stops = stopsOf(p)
    .map((c) => `${c.color} ${Math.round(c.position * 100)}%`)
    .join(', ');
  if (!stops) return 'transparent';
  const rot = num(p.rotation);
  if (p.gradientType === 'radial') return `radial-gradient(circle, ${stops})`;
  if (p.gradientType === 'angular') return `conic-gradient(from ${rot}deg, ${stops})`;
  return `linear-gradient(${rot}deg, ${stops})`;
}

function GradientEditor({
  paint,
  label,
  disabled,
  onChange,
}: {
  paint: PaintObj;
  label: string;
  disabled: boolean;
  onChange: (q: Partial<PaintObj>) => void;
}) {
  const stops = stopsOf(paint);
  const setStops = (next: Stop[]) => onChange({ colors: [...next].sort((a, b) => a.position - b.position) });
  return (
    <div className="insp-grad" role="group" aria-label={`Градиент: ${label}`}>
      <Segmented
        label={`Вид градиента: ${label}`}
        value={String(paint.gradientType ?? 'linear')}
        disabled={disabled}
        onChange={(v) => onChange({ gradientType: v })}
        options={Object.entries(GRAD_NAMES).map(([value, name]) => ({
          value,
          label: name,
          icon: <span className="insp-seg-text">{name}</span>,
        }))}
      />
      {paint.gradientType !== 'radial' && (
        <NumField
          glyph={<RotateCw size={12} />}
          label={`Угол градиента: ${label}`}
          suffix="°"
          value={num(paint.rotation)}
          disabled={disabled}
          onCommit={(v) => onChange({ rotation: ((v % 360) + 360) % 360 })}
        />
      )}
      {stops.map((c, k) => (
        <div key={k} className="insp-stop">
          <ColorField
            label={`Цвет точки ${k + 1}: ${label}`}
            value={c.color}
            disabled={disabled}
            bare
            onCommit={(v) => v && setStops(stops.map((x, j) => (j === k ? { ...x, color: v } : x)))}
          />
          <NumField
            glyph="%"
            label={`Положение точки ${k + 1}: ${label}`}
            min={0}
            max={100}
            value={Math.round(c.position * 100)}
            disabled={disabled}
            onCommit={(v) => setStops(stops.map((x, j) => (j === k ? { ...x, position: v / 100 } : x)))}
          />
          <button
            type="button"
            className="insp-icon-btn"
            aria-label={`Убрать точку ${k + 1}: ${label}`}
            disabled={disabled || stops.length <= 2}
            onClick={() => setStops(stops.filter((_, j) => j !== k))}
          >
            <Minus size={13} />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="insp-add"
        disabled={disabled}
        onClick={() => {
          const last = stops[stops.length - 1];
          setStops([...stops, { color: last?.color ?? '#FFFFFF', position: Math.min(1, (last?.position ?? 0.5) + 0.25) }]);
        }}
      >
        <Plus size={13} /> Точка градиента
      </button>
    </div>
  );
}

/** Ещё один слой заливки или обводки (поверх): сплошной или градиент. */
export function addPaint(node: PenNode, prop: 'fill' | 'stroke', kind: 'color' | 'linear' | 'radial' = 'color'): Props {
  const list = asList(node[prop]).map(asObj);
  const base = list.find((p) => p.type === 'color')?.color ?? '#8A74EE';
  const paint: PaintObj =
    kind === 'color'
      ? { type: 'color', color: list.length ? '#FFFFFF80' : '#000000' }
      : {
          type: 'gradient',
          gradientType: kind,
          ...(kind === 'linear' ? { rotation: 180 } : {}),
          colors: [
            { color: base, position: 0 },
            { color: '#FFFFFF00', position: 1 },
          ],
        };
  return { [prop]: packFills([...list, paint]) };
}

/** «+» в шапке заливки или обводки: меню — цвет или градиент. */
export function AddPaint({
  node,
  prop,
  disabled,
  set,
}: {
  node: PenNode;
  prop: 'fill' | 'stroke';
  disabled: boolean;
  set: (p: Props) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(open, [box], () => setOpen(false));
  const what = prop === 'fill' ? 'заливка' : 'обводка';
  return (
    <div className="insp-add-menu" ref={box}>
      <button
        type="button"
        className="insp-icon-btn"
        aria-label={`Ещё ${what}`}
        title={`Ещё слой: ${what}`}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <Plus size={14} />
      </button>
      {open && (
        <div className="insp-picker insp-menu" role="menu">
          {(
            [
              ['color', 'Цвет'],
              ['linear', 'Линейный градиент'],
              ['radial', 'Радиальный градиент'],
            ] as const
          ).map(([k, name]) => (
            <button
              key={k}
              type="button"
              role="menuitem"
              className="insp-picker-row"
              onClick={() => {
                setOpen(false);
                set(addPaint(node, prop, k));
              }}
            >
              {name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ——— Эффекты: тени и размытие ———

type Effect = {
  type: string;
  shadowType?: string;
  enabled?: boolean;
  color?: string;
  offset?: { x?: number; y?: number };
  blur?: number;
  spread?: number;
  radius?: number;
};
const effectsOf = (n: PenNode): Effect[] => asList(n.effect) as Effect[];
const packEffects = (l: Effect[]) => (l.length ? (l.length === 1 ? l[0] : l) : null);

export const EFFECT_KINDS: { label: string; make: () => Effect }[] = [
  { label: 'Тень', make: () => ({ type: 'shadow', shadowType: 'outer', color: '#00000040', offset: { x: 0, y: 4 }, blur: 12 }) },
  { label: 'Внутренняя тень', make: () => ({ type: 'shadow', shadowType: 'inner', color: '#00000040', offset: { x: 0, y: 2 }, blur: 8 }) },
  { label: 'Размытие слоя', make: () => ({ type: 'blur', radius: 8 }) },
  { label: 'Размытие фона', make: () => ({ type: 'background_blur', radius: 16 }) },
];

export function EffectList({ node, disabled, set }: { node: PenNode; disabled: boolean; set: (p: Props) => void }) {
  const list = effectsOf(node);
  if (!list.length) return null;
  const write = (l: Effect[]) => set({ effect: packEffects(l) });
  return (
    <ul className="insp-effects" aria-label="Эффекты">
      {list.map((e, i) => {
        const upd = (q: Partial<Effect>) => write(list.map((x, j) => (j === i ? { ...x, ...q } : x)));
        const title =
          e.type === 'shadow'
            ? e.shadowType === 'inner'
              ? 'Внутренняя тень'
              : 'Тень'
            : e.type === 'blur'
              ? 'Размытие слоя'
              : e.type === 'background_blur'
                ? 'Размытие фона'
                : e.type;
        return (
          <li key={i} className={`insp-effect ${e.enabled === false ? 'is-off' : ''}`}>
            <div className="insp-effect-head">
              <span>{title}</span>
              <button
                type="button"
                className="insp-icon-btn"
                aria-label={e.enabled === false ? `Показать: ${title}` : `Скрыть: ${title}`}
                disabled={disabled}
                onClick={() => upd({ enabled: e.enabled === false ? undefined : false })}
              >
                {e.enabled === false ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
              <button
                type="button"
                className="insp-icon-btn"
                aria-label={`Убрать: ${title}`}
                disabled={disabled}
                onClick={() => write(list.filter((_, j) => j !== i))}
              >
                <Minus size={13} />
              </button>
            </div>
            {e.type === 'shadow' ? (
              <>
                <ColorField
                  label={`${title}: цвет`}
                  value={e.color ?? '#00000040'}
                  disabled={disabled}
                  bare
                  onCommit={(c) => c && upd({ color: c })}
                />
                <div className="insp-grid is-3">
                  <NumField
                    glyph="X"
                    label={`${title}: смещение X`}
                    value={num(e.offset?.x)}
                    disabled={disabled}
                    onCommit={(v) => upd({ offset: { ...e.offset, x: v } })}
                  />
                  <NumField
                    glyph="Y"
                    label={`${title}: смещение Y`}
                    value={num(e.offset?.y)}
                    disabled={disabled}
                    onCommit={(v) => upd({ offset: { ...e.offset, y: v } })}
                  />
                  <NumField
                    glyph={<Droplet size={12} />}
                    label={`${title}: размытие`}
                    min={0}
                    value={num(e.blur)}
                    disabled={disabled}
                    onCommit={(v) => upd({ blur: v })}
                  />
                </div>
              </>
            ) : (
              <NumField
                glyph={<CircleDot size={12} />}
                label={`${title}: радиус`}
                min={0}
                value={num(e.radius)}
                disabled={disabled}
                onCommit={(v) => upd({ radius: v })}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** «+» эффекта — меню видов. */
export function AddEffect({ node, disabled, set }: { node: PenNode; disabled: boolean; set: (p: Props) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(open, [box], () => setOpen(false));
  return (
    <div className="insp-add-menu" ref={box}>
      <button
        type="button"
        className="insp-icon-btn"
        aria-label="Добавить эффект"
        title="Добавить эффект"
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <Plus size={14} />
      </button>
      {open && (
        <div className="insp-picker insp-menu" role="menu">
          {EFFECT_KINDS.map((k) => (
            <button
              key={k.label}
              type="button"
              role="menuitem"
              className="insp-picker-row"
              onClick={() => {
                setOpen(false);
                set({ effect: packEffects([...effectsOf(node), k.make()]) });
              }}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ——— Экспорт: формат и масштаб ———

export function ExportBox({ onExport, busy }: { onExport: (format: 'png' | 'svg', scale: number) => void; busy?: boolean }) {
  const [format, setFormat] = useState<'png' | 'svg'>('png');
  const [scale, setScale] = useState(2);
  return (
    <div className="insp-export-box">
      <Segmented
        label="Формат экспорта"
        value={format}
        onChange={(v) => setFormat(v as 'png' | 'svg')}
        options={[
          { value: 'png', label: 'PNG', icon: <span className="insp-seg-text">PNG</span> },
          { value: 'svg', label: 'SVG', icon: <span className="insp-seg-text">SVG</span> },
        ]}
      />
      {format === 'png' && (
        <Segmented
          label="Масштаб экспорта"
          value={String(scale)}
          onChange={(v) => setScale(Number(v))}
          options={[1, 2, 3, 4].map((s) => ({ value: String(s), label: `${s}×`, icon: <span className="insp-seg-text">{s}×</span> }))}
        />
      )}
      <Button tone="quiet" icon={<Download size={14} />} busy={busy} onClick={() => onExport(format, scale)}>
        Экспортировать
      </Button>
    </div>
  );
}

// ——— Отражение и поворот на 90° ———

export function TransformTools({ node, disabled, set }: { node: PenNode; disabled: boolean; set: (p: Props) => void }) {
  const rot = num(node.rotation);
  return (
    <div className="insp-align-group insp-tools" role="group" aria-label="Отражение и поворот">
      <button
        type="button"
        aria-label="Отразить по горизонтали"
        title="Отразить по горизонтали"
        aria-pressed={node.flipX === true}
        className={node.flipX === true ? 'is-on' : ''}
        disabled={disabled}
        onClick={() => set({ flipX: node.flipX === true ? null : true })}
      >
        <FlipHorizontal2 size={14} />
      </button>
      <button
        type="button"
        aria-label="Отразить по вертикали"
        title="Отразить по вертикали"
        aria-pressed={node.flipY === true}
        className={node.flipY === true ? 'is-on' : ''}
        disabled={disabled}
        onClick={() => set({ flipY: node.flipY === true ? null : true })}
      >
        <FlipVertical2 size={14} />
      </button>
      <button
        type="button"
        aria-label="Повернуть на 90° по часовой"
        title="Повернуть на 90° по часовой"
        disabled={disabled}
        // Поворот в .pen — против часовой стрелки.
        onClick={() => set({ rotation: (((rot - 90) % 360) + 360) % 360 || null })}
      >
        <RotateCwSquare size={14} />
      </button>
    </div>
  );
}

// ——— Вне раскладки родителя: блок ставится на место сам, раскладка его не двигает ———

export function OutOfFlow({ node, disabled, set }: { node: PenNode; disabled: boolean; set: (p: Props) => void }) {
  const p = node.$.parent;
  if (!p || p.type !== 'frame' || (p.layout ?? 'horizontal') === 'none') return null;
  const on = node.layoutPosition === 'absolute';
  return (
    <label className="insp-check" title="Раскладка родителя его не двигает: место — своими X и Y">
      <input
        type="checkbox"
        checked={on}
        disabled={disabled}
        onChange={() =>
          set(
            on
              ? { layoutPosition: null, x: null, y: null }
              : { layoutPosition: 'absolute', x: Math.round(node.$.x), y: Math.round(node.$.y) },
          )
        }
      />
      Вне раскладки (своё место)
    </label>
  );
}

// ——— Поля: одно значение на все стороны или по каждой ———

/** Поля в .pen: число, [вертикаль, горизонталь] или [верх, право, низ, лево]. */
const sides = (v: unknown): number[] => {
  if (Array.isArray(v)) {
    const a = v.map((x) => num(x));
    return a.length === 2 ? [a[0], a[1], a[0], a[1]] : a.length === 4 ? a : [a[0] ?? 0, a[0] ?? 0, a[0] ?? 0, a[0] ?? 0];
  }
  return [num(v), num(v), num(v), num(v)];
};

export function Padding({ node, disabled, set, field }: { node: PenNode; disabled: boolean; set: (p: Props) => void; field: ReactNode }) {
  const each = Array.isArray(node.padding);
  const v = sides(node.padding);
  const toggle = (
    <button
      type="button"
      className={`insp-icon-btn ${each ? 'is-on' : ''}`}
      aria-label="Поля по сторонам"
      aria-pressed={each}
      title={each ? 'Одно значение полей' : 'Поля по каждой стороне'}
      disabled={disabled}
      onClick={() => set({ padding: each ? v[0] || null : v })}
    >
      <Scan size={13} />
    </button>
  );
  if (!each)
    return (
      <div className="insp-with-btn">
        {field}
        {toggle}
      </div>
    );
  const names = ['сверху', 'справа', 'снизу', 'слева'];
  const glyphs = ['↑', '→', '↓', '←'];
  return (
    <div className="insp-corners">
      <div className="insp-grid">
        {v.map((x, i) => (
          <NumField
            key={i}
            glyph={glyphs[i]}
            label={`Поля ${names[i]}`}
            min={0}
            value={x}
            disabled={disabled}
            onCommit={(n) => set({ padding: v.map((old, j) => (j === i ? n : old)) })}
          />
        ))}
      </div>
      {toggle}
    </div>
  );
}
