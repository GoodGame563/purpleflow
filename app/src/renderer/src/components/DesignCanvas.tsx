// Холст макета .pen: движок рисует сцену в canvas 2D, здесь — камера (пан, масштаб), выбор, наведение и правка мышью.
// Правка: перетащить блок (в свободной раскладке — сдвиг, в потоке — порядок), потянуть за угол (размер),
// двойной клик по тексту — правка текста. Пока тянешь — контур на новом месте; отпустил — одна операция хозяину.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { documentBounds, hitTest, renderScene, type DesignOp, type PenDocument, type PenNode, type Resources } from '@purpleflow/design';
import { pathOf } from '../lib/designDoc';

/** Цвета оверлеев: фон холста, подписи фреймов, выделение. */
const UI = {
  canvas: '#141416',
  label: '#6d6f77',
  labelOn: '#e2e3e8',
  select: 'rgba(255, 255, 255, 0.9)',
  hover: 'rgba(255, 255, 255, 0.4)',
  /** Правка агента и новое место при перетаскивании — акцент PurpleFlow. */
  flash: '#b2a5f5',
  font: '500 11.5px "Geist Variable", "Geist", system-ui, sans-serif',
};
const HANDLE = 7;

export interface DesignCanvasApi {
  fitAll(): void;
  fitNode(n: PenNode): void;
  zoomBy(factor: number): void;
  /** Текущий масштаб, 1 — 100 %. */
  zoom(): number;
  /** Прямоугольник узла на экране (CSS-пиксели относительно холста). */
  screenRect(n: PenNode): { x: number; y: number; w: number; h: number };
  /** Середина видимой между панелями части холста — в координатах макета. */
  center(): { x: number; y: number };
}

export interface AgentMark {
  nodes: PenNode[];
  /** Имя на курсоре. */
  name: string;
  /** Правит (а не смотрит) — свечение ярче. */
  edit: boolean;
  /** Ход кончился — подсветка гаснет. */
  leaving: boolean;
  /** Адреса узлов — в атрибут слоя, для сквозных тестов. */
  paths: string[];
}

interface Props {
  doc: PenDocument | null;
  resources: Resources;
  selected: PenNode | null;
  onSelect: (n: PenNode | null) => void;
  /** Камера изменилась — экран показывает масштаб. */
  onZoom?: (zoom: number) => void;
  /** Номер «перерисуй»: растёт, когда догрузились картинки. */
  tick?: number;
  /** Что только что поменял агент — подсветить контуром. */
  flash?: PenNode[];
  /** Агент за работой: узлы, за которые он взялся, — светятся переливом прямо на холсте, рядом его курсор. */
  agent?: AgentMark | null;
  /** Сколько холста по краям закрыто плавающими панелями: «вписать» и масштаб кнопками — по видимой части. */
  insets?: { left: number; right: number; top?: number; bottom?: number };
  /** Правка мышью: операции — хозяину документа; editText — двойной клик по тексту. Нет — только просмотр. */
  edit?: {
    commit: (ops: DesignOp[]) => void;
    editText: (n: PenNode) => void;
    /** Бросили файлы картинок: точка в мировых координатах и узел под ней. */
    dropFiles?: (files: File[], at: { x: number; y: number }, hit: PenNode | null) => void;
  };
}

/** Блок стоит свободно (x, y): верхний уровень, группа, layout none, absolute. Иначе — в потоке родителя. */
export function isFree(n: PenNode): boolean {
  const p = n.$.parent;
  return !p || p.type === 'group' || p.layout === 'none' || n.layoutPosition === 'absolute';
}
/** Узел из исходника, а не из раскрытого экземпляра компонента: его можно перемещать и менять местами. */
const plain = (n: PenNode) => !pathOf(n).includes('/');

type Corner = 'nw' | 'ne' | 'sw' | 'se';
type Drag =
  | { kind: 'pan'; x: number; y: number; camX: number; camY: number; moved: boolean }
  | {
      kind: 'move';
      node: PenNode;
      x: number;
      y: number;
      wx: number;
      wy: number;
      moved: boolean;
      dx: number;
      dy: number;
      hit: PenNode | null;
    }
  | { kind: 'resize'; node: PenNode; corner: Corner; x: number; y: number; dx: number; dy: number };

export const DesignCanvas = forwardRef<DesignCanvasApi, Props>(function DesignCanvas(
  { doc, resources, selected, onSelect, onZoom, tick, flash, edit, insets, agent },
  ref,
) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLCanvasElement>(null);
  const agentRef = useRef(agent);
  agentRef.current = agent;
  /** Где подсветка сейчас — в мировых координатах: плавно догоняет цель и не отстаёт от пана и масштаба. */
  const glow = useRef<{ box: { x: number; y: number; w: number; h: number } | null; alpha: number; last: number }>({
    box: null,
    alpha: 0,
    last: 0,
  });
  const cam = useRef({ x: 0, y: 0, zoom: 0.1 });
  const view = useRef({ w: 0, h: 0, dpr: 1 });
  const hovered = useRef<PenNode | null>(null);
  const pending = useRef(false);
  const drawRef = useRef<() => void>(() => {});
  const drag = useRef<Drag | null>(null);
  const space = useRef(false);
  const [cursor, setCursor] = useState<string>('default');

  const request = () => {
    if (pending.current) return;
    pending.current = true;
    requestAnimationFrame(() => {
      pending.current = false;
      drawRef.current();
    });
  };
  const toScreen = (x: number, y: number) => ({ x: (x - cam.current.x) * cam.current.zoom, y: (y - cam.current.y) * cam.current.zoom });
  const box = (n: PenNode) => ({ x: n.$.ax + n.$.ox, y: n.$.ay + n.$.oy, w: n.$.ow, h: n.$.oh });

  drawRef.current = () => {
    const c = canvas.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const { w, h, dpr } = view.current;
    const k = cam.current;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = UI.canvas;
    ctx.fillRect(0, 0, c.width, c.height);
    // Камера — в атрибуте: сквозные тесты по ней находят блоки на экране.
    c.dataset.cam = JSON.stringify(k);
    if (!doc) return;
    renderScene(ctx, doc, { camera: k, width: w, height: h, pixelRatio: dpr, resources, background: UI.canvas });
    // Подписи фреймов и обводки — в экранных координатах.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = UI.font;
    ctx.letterSpacing = '0px';
    ctx.textBaseline = 'bottom';
    const root = rootOf(selected);
    for (const n of doc.children) {
      if (n.enabled === false) continue;
      const { x, y } = toScreen(n.$.ax, n.$.ay);
      const fw = n.$.w * k.zoom;
      if (fw < 50 || x > w || y < 0 || x + fw < 0 || y - 16 > h) continue;
      ctx.fillStyle = n === root ? UI.labelOn : UI.label;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y - 18, fw, 18);
      ctx.clip();
      ctx.fillText(n.name ?? n.id ?? '', x, y - 6);
      ctx.restore();
    }
    const rect = (b: { x: number; y: number; w: number; h: number }, color: string, width: number, dash: number[] = []) => {
      const p = toScreen(b.x, b.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
      ctx.strokeRect(p.x, p.y, b.w * k.zoom, b.h * k.zoom);
      ctx.setLineDash([]);
    };
    for (const n of flash ?? []) rect(box(n), UI.flash, 2);
    if (hovered.current && hovered.current !== selected) rect(box(hovered.current), UI.hover, 1);
    if (selected) {
      const b = box(selected);
      rect(b, UI.select, 1.5);
      if (edit && !drag.current) {
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = UI.flash;
        ctx.lineWidth = 1;
        for (const [cx, cy] of corners(b)) {
          const p = toScreen(cx, cy);
          ctx.fillRect(p.x - HANDLE / 2, p.y - HANDLE / 2, HANDLE, HANDLE);
          ctx.strokeRect(p.x - HANDLE / 2, p.y - HANDLE / 2, HANDLE, HANDLE);
        }
      }
    }
    // Перетаскивание: контур на новом месте; в потоке — линия, куда встанет блок.
    const d = drag.current;
    if (d?.kind === 'move' && d.moved) {
      if (isFree(d.node)) {
        const b = box(d.node);
        rect({ ...b, x: b.x + d.dx, y: b.y + d.dy }, UI.flash, 1.5, [4, 3]);
        sizeLabel(ctx, toScreen(b.x + d.dx, b.y + d.dy + b.h), `${Math.round(d.node.$.x + d.dx)}, ${Math.round(d.node.$.y + d.dy)}`);
      } else {
        const slot = flowSlot(d.node, d.wx + d.dx, d.wy + d.dy);
        if (slot) {
          const a = toScreen(slot.x0, slot.y0);
          const z = toScreen(slot.x1, slot.y1);
          ctx.strokeStyle = UI.flash;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(z.x, z.y);
          ctx.stroke();
        }
      }
    }
    if (d?.kind === 'resize') {
      const r = resized(d);
      rect(r, UI.flash, 1.5, [4, 3]);
      sizeLabel(ctx, toScreen(r.x, r.y + r.h), `${Math.round(r.w)} × ${Math.round(r.h)}`);
    }
    drawAgent(performance.now());
  };

  /** Слой агента: перелив по блоку и курсор. Свой холст поверх сцены — анимация не перерисовывает макет. */
  const drawAgent = (now: number) => {
    const c = layer.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const { dpr } = view.current;
    const k = cam.current;
    const g = glow.current;
    const a = agentRef.current;
    const dt = g.last ? Math.min(64, Math.max(0, now - g.last)) : 16;
    g.last = now;
    let target: { x: number; y: number; w: number; h: number } | null = null;
    for (const n of a?.nodes ?? []) {
      const b = box(n);
      target = target
        ? {
            x: Math.min(target.x, b.x),
            y: Math.min(target.y, b.y),
            w: Math.max(target.x + target.w, b.x + b.w) - Math.min(target.x, b.x),
            h: Math.max(target.y + target.h, b.y + b.h) - Math.min(target.y, b.y),
          }
        : b;
    }
    // Перелетает к следующему блоку за ~250 мс; в мире, а не на экране — поэтому не дёргается при прокрутке.
    if (target) {
      const q = g.box ? 1 - Math.exp(-dt / 90) : 1;
      const p = g.box ?? target;
      g.box = {
        x: p.x + (target.x - p.x) * q,
        y: p.y + (target.y - p.y) * q,
        w: p.w + (target.w - p.w) * q,
        h: p.h + (target.h - p.h) * q,
      };
    }
    const want = a && target && !a.leaving ? 1 : 0;
    g.alpha += (want - g.alpha) * (1 - Math.exp(-dt / (want ? 140 : 320)));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    if (!g.box || g.alpha < 0.01) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = g.alpha;
    const p = toScreen(g.box.x, g.box.y);
    const w = Math.max(2, g.box.w * k.zoom);
    const h = Math.max(2, g.box.h * k.zoom);
    const r = Math.min(8, w / 4, h / 4);
    const still = REDUCED_MOTION();
    const t = still ? 0 : now;
    // Перелив внутри блока: лёгкий тон и светлая полоса, которая проходит наискосок.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(p.x, p.y, w, h, r);
    ctx.clip();
    ctx.fillStyle = 'rgba(138, 116, 238, 0.07)';
    ctx.fillRect(p.x, p.y, w, h);
    if (!still) {
      const band = Math.max(60, (w + h) * 0.22);
      // Полоса идёт слева направо и уходит за край целиком, потом — снова.
      const at = p.x - band - h * 0.6 + ((t / 2200) % 1) * (w + h * 0.6 + band * 2);
      const sweep = ctx.createLinearGradient(at, p.y, at + band, p.y + band * 0.6);
      sweep.addColorStop(0, 'rgba(167, 139, 250, 0)');
      sweep.addColorStop(0.5, 'rgba(196, 181, 253, 0.2)');
      sweep.addColorStop(1, 'rgba(167, 139, 250, 0)');
      ctx.fillStyle = sweep;
      ctx.fillRect(p.x, p.y, w, h);
    }
    ctx.restore();
    // Рамка — бегущий по кругу фиолетовый перелив, со свечением, которое дышит.
    const cx = p.x + w / 2;
    const cy = p.y + h / 2;
    const ring = ctx.createConicGradient(t / 900, cx, cy);
    ring.addColorStop(0, '#8a74ee');
    ring.addColorStop(0.25, '#d8b4fe');
    ring.addColorStop(0.5, '#6d5ae6');
    ring.addColorStop(0.75, '#c084fc');
    ring.addColorStop(1, '#8a74ee');
    const breath = still ? 0.5 : 0.5 + 0.5 * Math.sin(t / 420);
    ctx.save();
    ctx.shadowColor = 'rgba(138, 116, 238, 0.9)';
    ctx.shadowBlur = (a?.edit ? 18 : 12) + breath * 10;
    ctx.strokeStyle = ring;
    ctx.lineWidth = a?.edit ? 2.5 : 2;
    ctx.beginPath();
    ctx.roundRect(p.x - 2, p.y - 2, w + 4, h + 4, r + 2);
    ctx.stroke();
    ctx.restore();
    // Курсор с именем — у правого нижнего угла блока, как будто агент только что по нему щёлкнул.
    const name = a?.name ?? '';
    const mx = p.x + Math.min(w * 0.85, w - 6);
    const my = p.y + Math.min(h * 0.8, h - 4);
    ctx.save();
    ctx.translate(mx, my);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#8a74ee';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.fill(CURSOR);
    ctx.shadowColor = 'transparent';
    ctx.stroke(CURSOR);
    if (name) {
      ctx.font = UI.font;
      const tw = ctx.measureText(name).width;
      ctx.shadowColor = 'rgba(138, 116, 238, 0.8)';
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 3;
      ctx.fillStyle = '#8a74ee';
      ctx.beginPath();
      ctx.roundRect(18, 14, tw + 16, 21, [6, 10, 10, 10]);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'middle';
      ctx.fillText(name, 26, 25);
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  };
  // Пока агент на холсте — слой анимируется сам, без перерисовки макета; ушёл — слой гаснет и чистится.
  const active = Boolean(agent);
  useEffect(() => {
    if (!active) {
      glow.current = { box: null, alpha: 0, last: 0 };
      drawAgent(performance.now());
      return;
    }
    let raf = 0;
    const tick = (now: number) => {
      drawAgent(now);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- рисует по ссылкам, перезапуск — только по появлению агента
  }, [active]);

  const fitRect = (x0: number, y0: number, x1: number, y1: number, pad = 56) => {
    const { w: fullW, h: fullH } = view.current;
    const ins = insetsRef.current;
    const left = Math.min(ins.left, fullW / 2);
    const right = Math.min(ins.right, fullW / 2);
    const top = ins.top ?? 0;
    const bottom = ins.bottom ?? 0;
    const vw = fullW - left - right;
    const vh = fullH - top - bottom;
    if (!fullW || !fullH) {
      pendingFit.current = [x0, y0, x1, y1];
      return;
    }
    pendingFit.current = null;
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    const zoom = Math.min((vw - pad * 2) / w, (vh - pad * 2) / h, 4);
    cam.current = { zoom, x: x0 - (vw / zoom - w) / 2 - left / zoom, y: y0 - (vh / zoom - h) / 2 - top / zoom };
    onZoom?.(zoom);
    request();
  };
  const insetsRef = useRef({ left: 0, right: 0, top: 0, bottom: 0 });
  insetsRef.current = { left: 0, right: 0, top: 0, bottom: 0, ...insets };
  // «Вписать» до того, как холст узнал свой размер (только что открыли сессию), — выполняется, когда размер придёт.
  const pendingFit = useRef<[number, number, number, number] | null>(null);
  const zoomAt = (sx: number, sy: number, factor: number) => {
    const k = cam.current;
    const z = Math.min(64, Math.max(0.005, k.zoom * factor));
    const wx = k.x + sx / k.zoom;
    const wy = k.y + sy / k.zoom;
    cam.current = { zoom: z, x: wx - sx / z, y: wy - sy / z };
    onZoom?.(z);
    request();
  };

  useImperativeHandle(ref, () => ({
    fitAll() {
      const b = doc && documentBounds(doc);
      if (b) fitRect(b.x0, b.y0, b.x1, b.y1);
    },
    fitNode(n) {
      fitRect(n.$.ax, n.$.ay, n.$.ax + n.$.w, n.$.ay + n.$.h);
    },
    zoomBy(f) {
      const i = insetsRef.current;
      zoomAt(i.left + (view.current.w - i.left - i.right) / 2, view.current.h / 2, f);
    },
    zoom: () => cam.current.zoom,
    center() {
      const i = insetsRef.current;
      const k = cam.current;
      const sx = i.left + (view.current.w - i.left - i.right) / 2;
      const sy = (i.top ?? 0) + (view.current.h - (i.top ?? 0) - (i.bottom ?? 0)) / 2;
      return { x: k.x + sx / k.zoom, y: k.y + sy / k.zoom };
    },
    screenRect(n) {
      const b = box(n);
      const p = toScreen(b.x, b.y);
      return { x: p.x, y: p.y, w: b.w * cam.current.zoom, h: b.h * cam.current.zoom };
    },
  }));

  // Размер холста — по контейнеру, в пикселях экрана.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      const w = el.clientWidth;
      const h = el.clientHeight;
      view.current = { w, h, dpr };
      const c = canvas.current;
      // Холст уже убрали (например, файл пропал) — наблюдатель мог успеть сработать.
      if (!c) return;
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      c.style.width = `${w}px`;
      c.style.height = `${h}px`;
      const l = layer.current;
      if (l) {
        l.width = c.width;
        l.height = c.height;
        l.style.width = `${w}px`;
        l.style.height = `${h}px`;
      }
      const fit = pendingFit.current;
      if (fit && w && h) fitRect(...fit);
      // Сразу, а не в следующем кадре: смена размера очищает холст, и кадр без рисунка мигал бы при ресайзе панелей.
      drawRef.current();
    });
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- один наблюдатель на жизнь холста
  }, []);

  useEffect(request, [doc, selected, tick, flash]);

  // Колесо: прокрутка — пан, с ⌘/Ctrl или щипок — масштаб. Слушатель не пассивный — иначе страница уедет.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)));
      else {
        const k = cam.current;
        cam.current = { ...k, x: k.x + e.deltaX / k.zoom, y: k.y + e.deltaY / k.zoom };
        request();
      }
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    // Пробел — рука: тянуть холст, даже когда под курсором блок.
    const down = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isTyping(e)) {
        space.current = true;
        setCursor('grab');
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        space.current = false;
        setCursor('default');
      }
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      c.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toWorld = (sx: number, sy: number) => ({ x: cam.current.x + sx / cam.current.zoom, y: cam.current.y + sy / cam.current.zoom });
  /** Угол выделения под курсором — потянуть за размер. */
  const cornerAt = (sx: number, sy: number): Corner | null => {
    if (!selected || !edit) return null;
    const b = box(selected);
    const names: Corner[] = ['nw', 'ne', 'sw', 'se'];
    const i = corners(b).findIndex(([cx, cy]) => {
      const p = toScreen(cx, cy);
      return Math.abs(p.x - sx) <= HANDLE && Math.abs(p.y - sy) <= HANDLE;
    });
    return i < 0 ? null : names[i];
  };

  const finish = (d: Drag) => {
    if (!edit) return;
    if (d.kind === 'resize') {
      const r = resized(d);
      const n = d.node;
      const props: Record<string, unknown> = { width: Math.max(1, Math.round(r.w)), height: Math.max(1, Math.round(r.h)) };
      // Тянули левый или верхний угол — свободный блок сдвигается, чтобы противоположный угол остался на месте.
      if (isFree(n) && d.corner !== 'se') {
        props.x = Math.round(n.$.x + (r.x - box(n).x));
        props.y = Math.round(n.$.y + (r.y - box(n).y));
      }
      edit.commit([{ op: 'set', path: pathOf(n), props }]);
      return;
    }
    if (d.kind !== 'move' || !d.moved) return;
    const n = d.node;
    if (isFree(n)) {
      if (Math.round(d.dx) || Math.round(d.dy))
        edit.commit([{ op: 'set', path: pathOf(n), props: { x: Math.round(n.$.x + d.dx), y: Math.round(n.$.y + d.dy) } }]);
      return;
    }
    // В потоке — новый порядок среди соседей (только у узлов из исходника, не внутри экземпляра).
    const slot = flowSlot(n, d.wx + d.dx, d.wy + d.dy);
    const parent = n.$.parent;
    if (!slot || !parent || !plain(n) || !plain(parent)) return;
    const from = parent.children!.indexOf(n);
    if (slot.index === from) return;
    edit.commit([{ op: 'move', path: n.id!, parent: parent.id!, index: slot.index }]);
  };

  return (
    <div
      className="design-stage"
      ref={stage}
      onDragOver={(e) => {
        if (edit?.dropFiles && [...e.dataTransfer.items].some((i) => i.kind === 'file')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={(e) => {
        const files = [...e.dataTransfer.files].filter((f) => /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(f.name));
        if (!files.length || !edit?.dropFiles || !doc || !canvas.current) return;
        e.preventDefault();
        const r = canvas.current.getBoundingClientRect();
        const w = toWorld(e.clientX - r.left, e.clientY - r.top);
        edit.dropFiles(files, w, hitTest(doc.children, w.x, w.y));
      }}
    >
      <canvas
        ref={canvas}
        className="design-canvas"
        style={{ cursor }}
        aria-label="Холст макета"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const sx = e.nativeEvent.offsetX;
          const sy = e.nativeEvent.offsetY;
          const w = toWorld(sx, sy);
          const corner = cornerAt(sx, sy);
          if (corner && selected) {
            drag.current = { kind: 'resize', node: selected, corner, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
            return;
          }
          const hit = doc && !space.current && e.button === 0 ? hitTest(doc.children, w.x, w.y) : null;
          if (!hit || !edit) {
            drag.current = { kind: 'pan', x: e.clientX, y: e.clientY, camX: cam.current.x, camY: cam.current.y, moved: false };
            return;
          }
          // Тянем то, что под курсором; но если выделен вложенный блок и курсор на его содержимом — сам выделенный
          // (выделили карточку — тянется карточка, а не текст в ней). Фрейм верхнего уровня так не перехватывает.
          let owner: PenNode | null = hit;
          while (owner && owner !== selected) owner = owner.$.parent;
          const node = owner && selected?.$.parent ? selected : hit;
          drag.current = { kind: 'move', node, x: e.clientX, y: e.clientY, wx: w.x, wy: w.y, moved: false, dx: 0, dy: 0, hit };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) {
            if (!doc) return;
            const sx = e.nativeEvent.offsetX;
            const sy = e.nativeEvent.offsetY;
            const c = cornerAt(sx, sy);
            setCursor(space.current ? 'grab' : c === 'nw' || c === 'se' ? 'nwse-resize' : c ? 'nesw-resize' : 'default');
            const w = toWorld(sx, sy);
            const hit = hitTest(doc.children, w.x, w.y);
            if (hit !== hovered.current) {
              hovered.current = hit;
              request();
            }
            return;
          }
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (d.kind === 'pan') {
            if (!d.moved && Math.hypot(dx, dy) > 3) {
              d.moved = true;
              setCursor('grabbing');
            }
            if (d.moved) {
              cam.current = { ...cam.current, x: d.camX - dx / cam.current.zoom, y: d.camY - dy / cam.current.zoom };
              request();
            }
            return;
          }
          if (d.kind === 'move' && !d.moved && Math.hypot(dx, dy) > 3) {
            d.moved = true;
            if (d.node !== selected) onSelect(d.node);
          }
          d.dx = dx / cam.current.zoom;
          d.dy = dy / cam.current.zoom;
          request();
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          setCursor(space.current ? 'grab' : 'default');
          if (!d) return;
          if (d.kind === 'pan') {
            if (!d.moved) {
              // Клик по пустому месту (или без правки) — выбор того, что под курсором.
              const w = toWorld(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
              let hit = doc ? hitTest(doc.children, w.x, w.y) : null;
              if (hit && e.altKey && selected && hit !== selected) hit = selected.$.parent ?? selected;
              onSelect(hit);
            }
            return;
          }
          if (d.kind === 'move' && !d.moved) {
            // Клик без движения: выбор; Alt — подняться к родителю выделенного.
            let hit = d.hit;
            if (hit && e.altKey && selected && hit !== selected) hit = selected.$.parent ?? selected;
            onSelect(hit);
            return;
          }
          finish(d);
          request();
        }}
        onDoubleClick={(e) => {
          if (!doc || !edit) return;
          const w = toWorld(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
          const hit = hitTest(doc.children, w.x, w.y);
          if (hit?.type === 'text') {
            onSelect(hit);
            edit.editText(hit);
          }
        }}
        onPointerLeave={() => {
          hovered.current = null;
          request();
        }}
      />
      <canvas ref={layer} className="design-agent-layer" aria-hidden data-agent={agent?.name} data-agent-at={agent?.paths.join(' ')} />
    </div>
  );
});

/** Курсор агента — стрелка, остриём в точку. */
const CURSOR = new Path2D('M2 1.5 16 9.2l-6.3 1.6-3.1 6.4L2 1.5Z');
const REDUCED_MOTION = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

const corners = (b: { x: number; y: number; w: number; h: number }): [number, number][] => [
  [b.x, b.y],
  [b.x + b.w, b.y],
  [b.x, b.y + b.h],
  [b.x + b.w, b.y + b.h],
];

/** Новый прямоугольник при изменении размера: тянем угол, противоположный стоит. */
function resized(d: Extract<Drag, { kind: 'resize' }>) {
  const n = d.node;
  const b = { x: n.$.ax + n.$.ox, y: n.$.ay + n.$.oy, w: n.$.ow, h: n.$.oh };
  const west = d.corner === 'nw' || d.corner === 'sw';
  const north = d.corner === 'nw' || d.corner === 'ne';
  const w = Math.max(1, b.w + (west ? -d.dx : d.dx));
  const h = Math.max(1, b.h + (north ? -d.dy : d.dy));
  return { x: west ? b.x + b.w - w : b.x, y: north ? b.y + b.h - h : b.y, w, h };
}

/** Куда встанет блок в потоке родителя: индекс среди остальных детей (как у операции move) и линия-подсказка. */
function flowSlot(n: PenNode, wx: number, wy: number) {
  const p = n.$.parent;
  if (!p?.children) return null;
  const horizontal = p.layout !== 'vertical';
  const others = p.children.filter((c) => c !== n);
  const flow = (c: PenNode) => c.enabled !== false && c.layoutPosition !== 'absolute';
  const pos = horizontal ? wx : wy;
  let index = others.length;
  for (let i = 0; i < others.length; i++) {
    const s = others[i];
    if (!flow(s)) continue;
    if (pos < (horizontal ? s.$.ax + s.$.w / 2 : s.$.ay + s.$.h / 2)) {
      index = i;
      break;
    }
  }
  const next = others.slice(index).find(flow);
  const prev = others.slice(0, index).filter(flow).at(-1);
  const at = next
    ? (horizontal ? next.$.ax : next.$.ay) - 2
    : prev
      ? (horizontal ? prev.$.ax + prev.$.w : prev.$.ay + prev.$.h) + 2
      : horizontal
        ? p.$.ax
        : p.$.ay;
  return horizontal ? { index, x0: at, y0: p.$.ay, x1: at, y1: p.$.ay + p.$.h } : { index, x0: p.$.ax, y0: at, x1: p.$.ax + p.$.w, y1: at };
}

function sizeLabel(ctx: CanvasRenderingContext2D, at: { x: number; y: number }, text: string) {
  ctx.font = UI.font;
  ctx.textBaseline = 'top';
  const w = ctx.measureText(text).width + 10;
  ctx.fillStyle = UI.flash;
  ctx.fillRect(at.x, at.y + 4, w, 18);
  ctx.fillStyle = '#141416';
  ctx.fillText(text, at.x + 5, at.y + 7);
}

const isTyping = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return Boolean(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable));
};

/** Фрейм верхнего уровня, в котором лежит узел. */
export function rootOf(n: PenNode | null): PenNode | null {
  while (n?.$.parent) n = n.$.parent;
  return n;
}

/** PNG узла в масштабе scale — тем же движком, без оверлеев. */
export async function exportPng(doc: PenDocument, n: PenNode, resources: Resources, scale = 2): Promise<Uint8Array> {
  const w = Math.max(1, Math.round(n.$.ow * scale));
  const h = Math.max(1, Math.round(n.$.oh * scale));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d')!;
  renderScene(ctx as unknown as CanvasRenderingContext2D, doc, {
    camera: { x: n.$.ax + n.$.ox, y: n.$.ay + n.$.oy, zoom: scale },
    width: w,
    height: h,
    pixelRatio: 1,
    resources,
  });
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
}
