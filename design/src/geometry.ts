// Геометрия без DOM: габариты SVG-путей и разбор SVG-иконок в набор path.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const NUM = /[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/y;

class Reader {
  i = 0;
  private readonly s: string;
  constructor(s: string) {
    this.s = s;
  }
  private skip(): void {
    while (this.i < this.s.length && /[\s,]/.test(this.s[this.i])) this.i++;
  }
  done(): boolean {
    this.skip();
    return this.i >= this.s.length;
  }
  command(): string | null {
    this.skip();
    const c = this.s[this.i];
    if (c && /[a-zA-Z]/.test(c)) {
      this.i++;
      return c;
    }
    return null;
  }
  hasNumber(): boolean {
    this.skip();
    const c = this.s[this.i];
    return c !== undefined && /[-+.\d]/.test(c);
  }
  number(): number {
    this.skip();
    NUM.lastIndex = this.i;
    const m = NUM.exec(this.s);
    if (!m) throw new Error(`bad number at ${this.i}`);
    this.i = NUM.lastIndex;
    return Number(m[0]);
  }
  /** флаги дуги могут идти слитно: «a1 1 0 011 1» */
  flag(): boolean {
    this.skip();
    return this.s[this.i++] === '1';
  }
}

/** корни производной кубической Безье по одной оси, в (0, 1) */
function cubicExtrema(p0: number, p1: number, p2: number, p3: number): number[] {
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = p1 - p0;
  const out: number[] = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) out.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      out.push((-b + sq) / (2 * a), (-b - sq) / (2 * a));
    }
  }
  return out.filter((t) => t > 0 && t < 1);
}

const cubicAt = (p0: number, p1: number, p2: number, p3: number, t: number) => {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
};

/** Точные габариты пути (без учёта толщины обводки). */
export function pathBounds(d: string): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const add = (x: number, y: number) => {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  };
  const cubic = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) => {
    add(dx, dy);
    for (const t of cubicExtrema(ax, bx, cx, dx)) add(cubicAt(ax, bx, cx, dx, t), cubicAt(ay, by, cy, dy, t));
    for (const t of cubicExtrema(ay, by, cy, dy)) add(cubicAt(ax, bx, cx, dx, t), cubicAt(ay, by, cy, dy, t));
  };
  // квадратичная → кубическая
  const quad = (ax: number, ay: number, qx: number, qy: number, bx: number, by: number) =>
    cubic(ax, ay, ax + (2 / 3) * (qx - ax), ay + (2 / 3) * (qy - ay), bx + (2 / 3) * (qx - bx), by + (2 / 3) * (qy - by), bx, by);

  const r = new Reader(d);
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  let cx = 0; // последняя контрольная точка (для S/T)
  let cy = 0;
  let prev = '';
  let cmd: string | null = null;

  try {
    while (!r.done()) {
      const c = r.command();
      if (c) cmd = c;
      else if (!cmd || !r.hasNumber()) break;
      const rel: boolean = cmd === cmd.toLowerCase();
      const C: string = cmd.toUpperCase();
      const ox = rel ? x : 0;
      const oy = rel ? y : 0;
      switch (C) {
        case 'M':
          x = ox + r.number();
          y = oy + r.number();
          sx = x;
          sy = y;
          add(x, y);
          cmd = rel ? 'l' : 'L'; // последующие пары — lineto
          break;
        case 'L':
          x = ox + r.number();
          y = oy + r.number();
          add(x, y);
          break;
        case 'H':
          x = ox + r.number();
          add(x, y);
          break;
        case 'V':
          y = oy + r.number();
          add(x, y);
          break;
        case 'C': {
          const ax = ox + r.number(),
            ay = oy + r.number();
          const bx = ox + r.number(),
            by = oy + r.number();
          const ex = ox + r.number(),
            ey = oy + r.number();
          cubic(x, y, ax, ay, bx, by, ex, ey);
          [cx, cy, x, y] = [bx, by, ex, ey];
          break;
        }
        case 'S': {
          const [ax, ay] = prev === 'C' || prev === 'S' ? [2 * x - cx, 2 * y - cy] : [x, y];
          const bx = ox + r.number(),
            by = oy + r.number();
          const ex = ox + r.number(),
            ey = oy + r.number();
          cubic(x, y, ax, ay, bx, by, ex, ey);
          [cx, cy, x, y] = [bx, by, ex, ey];
          break;
        }
        case 'Q': {
          const qx = ox + r.number(),
            qy = oy + r.number();
          const ex = ox + r.number(),
            ey = oy + r.number();
          quad(x, y, qx, qy, ex, ey);
          [cx, cy, x, y] = [qx, qy, ex, ey];
          break;
        }
        case 'T': {
          const [qx, qy] = prev === 'Q' || prev === 'T' ? [2 * x - cx, 2 * y - cy] : [x, y];
          const ex = ox + r.number(),
            ey = oy + r.number();
          quad(x, y, qx, qy, ex, ey);
          [cx, cy, x, y] = [qx, qy, ex, ey];
          break;
        }
        case 'A': {
          const rx = Math.abs(r.number());
          const ry = Math.abs(r.number());
          const rot = r.number();
          const large = r.flag();
          const sweep = r.flag();
          const ex = ox + r.number();
          const ey = oy + r.number();
          arcPoints(x, y, rx, ry, rot, large, sweep, ex, ey, add);
          x = ex;
          y = ey;
          break;
        }
        case 'Z':
          x = sx;
          y = sy;
          break;
        default:
          return finish();
      }
      prev = C;
    }
  } catch {
    /* обрезанная геометрия — берём то, что успели */
  }
  return finish();

  function finish(): Box {
    if (x0 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
}

/** Дуга SVG (endpoint → center, спецификация SVG F.6.5), дискретизация точками. */
function arcPoints(
  x1: number,
  y1: number,
  rx: number,
  ry: number,
  rotDeg: number,
  large: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
  add: (x: number, y: number) => void,
): void {
  add(x2, y2);
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return;
  const phi = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy;
  const yp = -sin * dx + cos * dy;
  const lambda = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const den = rx * rx * yp * yp + ry * ry * xp * xp;
  let k = Math.sqrt(Math.max(0, num / den));
  if (large === sweep) k = -k;
  const cxp = (k * rx * yp) / ry;
  const cyp = (-k * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const steps = 32;
  for (let i = 1; i < steps; i++) {
    const t = t1 + (dt * i) / steps;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    add(cos * ex - sin * ey + cx, sin * ex + cos * ey + cy);
  }
}

// ---------- SVG-иконки ----------

const f = (v: string | undefined) => Number(v) || 0;

/** Разбирает SVG (lucide и подобные) в список path `d`: path, circle, ellipse, rect, line, polyline, polygon. */
export function svgIconToPaths(svg: string): string[] {
  const out: string[] = [];
  const tagRe = /<(path|circle|ellipse|rect|line|polyline|polygon)\b([^>]*?)\/?>/g;
  for (const m of svg.matchAll(tagRe)) {
    const a: Record<string, string> = {};
    for (const at of m[2].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) a[at[1]] = at[2];
    switch (m[1]) {
      case 'path':
        if (a.d) out.push(a.d);
        break;
      case 'circle':
      case 'ellipse': {
        const cx = f(a.cx);
        const cy = f(a.cy);
        const rx = m[1] === 'circle' ? f(a.r) : f(a.rx);
        const ry = m[1] === 'circle' ? f(a.r) : f(a.ry);
        out.push(`M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0z`);
        break;
      }
      case 'rect': {
        const x = f(a.x);
        const y = f(a.y);
        const w = f(a.width);
        const h = f(a.height);
        const r = Math.min(f(a.rx ?? a.ry), w / 2, h / 2);
        out.push(
          r > 0
            ? `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`
            : `M${x} ${y}h${w}v${h}h${-w}z`,
        );
        break;
      }
      case 'line':
        out.push(`M${f(a.x1)} ${f(a.y1)}L${f(a.x2)} ${f(a.y2)}`);
        break;
      default: {
        const pts = (a.points ?? '')
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (pts.length < 4) break;
        let d = `M${pts[0]} ${pts[1]}`;
        for (let i = 2; i + 1 < pts.length; i += 2) d += `L${pts[i]} ${pts[i + 1]}`;
        out.push(m[1] === 'polygon' ? d + 'z' : d);
      }
    }
  }
  return out;
}
