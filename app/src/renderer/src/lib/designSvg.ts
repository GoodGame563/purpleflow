// SVG-экспорт макета тем же движком: renderScene рисует в «холст», который вместо пикселей собирает SVG.
// Поддержано то, чем рисует движок: пути (Path2D), заливки цветом, градиентами и картинками, обводки, текст,
// картинки, прозрачность, обрезка, тени (фильтром). Обводка «внутрь/наружу» в SVG выходит по центру контура.
import { renderScene, type PenDocument, type PenNode, type Resources } from '@purpleflow/design';

type M = [number, number, number, number, number, number];
const ID: M = [1, 0, 0, 1, 0, 0];
const mul = (a: M, b: M): M => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5],
];
const num = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''));
const mat = (m: M) => `matrix(${m.map(num).join(' ')})`;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Path2D для SVG: куски пути (d) со своей матрицей — addPath с трансформацией так и остаётся отдельным куском. */
class SvgPath {
  pieces: { d: string; m?: M }[] = [];
  private cur = '';
  constructor(src?: string | SvgPath) {
    if (typeof src === 'string') this.pieces.push({ d: src });
    else if (src) this.pieces.push(...src.all());
  }
  all() {
    return this.cur ? [...this.pieces, { d: this.cur }] : [...this.pieces];
  }
  moveTo(x: number, y: number) {
    this.cur += `M${num(x)} ${num(y)}`;
  }
  lineTo(x: number, y: number) {
    this.cur += `L${num(x)} ${num(y)}`;
  }
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number) {
    this.cur += `C${[a, b, c, d, x, y].map(num).join(' ')}`;
  }
  quadraticCurveTo(a: number, b: number, x: number, y: number) {
    this.cur += `Q${[a, b, x, y].map(num).join(' ')}`;
  }
  closePath() {
    this.cur += 'Z';
  }
  rect(x: number, y: number, w: number, h: number) {
    this.cur += `M${num(x)} ${num(y)}h${num(w)}v${num(h)}h${num(-w)}Z`;
  }
  roundRect(x: number, y: number, w: number, h: number, r: number | number[] = 0) {
    const [tl, tr, br, bl] = Array.isArray(r) ? [r[0] ?? 0, r[1] ?? r[0] ?? 0, r[2] ?? r[0] ?? 0, r[3] ?? r[1] ?? r[0] ?? 0] : [r, r, r, r];
    const a = (rx: number, ex: number, ey: number) =>
      rx ? `A${num(rx)} ${num(rx)} 0 0 1 ${num(ex)} ${num(ey)}` : `L${num(ex)} ${num(ey)}`;
    this.cur +=
      `M${num(x + tl)} ${num(y)}L${num(x + w - tr)} ${num(y)}${a(tr, x + w, y + tr)}` +
      `L${num(x + w)} ${num(y + h - br)}${a(br, x + w - br, y + h)}L${num(x + bl)} ${num(y + h)}${a(bl, x, y + h - bl)}` +
      `L${num(x)} ${num(y + tl)}${a(tl, x + tl, y)}Z`;
  }
  ellipse(cx: number, cy: number, rx: number, ry: number, rot: number, a0: number, a1: number, ccw = false) {
    const full = Math.abs(a1 - a0) >= Math.PI * 2 - 1e-6;
    const pt = (a: number) => [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
    const [sx, sy] = pt(a0);
    this.cur += `${this.cur ? 'L' : 'M'}${num(sx)} ${num(sy)}`;
    if (full) {
      const [mx, my] = pt(a0 + Math.PI);
      this.cur += `A${num(rx)} ${num(ry)} ${num((rot * 180) / Math.PI)} 1 1 ${num(mx)} ${num(my)}A${num(rx)} ${num(ry)} ${num((rot * 180) / Math.PI)} 1 1 ${num(sx)} ${num(sy)}`;
      return;
    }
    const sweep = ccw ? a0 - a1 : a1 - a0;
    const large = ((sweep % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) > Math.PI ? 1 : 0;
    const [ex, ey] = pt(a1);
    this.cur += `A${num(rx)} ${num(ry)} ${num((rot * 180) / Math.PI)} ${large} ${ccw ? 0 : 1} ${num(ex)} ${num(ey)}`;
  }
  arc(cx: number, cy: number, r: number, a0: number, a1: number, ccw = false) {
    this.ellipse(cx, cy, r, r, 0, a0, a1, ccw);
  }
  addPath(p: SvgPath, m?: DOMMatrix2DInit) {
    const mm: M | undefined = m ? [m.a ?? 1, m.b ?? 0, m.c ?? 0, m.d ?? 1, m.e ?? 0, m.f ?? 0] : undefined;
    if (this.cur) {
      this.pieces.push({ d: this.cur });
      this.cur = '';
    }
    for (const piece of p.all()) this.pieces.push({ d: piece.d, m: mm && piece.m ? mul(mm, piece.m) : (mm ?? piece.m) });
  }
}

interface Grad {
  kind: 'linear' | 'radial' | 'conic';
  args: number[];
  stops: [number, string][];
  addColorStop(o: number, c: string): void;
}
interface Pat {
  kind: 'pattern';
  img: CanvasImageSource;
  repeat: string;
  m?: M;
  setTransform(m: DOMMatrix2DInit): void;
}
type Paint = string | Grad | Pat;

interface St {
  m: M;
  fill: Paint;
  stroke: Paint;
  lw: number;
  cap: string;
  join: string;
  alpha: number;
  font: string;
  ls: string;
  baseline: string;
  shadow: { color: string; blur: number; x: number; y: number };
  /** Фильтр канваса: движок ставит blur(Npx) — размытие слоя. */
  filter: string;
  dash: number[];
  /** Групп, открытых обрезками с последнего save. */
  open: number;
}

/** Подменённый 2D-контекст: собирает SVG. Реализовано только то, что вызывает движок. */
class SvgCtx {
  out: string[] = [];
  defs: string[] = [];
  private st: St = this.fresh();
  private stack: St[] = [];
  private ids = 0;
  private imgs = new Map<CanvasImageSource, string>();
  private fresh(): St {
    return {
      m: ID,
      fill: '#000',
      stroke: '#000',
      lw: 1,
      cap: 'butt',
      join: 'miter',
      alpha: 1,
      font: '10px sans-serif',
      ls: '0px',
      baseline: 'alphabetic',
      shadow: { color: 'rgba(0,0,0,0)', blur: 0, x: 0, y: 0 },
      filter: 'none',
      dash: [],
      open: 0,
    };
  }
  private id = (p: string) => `${p}${++this.ids}`;
  // Свойства, которые движок пишет и читает.
  set fillStyle(v: Paint) {
    this.st.fill = v;
  }
  get fillStyle() {
    return this.st.fill;
  }
  set strokeStyle(v: Paint) {
    this.st.stroke = v;
  }
  get strokeStyle() {
    return this.st.stroke;
  }
  set lineWidth(v: number) {
    this.st.lw = v;
  }
  get lineWidth() {
    return this.st.lw;
  }
  set lineCap(v: string) {
    this.st.cap = v;
  }
  set lineJoin(v: string) {
    this.st.join = v;
  }
  set globalAlpha(v: number) {
    this.st.alpha = v;
  }
  get globalAlpha() {
    return this.st.alpha;
  }
  set font(v: string) {
    this.st.font = v;
  }
  get font() {
    return this.st.font;
  }
  set letterSpacing(v: string) {
    this.st.ls = v;
  }
  set textBaseline(v: string) {
    this.st.baseline = v;
  }
  set shadowColor(v: string) {
    this.st.shadow.color = v;
  }
  set shadowBlur(v: number) {
    this.st.shadow.blur = v;
  }
  set shadowOffsetX(v: number) {
    this.st.shadow.x = v;
  }
  set shadowOffsetY(v: number) {
    this.st.shadow.y = v;
  }
  set imageSmoothingEnabled(_v: boolean) {}
  set imageSmoothingQuality(_v: string) {}
  get filter() {
    return this.st.filter;
  }
  set filter(v: string) {
    this.st.filter = v;
  }
  setLineDash(d: number[]) {
    this.st.dash = d;
  }

  save() {
    this.stack.push({ ...this.st, shadow: { ...this.st.shadow }, open: 0 });
  }
  restore() {
    for (let i = 0; i < this.st.open; i++) this.out.push('</g>');
    const prev = this.stack.pop();
    if (prev) this.st = prev;
  }
  setTransform(a: number | DOMMatrix2DInit, b = 0, c = 0, d = 1, e = 0, f = 0) {
    this.st.m = typeof a === 'number' ? [a, b, c, d, e, f] : [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0];
  }
  getTransform() {
    const [a, b, c, d, e, f] = this.st.m;
    return new DOMMatrix([a, b, c, d, e, f]);
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number) {
    this.st.m = mul(this.st.m, [a, b, c, d, e, f]);
  }
  translate(x: number, y: number) {
    this.transform(1, 0, 0, 1, x, y);
  }
  scale(x: number, y: number) {
    this.transform(x, 0, 0, y, 0, 0);
  }
  rotate(a: number) {
    this.transform(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0);
  }

  // Текущий путь контекста (beginPath/rect/… без Path2D).
  private path = new SvgPath();
  beginPath() {
    this.path = new SvgPath();
  }
  moveTo(x: number, y: number) {
    this.path.moveTo(x, y);
  }
  lineTo(x: number, y: number) {
    this.path.lineTo(x, y);
  }
  rect(x: number, y: number, w: number, h: number) {
    this.path.rect(x, y, w, h);
  }
  roundRect(x: number, y: number, w: number, h: number, r?: number | number[]) {
    this.path.roundRect(x, y, w, h, r);
  }
  closePath() {
    this.path.closePath();
  }

  createLinearGradient(...args: number[]): Grad {
    return {
      kind: 'linear',
      args,
      stops: [],
      addColorStop(o, c) {
        this.stops.push([o, c]);
      },
    };
  }
  createRadialGradient(...args: number[]): Grad {
    return {
      kind: 'radial',
      args,
      stops: [],
      addColorStop(o, c) {
        this.stops.push([o, c]);
      },
    };
  }
  createConicGradient(...args: number[]): Grad {
    return {
      kind: 'conic',
      args,
      stops: [],
      addColorStop(o, c) {
        this.stops.push([o, c]);
      },
    };
  }
  createPattern(img: CanvasImageSource, repeat: string): Pat {
    return {
      kind: 'pattern',
      img,
      repeat,
      setTransform(m: DOMMatrix2DInit) {
        this.m = [m.a ?? 1, m.b ?? 0, m.c ?? 0, m.d ?? 1, m.e ?? 0, m.f ?? 0];
      },
    };
  }

  /** Краска → значение атрибута fill/stroke (градиенты и узоры — в defs). */
  private paint(p: Paint): string {
    if (typeof p === 'string') return p;
    if (p.kind === 'pattern') {
      const id = this.id('p');
      const { url, w, h } = this.image(p.img);
      this.defs.push(
        `<pattern id="${id}" patternUnits="userSpaceOnUse" width="${num(w)}" height="${num(h)}"${p.m ? ` patternTransform="${mat(p.m)}"` : ''}><image href="${url}" width="${num(w)}" height="${num(h)}"/></pattern>`,
      );
      return `url(#${id})`;
    }
    if (p.kind === 'conic') return p.stops[0]?.[1] ?? '#000';
    const id = this.id('g');
    const stops = p.stops.map(([o, c]) => `<stop offset="${num(o)}" stop-color="${esc(c)}"/>`).join('');
    const [a, b, c, d, e, f] = p.args;
    this.defs.push(
      p.kind === 'linear'
        ? `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(a)}" y1="${num(b)}" x2="${num(c)}" y2="${num(d)}">${stops}</linearGradient>`
        : `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" fx="${num(a)}" fy="${num(b)}" fr="${num(c)}" cx="${num(d)}" cy="${num(e)}" r="${num(f)}">${stops}</radialGradient>`,
    );
    return `url(#${id})`;
  }

  private image(img: CanvasImageSource): { url: string; w: number; h: number } {
    const el = img as HTMLImageElement;
    const w = el.naturalWidth || (el as unknown as { width: number }).width || 1;
    const h = el.naturalHeight || (el as unknown as { height: number }).height || 1;
    let url = this.imgs.get(img);
    if (!url) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d')!.drawImage(img, 0, 0);
      url = c.toDataURL('image/png');
      this.imgs.set(img, url);
    }
    return { url, w, h };
  }

  private common(): string {
    const s = this.st;
    let a = ` transform="${mat(s.m)}"`;
    if (s.alpha < 1) a += ` opacity="${num(s.alpha)}"`;
    // Размытие и смещение канвас задаёт в пикселях устройства — в единицах элемента делим на масштаб.
    const k = Math.hypot(s.m[0], s.m[1]) || 1;
    const parts: string[] = [];
    if ((s.shadow.blur || s.shadow.x || s.shadow.y) && !/rgba\([^)]*,\s*0\)$/.test(s.shadow.color.replace(/\s/g, '')))
      parts.push(
        `<feDropShadow dx="${num(s.shadow.x / k)}" dy="${num(s.shadow.y / k)}" stdDeviation="${num(s.shadow.blur / 2 / k)}" flood-color="${esc(s.shadow.color)}"/>`,
      );
    const blur = /blur\(([\d.]+)px\)/.exec(s.filter)?.[1];
    if (blur && Number(blur) > 0) parts.push(`<feGaussianBlur stdDeviation="${num(Number(blur) / k)}"/>`);
    if (parts.length) {
      const id = this.id('s');
      this.defs.push(`<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%">${parts.join('')}</filter>`);
      a += ` filter="url(#${id})"`;
    }
    return a;
  }
  private pathEl(p: SvgPath, attrs: string, rule?: string) {
    const pieces = p.all();
    const plainD = pieces
      .filter((x) => !x.m)
      .map((x) => x.d)
      .join('');
    const ruleA = rule === 'evenodd' ? ' fill-rule="evenodd"' : '';
    if (pieces.every((x) => !x.m)) return `<path d="${plainD}"${ruleA}${attrs}/>`;
    // Куски со своей матрицей — внутри группы с общей трансформацией.
    const inner = pieces.map((x) => `<path d="${x.d}"${ruleA}${x.m ? ` transform="${mat(x.m)}"` : ''}/>`).join('');
    return `<g${attrs}>${inner}</g>`;
  }

  fill(a?: SvgPath | string, b?: string) {
    const p = a instanceof SvgPath ? a : this.path;
    const rule = typeof a === 'string' ? a : b;
    this.out.push(this.pathEl(p, ` fill="${this.paint(this.st.fill)}"${this.common()}`, rule));
  }
  stroke(p: SvgPath = this.path) {
    const s = this.st;
    const dash = s.dash.length ? ` stroke-dasharray="${s.dash.map(num).join(' ')}"` : '';
    this.out.push(
      this.pathEl(
        p,
        ` fill="none" stroke="${this.paint(s.stroke)}" stroke-width="${num(s.lw)}" stroke-linecap="${s.cap}" stroke-linejoin="${s.join}"${dash}${this.common()}`,
      ),
    );
  }
  fillRect(x: number, y: number, w: number, h: number) {
    const p = new SvgPath();
    p.rect(x, y, w, h);
    this.fill(p);
  }
  strokeRect(x: number, y: number, w: number, h: number) {
    const p = new SvgPath();
    p.rect(x, y, w, h);
    this.stroke(p);
  }
  clearRect() {}
  clip(a?: SvgPath | string, b?: string) {
    const p = a instanceof SvgPath ? a : this.path;
    const rule = typeof a === 'string' ? a : b;
    const id = this.id('c');
    this.defs.push(
      `<clipPath id="${id}"${rule === 'evenodd' ? ' clip-rule="evenodd"' : ''}>${this.pathEl(p, ` transform="${mat(this.st.m)}"`, rule)}</clipPath>`,
    );
    this.out.push(`<g clip-path="url(#${id})">`);
    this.st.open++;
  }
  fillText(text: string, x: number, y: number) {
    const s = this.st;
    const m = /(italic\s+)?(\d{3}|bold|normal)?\s*([\d.]+)px\s+(.+)$/.exec(s.font);
    const base =
      s.baseline === 'top'
        ? 'text-before-edge'
        : s.baseline === 'middle'
          ? 'central'
          : s.baseline === 'bottom'
            ? 'text-after-edge'
            : 'alphabetic';
    const ls = parseFloat(s.ls) || 0;
    this.out.push(
      `<text x="${num(x)}" y="${num(y)}" fill="${this.paint(s.fill)}" font-size="${m?.[3] ?? 10}" font-family="${esc(m?.[4] ?? 'sans-serif')}"${m?.[2] ? ` font-weight="${m[2]}"` : ''}${m?.[1] ? ' font-style="italic"' : ''}${ls ? ` letter-spacing="${num(ls)}"` : ''} dominant-baseline="${base}" xml:space="preserve"${this.common()}>${esc(text)}</text>`,
    );
  }
  measureText(t: string) {
    const c = document.createElement('canvas').getContext('2d')!;
    c.font = this.st.font;
    return c.measureText(t);
  }
  drawImage(img: CanvasImageSource, ...a: number[]) {
    const { url, w, h } = this.image(img);
    if (a.length === 2 || a.length === 4) {
      const [x, y, dw = w, dh = h] = a;
      this.out.push(
        `<image href="${url}" x="${num(x)}" y="${num(y)}" width="${num(dw)}" height="${num(dh)}" preserveAspectRatio="none"${this.common()}/>`,
      );
      return;
    }
    const [sx, sy, sw, sh, dx, dy, dw, dh] = a;
    this.out.push(
      `<svg x="${num(dx)}" y="${num(dy)}" width="${num(dw)}" height="${num(dh)}" viewBox="${num(sx)} ${num(sy)} ${num(sw)} ${num(sh)}" preserveAspectRatio="none"${this.common()}><image href="${url}" width="${num(w)}" height="${num(h)}"/></svg>`,
    );
  }
}

/** SVG узла: размер — габарит узла, в единицах макета. */
export function exportSvg(doc: PenDocument, n: PenNode, resources: Resources): string {
  const ctx = new SvgCtx();
  const w = Math.max(1, Math.round(n.$.ow));
  const h = Math.max(1, Math.round(n.$.oh));
  const real = globalThis.Path2D;
  // Движок строит фигуры через Path2D — на время экспорта это наш путь, который помнит команды.
  (globalThis as { Path2D: unknown }).Path2D = SvgPath;
  try {
    renderScene(ctx as unknown as CanvasRenderingContext2D, doc, {
      camera: { x: n.$.ax + n.$.ox, y: n.$.ay + n.$.oy, zoom: 1 },
      width: w,
      height: h,
      pixelRatio: 1,
      resources,
    });
  } finally {
    (globalThis as { Path2D: unknown }).Path2D = real;
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    (ctx.defs.length ? `<defs>${ctx.defs.join('')}</defs>` : '') +
    ctx.out.join('') +
    `</svg>\n`
  );
}
