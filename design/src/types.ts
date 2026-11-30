// Типы формата .pen и вычисляемых данных движка

// ---- Формат .pen ----

export interface ColorStop {
  color: string;
  position: number;
}

export interface PaintObj {
  type: 'color' | 'gradient' | 'image';
  enabled?: boolean;
  opacity?: number;
  color?: string;
  gradientType?: 'linear' | 'radial' | 'angular';
  rotation?: number;
  size?: { width?: number; height?: number };
  colors?: ColorStop[];
  url?: string;
  mode?: 'cover' | 'stretch' | 'fit' | 'tile' | string;
}

export type Paint = string | PaintObj;
export type Fill = Paint | Paint[];

export interface Shadow {
  type: 'shadow' | string;
  shadowType?: 'outer' | 'inner';
  enabled?: boolean;
  color?: string;
  offset?: { x?: number; y?: number };
  blur?: number;
  spread?: number;
}

export type StrokeWidth = number | { top?: number; right?: number; bottom?: number; left?: number };
export type SizeValue = number | string;

export interface PenNode {
  type: string;
  id?: string;
  name?: string;
  enabled?: boolean;
  x?: number;
  y?: number;
  width?: SizeValue;
  height?: SizeValue;
  rotation?: number;
  flipX?: boolean;
  flipY?: boolean;
  opacity?: number;
  layout?: 'horizontal' | 'vertical' | 'none';
  layoutPosition?: 'absolute' | string;
  gap?: number;
  padding?: number | number[];
  alignItems?: 'start' | 'center' | 'end' | string;
  justifyContent?: 'start' | 'center' | 'end' | 'space_between' | 'space_around' | string;
  clip?: boolean;
  fill?: Fill;
  stroke?: Fill;
  strokeWidth?: StrokeWidth;
  strokeAlignment?: 'inner' | 'outer' | 'center';
  strokeLinecap?: CanvasLineCap;
  strokeLinejoin?: CanvasLineJoin;
  cornerRadius?: number | number[];
  effect?: Shadow | Shadow[];
  // текст
  content?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: string | number;
  fontStyle?: string;
  lineHeight?: number;
  letterSpacing?: number;
  textAlign?: 'left' | 'center' | 'right' | string;
  textAlignVertical?: 'top' | 'middle' | 'bottom' | string;
  textGrowth?: 'auto' | 'fixed-width' | 'fixed-width-height';
  // фигуры
  icon?: string;
  library?: string;
  geometry?: string;
  viewBox?: number[];
  fillRule?: CanvasFillRule;
  polygonCount?: number;
  startAngle?: number;
  sweepAngle?: number;
  innerRadius?: number;
  // компоненты
  reusable?: boolean;
  ref?: string;
  descendants?: Record<string, Partial<PenNode>>;
  children?: PenNode[];
  /** вычисленные данные (раскладка, кэши); не сериализуются */
  $: Computed;
  [key: string]: unknown;
}

export interface PenFile {
  version?: string;
  /** Оси тем и их значения: { mode: ['light', 'dark'] }; первое — по умолчанию. */
  themes?: Record<string, string[]>;
  /** Подключённые библиотеки .pen: псевдоним → относительный путь (URI-кодированный, как у Pen). */
  imports?: Record<string, string>;
  children?: PenNode[];
  variables?: Record<string, { type?: string; value: unknown } | unknown>;
}

// ---- Вычисляемые данные ----

export type SizeSpec = { kind: 'fixed'; value: number } | { kind: 'fill' | 'fit'; fallback?: number };

export interface Computed {
  parent: PenNode | null;
  /** id мастер-компонента, если узел — раскрытый инстанс */
  component?: string;
  /** Свойства, привязанные к переменным: свойство → имя переменной (без $). */
  vars?: Record<string, string>;
  /** Тема, в которой узел нарисован (с учётом предков). */
  theme?: Record<string, string>;
  sw: SizeSpec;
  sh: SizeSpec;
  pad: [number, number, number, number];
  // результат раскладки: позиция относительно родителя и размер
  x: number;
  y: number;
  w: number;
  h: number;
  // абсолютные координаты и границы поддерева (для отсечения и хит-теста)
  /** габарит с учётом поворота относительно точки (x, y): смещение и размер */
  ox: number;
  oy: number;
  ow: number;
  oh: number;
  ax: number;
  ay: number;
  bb: [number, number, number, number];
  layoutKey?: string;
  // текст
  font?: string;
  fs?: number;
  lh?: number;
  ls?: number;
  lines?: string[];
  lineW?: number[];
  /** смещение базовой линии от верха строки */
  base?: number;
  // кэш геометрии
  path?: Path2D | null;
  geomBox?: { x: number; y: number; w: number; h: number };
}

export interface PenDocument {
  version?: string;
  children: PenNode[];
  vars: Record<string, unknown>;
  themes: Record<string, string[]>;
  stats: { nodes: number; refs: number; missingRefs: number };
  /** Фреймы, собранные в этот раз (остальные взяты из прошлого документа уже разложенными). */
  fresh?: Set<PenNode>;
}
