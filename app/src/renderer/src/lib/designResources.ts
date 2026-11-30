// Ресурсы движка макетов в окне PurpleFlow: иконки lucide (из lucide-react, без отдельного пакета) и картинки
// из папки макета. Окно не грузит file:// (CSP) — картинки читает ядро, сюда они приходят байтами и идут через blob-URL.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { svgIconToPaths, type ImageResource, type Resources } from '@purpleflow/design';
import { bridge } from './api';

/** arrow-right → ArrowRight: так lucide-react называет иконки. */
const pascal = (name: string) =>
  name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');

type IconMap = Record<string, Parameters<typeof createElement>[0]>;
let lucide: Promise<IconMap> | null = null;
/** Набор иконок грузится один раз и отдельным куском — только когда открыт макет. */
const icons = () => (lucide ??= import('lucide-react').then((m) => m.icons as unknown as IconMap));

export class DesignResources implements Resources {
  private readonly iconPaths = new Map<string, string[] | null>();
  private readonly images = new Map<string, HTMLImageElement | 'loading' | 'error'>();
  private readonly urls: string[] = [];
  private readonly loads = new Map<string, Promise<void>>();

  /** dir — папка макета: относительные пути картинок — от неё; onChange — дорисовать кадр, когда что-то догрузилось. */
  constructor(
    private readonly dir: string,
    private readonly onChange: () => void,
  ) {}

  async loadIcons(names: string[]): Promise<void> {
    const missing = names.filter((n) => !this.iconPaths.has(n));
    if (!missing.length) return;
    const all = await icons();
    for (const n of missing) {
      const Icon = all[pascal(n)];
      this.iconPaths.set(n, Icon ? svgIconToPaths(renderToStaticMarkup(createElement(Icon))) : null);
    }
  }

  icon(name: string): readonly string[] | null {
    return this.iconPaths.get(name) ?? null;
  }

  image(url: string | undefined): ImageResource | null {
    if (!url) return null;
    const img = this.images.get(url);
    if (img === undefined) {
      this.images.set(url, 'loading');
      this.loads.set(url, this.load(url));
      return null;
    }
    if (typeof img === 'string' || !img.complete || !img.naturalWidth) return null;
    return { source: img, width: img.naturalWidth, height: img.naturalHeight };
  }

  /** Сеть и data: — как есть; путь — файл в папке макета, байтами из ядра. */
  private async load(url: string) {
    try {
      let src = url;
      if (!/^(https?:|data:|blob:)/.test(url)) {
        const rel = url.replace(/^file:\/\//, '');
        const f = await bridge.core.readChatFile(this.dir, decodeURIComponent(rel));
        if (!f.media?.data) throw new Error('не картинка');
        src = URL.createObjectURL(new Blob([f.media.data as BlobPart], { type: f.media.mime }));
        this.urls.push(src);
      }
      const el = new Image();
      el.decoding = 'async';
      this.images.set(url, el);
      await new Promise<void>((done) => {
        el.onload = () => {
          this.onChange();
          done();
        };
        el.onerror = () => {
          this.images.set(url, 'error');
          done();
        };
        el.src = src;
      });
    } catch {
      this.images.set(url, 'error');
    }
  }

  /** Дождаться картинок узла и его потомков — перед экспортом и скриншотом, иначе на их месте будут заглушки. */
  async preload(n: { fill?: unknown; children?: unknown[] }): Promise<void> {
    const urls: string[] = [];
    const walk = (x: { fill?: unknown; stroke?: unknown; children?: unknown[] }) => {
      for (const f of [x.fill, x.stroke].flat())
        if (f && typeof f === 'object' && (f as { type?: string }).type === 'image') urls.push(String((f as { url?: string }).url ?? ''));
      for (const c of x.children ?? []) walk(c as typeof x);
    };
    walk(n);
    for (const u of urls.filter(Boolean)) this.image(u);
    await Promise.all(urls.map((u) => this.loads.get(u)));
  }

  /** Макет закрыли — blob-URL картинок больше не нужны. */
  dispose() {
    for (const u of this.urls) URL.revokeObjectURL(u);
    this.urls.length = 0;
  }
}
