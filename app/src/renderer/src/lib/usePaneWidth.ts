// Ширина боковой панели, которую тянут за край: та же ручка-капсула, что у панели навигации и чата.
// side — с какой стороны панели ручка: left — панель справа (тянем влево — шире), right — панель слева.
import { useRef, useState, type PointerEvent } from 'react';

export function usePaneWidth(key: string, def: number, min: number, max: number, side: 'left' | 'right') {
  const [width, setWidth] = useState(() => {
    try {
      const v = Number(localStorage.getItem(key));
      return v ? Math.min(max, Math.max(min, v)) : def;
    } catch {
      return def;
    }
  });
  const drag = useRef<{ x: number; w: number } | null>(null);
  const end = (e: PointerEvent<HTMLElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    document.body.classList.remove('is-pane-resizing');
    setWidth((w) => {
      try {
        localStorage.setItem(key, String(w));
      } catch {
        /* без запоминания */
      }
      return w;
    });
  };
  const handle = {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, w: width };
      document.body.classList.add('is-pane-resizing');
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (!d) return;
      const dx = e.clientX - d.x;
      setWidth(Math.round(Math.min(max, Math.max(min, d.w + (side === 'right' ? dx : -dx)))));
    },
    onPointerUp: end,
    onPointerCancel: end,
    /** Двойной щелчок — ширина по умолчанию. */
    onDoubleClick: () => {
      setWidth(def);
      try {
        localStorage.removeItem(key);
      } catch {
        /* без запоминания */
      }
    },
  };
  return { width, handle };
}
