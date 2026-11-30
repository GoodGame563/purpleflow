// Контракт между движком и средой исполнения.
// core не знает ни про Electron, ни про DOM-интерфейс: всё платформенное приходит через host.

/** Измерение текста. Реализация по умолчанию — createCanvasMeasurer(); в тестах — любая заглушка. */
export interface TextMeasurer {
  width(font: string, letterSpacing: number, text: string): number;
  metrics(font: string): { asc: number; desc: number };
}

export interface ImageResource {
  source: CanvasImageSource;
  width: number;
  height: number;
}

/** Ресурсы для отрисовки. Синхронные: если ресурс ещё не готов — вернуть null, движок нарисует заглушку. */
export interface Resources {
  /** иконка как список SVG path `d` в системе координат 24×24 (см. svgIconToPaths) */
  icon(name: string): readonly string[] | null;
  image(url: string | undefined): ImageResource | null;
}

export const noResources: Resources = {
  icon: () => null,
  image: () => null,
};

/** Измеритель на OffscreenCanvas с кэшем (браузер, Electron, воркеры). */
export function createCanvasMeasurer(): TextMeasurer {
  const ctx = new OffscreenCanvas(1, 1).getContext('2d')!;
  let curFont = '';
  let curLs = 0;
  const widths = new Map<string, number>();
  const metrics = new Map<string, { asc: number; desc: number }>();
  const set = (font: string, ls: number) => {
    if (font !== curFont) ctx.font = curFont = font;
    if (ls !== curLs) {
      ctx.letterSpacing = `${ls}px`;
      curLs = ls;
    }
  };
  return {
    width(font, ls, text) {
      const key = `${font}|${ls}|${text}`;
      let w = widths.get(key);
      if (w === undefined) {
        set(font, ls);
        w = ctx.measureText(text).width;
        widths.set(key, w);
      }
      return w;
    },
    metrics(font) {
      let m = metrics.get(font);
      if (!m) {
        set(font, 0);
        const t = ctx.measureText('HgЯй');
        m = { asc: t.fontBoundingBoxAscent, desc: t.fontBoundingBoxDescent };
        metrics.set(font, m);
      }
      return m;
    },
  };
}
