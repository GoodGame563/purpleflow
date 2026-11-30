// Инспектор макета: свойства выделенного блока секциями — положение, раскладка, вид, заливка, обводка, текст, экспорт.
// Поля правятся на месте: значение уходит хозяину документа по Enter или при уходе из поля; числа можно «тянуть»
// за значок поля мышью (Shift — шагом 10).
import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignHorizontalJustifyStart,
  AlignHorizontalSpaceBetween,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  AlignVerticalJustifyStart,
  AlignVerticalSpaceBetween,
  ALargeSmall,
  ArrowUpDown,
  BetweenHorizontalStart,
  Blend,
  ChevronDown,
  Circle,
  Columns3,
  Component,
  Eye,
  EyeOff,
  Frame,
  Group,
  Hexagon,
  ImagePlus,
  Minus,
  MousePointerClick,
  Move,
  MoveHorizontal,
  PanelRightClose,
  Plus,
  RotateCw,
  Rows3,
  Slash,
  Smile,
  Spline,
  Square,
  SquareDashed,
  SquareRoundCorner,
  StickyNote,
  TextAlignCenter,
  TextAlignEnd,
  TextAlignStart,
  Type,
} from 'lucide-react';
import type { PenNode } from '@purpleflow/design';
import { pathOf } from '../lib/designDoc';
import { isFree } from '../components/DesignCanvas';
import { Select } from '../components/Dropdown';
import { applyStyle, styleOfVars, type TextStyle } from '../lib/designTokens';
import { Bind, type BindApi } from './DesignBind';
import {
  AddEffect,
  AddPaint,
  AlignInParent,
  OutOfFlow,
  Padding,
  TransformTools,
  CornerRadius,
  EffectList,
  ExportBox,
  FillList,
  SizeModes,
} from './DesignProps';

const THEME_LABELS: Record<string, string> = { light: 'светлая', dark: 'тёмная' };

export const TYPE_NAMES: Record<string, string> = {
  frame: 'Фрейм',
  group: 'Группа',
  text: 'Текст',
  rectangle: 'Прямоугольник',
  ellipse: 'Эллипс',
  icon: 'Иконка',
  path: 'Вектор',
  polygon: 'Многоугольник',
  line: 'Линия',
  note: 'Заметка',
  ref: 'Компонент',
};

const LAYER_ICONS: Record<string, typeof Square> = {
  frame: Frame,
  group: Group,
  text: Type,
  rectangle: Square,
  ellipse: Circle,
  icon: Smile,
  path: Spline,
  polygon: Hexagon,
  line: Slash,
  note: StickyNote,
  ref: Component,
};

/** Тип узла — значком, название типа — в подсказке. */
export function LayerIcon({ node, size = 13 }: { node: PenNode; size?: number }) {
  const kind = node.$.component ? 'ref' : node.type;
  const Icon = LAYER_ICONS[kind] ?? Square;
  return (
    <span className="design-layer-icon" title={TYPE_NAMES[kind] ?? kind} aria-hidden>
      <Icon size={size} />
    </span>
  );
}

type Props = Record<string, unknown>;

const WEIGHTS = [
  { value: 100, label: 'Thin' },
  { value: 200, label: 'Extra Light' },
  { value: 300, label: 'Light' },
  { value: 400, label: 'Regular' },
  { value: 500, label: 'Medium' },
  { value: 600, label: 'Semibold' },
  { value: 700, label: 'Bold' },
  { value: 800, label: 'Extra Bold' },
  { value: 900, label: 'Black' },
];

export function Inspector({
  node,
  onSet,
  onPickImage,
  onExport,
  exporting,
  onCollapse,
  bindApi,
  themes,
  styles,
}: {
  node: PenNode | null;
  onSet?: (props: Props) => void;
  /** Токены дизайн-системы: привязка полей. */
  bindApi?: BindApi;
  /** Оси тем макета — выбор темы фрейма. */
  themes?: Record<string, string[]>;
  /** Стили текста макета. */
  styles?: TextStyle[];
  onPickImage?: () => void;
  onExport?: (format: 'png' | 'svg', scale: number) => void;
  exporting?: boolean;
  onCollapse?: () => void;
}) {
  const head = (title: ReactNode, extra?: ReactNode) => (
    <header className="insp-head">
      {title}
      {extra}
      {onCollapse && (
        <button type="button" className="insp-icon-btn" aria-label="Свернуть панель свойств" title="Свернуть панель" onClick={onCollapse}>
          <PanelRightClose size={15} />
        </button>
      )}
    </header>
  );
  if (!node)
    return (
      <aside className="design-inspector" aria-label="Свойства">
        {head(<span className="insp-title muted">Свойства</span>)}
        <div className="insp-empty">
          <MousePointerClick size={22} />
          <p>Выберите блок на холсте или в дереве слоёв — здесь появятся его свойства и экспорт.</p>
        </div>
      </aside>
    );

  const c = node.$;
  const ro = !onSet;
  const set = (props: Props) => onSet?.(props);
  const free = isFree(node);
  const frame = node.type === 'frame';
  const shape = frame || node.type === 'rectangle';
  const text = node.type === 'text';
  const fill = solid(node.fill);
  const image = imageOf(node.fill);
  const stroke = solid(node.stroke);
  const layout = frame ? String(node.layout ?? 'horizontal') : null;
  const row = layout !== 'vertical';
  const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const pad = Array.isArray(node.padding) ? num(node.padding[0]) : num(node.padding);
  const themeAxis = themes ? (Object.keys(themes)[0] ?? null) : null;

  return (
    <aside className="design-inspector" aria-label="Свойства">
      {head(
        <>
          <LayerIcon node={node} size={15} />
          <TextField
            className="insp-name"
            label="Имя"
            value={node.name ?? ''}
            placeholder={TYPE_NAMES[node.type] ?? node.type}
            disabled={ro}
            onCommit={(v) => set({ name: v || null })}
          />
        </>,
        onSet && (
          <button
            type="button"
            className="insp-icon-btn"
            aria-label={node.enabled === false ? 'Показать' : 'Скрыть'}
            title={node.enabled === false ? 'Показать' : 'Скрыть'}
            onClick={() => set({ enabled: node.enabled === false ? null : false })}
          >
            {node.enabled === false ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        ),
      )}
      {c.component && (
        <p className="insp-badge" title={pathOf(node)}>
          <Component size={13} /> Экземпляр «{c.component}»
        </p>
      )}

      <Section id="pos" title="Положение и размер">
        <div className="insp-grid">
          {free && (
            <>
              <NumField glyph="X" label="X" value={Math.round(c.x)} disabled={ro} onCommit={(v) => set({ x: v })} />
              <NumField glyph="Y" label="Y" value={Math.round(c.y)} disabled={ro} onCommit={(v) => set({ y: v })} />
            </>
          )}
          <NumField glyph="W" label="Ширина" value={Math.round(c.w)} min={1} disabled={ro} onCommit={(v) => set({ width: v })} />
          <NumField glyph="H" label="Высота" value={Math.round(c.h)} min={1} disabled={ro} onCommit={(v) => set({ height: v })} />
          <NumField
            glyph={<RotateCw size={12} />}
            label="Поворот"
            suffix="°"
            value={num(node.rotation)}
            disabled={ro}
            onCommit={(v) => set({ rotation: v % 360 || null })}
          />
          <TransformTools node={node} disabled={ro} set={set} />
        </div>
        <SizeModes node={node} disabled={ro} set={set} />
        <OutOfFlow node={node} disabled={ro} set={set} />
        {free && node.$.parent && <AlignInParent node={node} disabled={ro} set={set} />}
      </Section>

      {frame && (
        <Section id="layout" title="Раскладка">
          <Segmented
            label="Раскладка"
            value={layout!}
            disabled={ro}
            onChange={(v) => set({ layout: v === 'horizontal' ? null : v })}
            options={[
              { value: 'none', label: 'Свободная', icon: <Move size={14} /> },
              { value: 'horizontal', label: 'В строку', icon: <Columns3 size={14} /> },
              { value: 'vertical', label: 'В столбец', icon: <Rows3 size={14} /> },
            ]}
          />
          {layout !== 'none' && (
            <>
              <div className="insp-grid">
                <Bind node={node} prop="gap" api={bindApi}>
                  <NumField
                    glyph={<BetweenHorizontalStart size={12} />}
                    label="Отступ"
                    value={num(node.gap)}
                    min={0}
                    disabled={ro}
                    onCommit={(v) => set({ gap: v || null })}
                  />
                </Bind>
              </div>
              <Padding
                node={node}
                disabled={ro}
                set={set}
                field={
                  <Bind node={node} prop="padding" api={bindApi}>
                    <NumField
                      glyph={<SquareDashed size={12} />}
                      label="Поля"
                      value={pad}
                      min={0}
                      disabled={ro}
                      onCommit={(v) => set({ padding: v || null })}
                    />
                  </Bind>
                }
              />
              <Segmented
                label="Выравнивание по оси"
                value={String(node.justifyContent ?? 'start')}
                disabled={ro}
                onChange={(v) => set({ justifyContent: v === 'start' ? null : v })}
                options={[
                  {
                    value: 'start',
                    label: 'В начало',
                    icon: row ? <AlignHorizontalJustifyStart size={14} /> : <AlignVerticalJustifyStart size={14} />,
                  },
                  {
                    value: 'center',
                    label: 'По центру',
                    icon: row ? <AlignHorizontalJustifyCenter size={14} /> : <AlignVerticalJustifyCenter size={14} />,
                  },
                  {
                    value: 'end',
                    label: 'В конец',
                    icon: row ? <AlignHorizontalJustifyEnd size={14} /> : <AlignVerticalJustifyEnd size={14} />,
                  },
                  {
                    value: 'space_between',
                    label: 'Равномерно',
                    icon: row ? <AlignHorizontalSpaceBetween size={14} /> : <AlignVerticalSpaceBetween size={14} />,
                  },
                ]}
              />
              <Segmented
                label="Выравнивание поперёк"
                value={String(node.alignItems ?? 'start')}
                disabled={ro}
                onChange={(v) => set({ alignItems: v === 'start' ? null : v })}
                options={[
                  {
                    value: 'start',
                    label: row ? 'По верху' : 'По левому краю',
                    icon: row ? <AlignStartHorizontal size={14} /> : <AlignStartVertical size={14} />,
                  },
                  {
                    value: 'center',
                    label: 'По центру',
                    icon: row ? <AlignCenterHorizontal size={14} /> : <AlignCenterVertical size={14} />,
                  },
                  {
                    value: 'end',
                    label: row ? 'По низу' : 'По правому краю',
                    icon: row ? <AlignEndHorizontal size={14} /> : <AlignEndVertical size={14} />,
                  },
                ]}
              />
            </>
          )}
        </Section>
      )}

      <Section id="look" title="Внешний вид">
        {frame && themeAxis && (
          <Select<string>
            className="insp-select"
            ariaLabel="Тема"
            disabled={ro}
            value={String((node.theme as Record<string, string> | undefined)?.[themeAxis] ?? '')}
            options={[
              { value: '', label: `Тема: как у родителя` },
              ...(themes![themeAxis] ?? []).map((v) => ({ value: v, label: `Тема: ${THEME_LABELS[v] ?? v}` })),
            ]}
            onChange={(v) => set({ theme: v ? { ...((node.theme as object) ?? {}), [themeAxis]: v } : null })}
          />
        )}
        <div className="insp-grid">
          <Bind node={node} prop="opacity" api={bindApi}>
            <NumField
              glyph={<Blend size={12} />}
              label="Прозрачность"
              suffix="%"
              min={0}
              max={100}
              value={Math.round(num(node.opacity, 1) * 100)}
              disabled={ro}
              onCommit={(v) => set({ opacity: v >= 100 ? null : v / 100 })}
            />
          </Bind>
        </div>
        {shape && (
          <CornerRadius
            node={node}
            disabled={ro}
            set={set}
            field={
              <Bind node={node} prop="cornerRadius" api={bindApi}>
                <NumField
                  glyph={<SquareRoundCorner size={12} />}
                  label="Скругление"
                  min={0}
                  value={num(node.cornerRadius)}
                  disabled={ro}
                  onCommit={(v) => set({ cornerRadius: v || null })}
                />
              </Bind>
            }
          />
        )}
        {frame && (
          <label className="insp-check">
            <input type="checkbox" checked={node.clip === true} disabled={ro} onChange={(e) => set({ clip: e.target.checked || null })} />
            Обрезать содержимое по рамке
          </label>
        )}
      </Section>

      {(fill !== null || shape || text || node.type === 'ellipse' || image) && (
        <Section
          id="fill"
          title="Заливка"
          action={!ro && node.fill != null ? <AddPaint node={node} prop="fill" disabled={ro} set={set} /> : null}
        >
          <FillList
            node={node}
            prop="fill"
            disabled={ro}
            set={set}
            onPickImage={onPickImage}
            bound={
              <Bind node={node} prop="fill" api={bindApi}>
                <ColorField label="Цвет заливки" value={fill} disabled={ro} onCommit={(v) => set({ fill: v })} />
              </Bind>
            }
          />
          {!image && onPickImage && (shape || node.type === 'ellipse') && (
            <button type="button" className="insp-add" onClick={onPickImage}>
              <ImagePlus size={13} /> Картинка вместо цвета…
            </button>
          )}
        </Section>
      )}

      {(shape || node.type === 'ellipse' || node.type === 'path' || node.type === 'line' || stroke !== null) && (
        <Section
          id="stroke"
          title="Обводка"
          action={!ro && node.stroke != null ? <AddPaint node={node} prop="stroke" disabled={ro} set={set} /> : null}
        >
          <FillList
            node={node}
            prop="stroke"
            disabled={ro}
            set={set}
            bound={
              <Bind node={node} prop="stroke" api={bindApi}>
                <ColorField label="Цвет обводки" value={stroke} disabled={ro} onCommit={(v) => set({ stroke: v })} />
              </Bind>
            }
          />
          {node.stroke != null && (
            <div className="insp-grid">
              <Bind node={node} prop="strokeWidth" api={bindApi}>
                <NumField
                  glyph={<Minus size={12} />}
                  label="Толщина"
                  min={0}
                  value={typeof node.strokeWidth === 'number' ? node.strokeWidth : 1}
                  disabled={ro}
                  onCommit={(v) => set({ strokeWidth: v })}
                />
              </Bind>
            </div>
          )}
        </Section>
      )}

      {node.type !== 'group' && node.type !== 'line' && (
        <Section id="effects" title="Эффекты" action={!ro ? <AddEffect node={node} disabled={ro} set={set} /> : null}>
          {node.effect ? <EffectList node={node} disabled={ro} set={set} /> : <p className="insp-note">Тени и размытие — кнопкой «+».</p>}
        </Section>
      )}

      {text && (
        <Section id="text" title="Текст">
          <TextField label="Текст" multiline value={String(node.content ?? '')} disabled={ro} onCommit={(v) => set({ content: v })} />
          {!!styles?.length && (
            <Select<string>
              className="insp-select"
              ariaLabel="Стиль текста"
              disabled={ro}
              value={styleOfVars(c.vars) ?? ''}
              options={[{ value: '', label: 'Стиль: свой' }, ...styles.map((st) => ({ value: st.name, label: `Стиль: ${st.name}` }))]}
              onChange={(v) => {
                const st = styles.find((x) => x.name === v);
                if (st) set(applyStyle(st));
                else if (bindApi) for (const prop of Object.keys(c.vars ?? {})) if (/^text-/.test(c.vars![prop])) bindApi.bind(prop, null);
              }}
            />
          )}
          <Bind node={node} prop="fontFamily" api={bindApi}>
            <TextField
              className="insp-input"
              label="Шрифт"
              glyph={<Type size={12} />}
              value={String(node.fontFamily ?? '')}
              placeholder="Inter"
              disabled={ro}
              onCommit={(v) => set({ fontFamily: v || null })}
            />
          </Bind>
          <div className="insp-grid">
            <Bind node={node} prop="fontSize" api={bindApi}>
              <NumField
                glyph={<ALargeSmall size={12} />}
                label="Кегль"
                min={1}
                value={num(node.fontSize, c.fs ?? 14)}
                disabled={ro}
                onCommit={(v) => set({ fontSize: v })}
              />
            </Bind>
            <Bind node={node} prop="fontWeight" api={bindApi}>
              <Select<number>
                className="insp-select"
                ariaLabel="Насыщенность"
                disabled={ro}
                value={weightOf(node.fontWeight)}
                options={WEIGHTS}
                onChange={(v) => set({ fontWeight: String(v) })}
              />
            </Bind>
            <Bind node={node} prop="lineHeight" api={bindApi}>
              <NumField
                glyph={<ArrowUpDown size={12} />}
                label="Интерлиньяж"
                step={0.1}
                min={0}
                value={num(node.lineHeight, 0)}
                disabled={ro}
                onCommit={(v) => set({ lineHeight: v || null })}
              />
            </Bind>
            <Bind node={node} prop="letterSpacing" api={bindApi}>
              <NumField
                glyph={<MoveHorizontal size={12} />}
                label="Трекинг"
                step={0.1}
                value={num(node.letterSpacing)}
                disabled={ro}
                onCommit={(v) => set({ letterSpacing: v || null })}
              />
            </Bind>
          </div>
          <Segmented
            label="Выравнивание текста"
            value={String(node.textAlign ?? 'left')}
            disabled={ro}
            onChange={(v) => set({ textAlign: v === 'left' ? null : v })}
            options={[
              { value: 'left', label: 'Влево', icon: <TextAlignStart size={14} /> },
              { value: 'center', label: 'По центру', icon: <TextAlignCenter size={14} /> },
              { value: 'right', label: 'Вправо', icon: <TextAlignEnd size={14} /> },
            ]}
          />
        </Section>
      )}

      {onExport && (
        <Section id="export" title="Экспорт">
          <ExportBox onExport={onExport} busy={exporting} />
        </Section>
      )}
    </aside>
  );
}

// ——— Части инспектора ———

/** Свёрнутые секции — общие для всех макетов: человек раз свернул «Экспорт» — он свёрнут и дальше. */
const SECTIONS_KEY = 'purpleflow.designSections';
const closedSections = (): Set<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(SECTIONS_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
};

export function Section({ id, title, children, action }: { id: string; title: string; children: ReactNode; action?: ReactNode }) {
  const [open, setOpen] = useState(() => !closedSections().has(id));
  const toggle = () => {
    setOpen(!open);
    try {
      const s = closedSections();
      if (open) s.add(id);
      else s.delete(id);
      localStorage.setItem(SECTIONS_KEY, JSON.stringify([...s]));
    } catch {
      /* без запоминания */
    }
  };
  return (
    <section className={`insp-section ${open ? 'is-open' : ''}`}>
      <div className="insp-section-top">
        <button type="button" className="insp-section-head" aria-expanded={open} onClick={toggle}>
          {title}
          <ChevronDown size={14} />
        </button>
        {action && <div className="insp-section-action">{action}</div>}
      </div>
      <div className="insp-section-body">
        <div className="insp-section-inner">{children}</div>
      </div>
    </section>
  );
}

/** Ряд кнопок-значков: один вариант из нескольких (раскладка, выравнивание). */
export function Segmented({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  options: { value: string; label: string; icon: ReactNode }[];
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const i = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  return (
    <div className="insp-seg" role="radiogroup" aria-label={label} style={{ ['--n' as string]: options.length, ['--i' as string]: i }}>
      <span className="insp-seg-thumb" aria-hidden />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          aria-label={o.label}
          title={o.label}
          disabled={disabled}
          className={o.value === value ? 'is-on' : ''}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.icon}
        </button>
      ))}
    </div>
  );
}

/** Своё значение, пока печатаешь; Enter или уход из поля — отправить, Esc — вернуть. */
function useDraft(value: string, onCommit: (v: string) => void, multiline = false) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== value) onCommit(draft);
    setDraft(null);
  };
  return {
    value: draft ?? value,
    setDraft,
    props: {
      value: draft ?? value,
      onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
      onBlur: commit,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === 'Escape') {
          setDraft(null);
          (e.target as HTMLElement).blur();
        } else if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          (e.target as HTMLElement).blur();
        }
      },
    },
  };
}

export function TextField({
  label,
  value,
  onCommit,
  multiline,
  disabled,
  placeholder,
  glyph,
  className = 'insp-input',
}: {
  label: string;
  value: string;
  onCommit: (v: string) => void;
  multiline?: boolean;
  disabled?: boolean;
  placeholder?: string;
  glyph?: ReactNode;
  className?: string;
}) {
  const d = useDraft(value, onCommit, multiline);
  if (multiline)
    return <textarea className="insp-textarea" rows={3} aria-label={label} disabled={disabled} placeholder={placeholder} {...d.props} />;
  return (
    <label className={className} title={label}>
      {glyph && <span className="insp-glyph">{glyph}</span>}
      <input aria-label={label} disabled={disabled} placeholder={placeholder} {...d.props} />
    </label>
  );
}

/** Число со значком слева; значок — ручка: тянешь вбок — значение меняется, отпускаешь — уходит в макет. */
export function NumField({
  label,
  glyph,
  value,
  onCommit,
  min,
  max,
  step = 1,
  suffix,
  disabled,
}: {
  label: string;
  glyph: ReactNode;
  value: number;
  onCommit: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
  disabled?: boolean;
}) {
  const clamp = (v: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v));
  const round = (v: number) => Math.round(v / step) * step;
  const fmt = (v: number) => String(Number(v.toFixed(step < 1 ? 2 : 0)));
  const d = useDraft(fmt(value), (v) => {
    const n = Number(v.replace(',', '.'));
    if (v.trim() !== '' && Number.isFinite(n)) onCommit(clamp(n));
  });
  const scrub = useRef<{ x: number; v: number; moved: boolean } | null>(null);
  const down = (e: PointerEvent<HTMLSpanElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    scrub.current = { x: e.clientX, v: value, moved: false };
  };
  const move = (e: PointerEvent<HTMLSpanElement>) => {
    const s = scrub.current;
    if (!s) return;
    const dx = e.clientX - s.x;
    if (Math.abs(dx) < 2 && !s.moved) return;
    s.moved = true;
    document.body.classList.add('is-scrubbing');
    d.setDraft(fmt(clamp(round(s.v + Math.round(dx / 2) * step * (e.shiftKey ? 10 : 1)))));
  };
  const up = (e: PointerEvent<HTMLSpanElement>) => {
    const s = scrub.current;
    scrub.current = null;
    document.body.classList.remove('is-scrubbing');
    if (!s?.moved) return;
    const n = clamp(round(s.v + Math.round((e.clientX - s.x) / 2) * step * (e.shiftKey ? 10 : 1)));
    d.setDraft(null);
    if (n !== s.v) onCommit(n);
  };
  return (
    <label className={`insp-input is-num ${disabled ? 'is-disabled' : ''}`} title={label}>
      <span className="insp-glyph is-scrub" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        {glyph}
      </span>
      <input aria-label={label} inputMode="decimal" disabled={disabled} {...d.props} />
      {suffix && <span className="insp-suffix">{suffix}</span>}
    </label>
  );
}

/** Цвет: образец (открывает выбор цвета) и hex; нет цвета — «Добавить». */
export function ColorField({
  label,
  value,
  onCommit,
  disabled,
  bare,
}: {
  label: string;
  value: string | null;
  onCommit: (v: string | null) => void;
  disabled?: boolean;
  /** Без кнопки «Убрать» (значение токена убрать нельзя). */
  bare?: boolean;
}) {
  const d = useDraft(value ?? '', (v) => onCommit(v.trim() ? normHex(v) : null));
  if (value === null)
    return (
      <button type="button" className="insp-add" disabled={disabled} onClick={() => onCommit('#000000')}>
        <Plus size={13} /> Добавить
      </button>
    );
  const hex = /^#[0-9a-f]{6}/i.test(value) ? value.slice(0, 7) : /^#[0-9a-f]{3}$/i.test(value) ? normHex(value) : '#ffffff';
  return (
    <div className="insp-color">
      <label className="insp-input">
        <span className="insp-swatch" style={{ background: value }}>
          <input
            type="color"
            aria-label={`${label}: выбрать`}
            disabled={disabled}
            value={hex}
            onChange={(e) => onCommit(e.target.value.toUpperCase())}
          />
        </span>
        <input aria-label={label} disabled={disabled} spellCheck={false} {...d.props} />
      </label>
      {!disabled && !bare && (
        <button
          type="button"
          className="insp-icon-btn"
          aria-label={`Убрать: ${label.toLowerCase()}`}
          title="Убрать"
          onClick={() => onCommit(null)}
        >
          <Minus size={14} />
        </button>
      )}
    </div>
  );
}

const normHex = (v: string) => {
  const t = v.trim().replace(/^#?/, '#').toUpperCase();
  return /^#[0-9A-F]{3}$/.test(t) ? `#${[...t.slice(1)].map((x) => x + x).join('')}` : t;
};

/** Насыщенность шрифта числом: «normal» — 400, «bold» — 700, строка с числом — число. */
const weightOf = (w: unknown): number => (w === 'bold' ? 700 : w !== null && w !== '' && Number.isFinite(Number(w)) ? Number(w) : 400);

/** Путь картинки в заливке узла (если заливка — картинка). */
const imageOf = (f: unknown): string | null => {
  const p = Array.isArray(f) ? f[0] : f;
  return p && typeof p === 'object' && (p as { type?: string }).type === 'image' ? String((p as { url?: string }).url ?? '') : null;
};

const solid = (f: unknown): string | null => {
  const p = Array.isArray(f) ? f[0] : f;
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object' && (p as { type?: string }).type === 'color') return (p as { color?: string }).color ?? null;
  return null;
};
