// Отрисовка макета по просьбе main: скриншот и экспорт для агента (MCP дизайна), каркас кода фрейма и сверка
// страницы с макетом. Макет берём у хозяина документа — тот же, что видят сессии, даже если экран дизайна закрыт.
import { exportPng } from '../components/DesignCanvas';
import { bridge, cleanErr } from './api';
import { buildDoc, nodeAt } from './designDoc';
import { DesignResources } from './designResources';
import { exportSvg } from './designSvg';
import { closeLibs, importsOf, openLibs } from './designLibs';
import { nodeToCode, type CodeFormat, type PenDocument, type PenNode, type RawPen } from '@purpleflow/design';

const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || p;

export function startDesignRenderService(): () => void {
  return bridge.design.onRender(async (req) => {
    let opened = false;
    try {
      const { raw } = await bridge.design.open(req.file);
      opened = true;
      const res = new DesignResources(dirName(req.file), () => {});
      // Общая дизайн-система макета — тоже: без неё токены «$ds:…» и её компоненты не нарисуются.
      const { libs } = await openLibs(req.file, raw as unknown as RawPen);
      try {
        const doc = await buildDoc(raw as unknown as RawPen, res, undefined, importsOf(libs));
        const node = req.path ? nodeAt(doc, req.path) : doc.children[0];
        if (!node) throw new Error(`Нет узла ${req.path ?? ''}`);
        // Каркас кода: раскладка уже посчитана (размеры текста — настоящим холстом).
        if (req.code) {
          const r = nodeToCode(node, req.code as CodeFormat);
          await bridge.design.reply(req.id, {
            ok: true,
            data: new TextEncoder().encode(r.code),
            mime: 'text/plain',
            width: Math.round(node.$.ow),
            height: Math.round(node.$.oh),
            info: { css: r.css, tokens: r.tokens, images: r.images, nodes: r.nodes, truncated: r.truncated },
          });
          return;
        }
        await res.preload(node);
        if (req.compare) {
          const r = await compare(doc, node, res, req.compare);
          await bridge.design.reply(req.id, { ok: true, data: r.png, mime: 'image/png', width: r.width, height: r.height, info: r.info });
          return;
        }
        // Превью: масштаб — чтобы длинная сторона уложилась в fit.
        if (req.fit) req.scale = Math.min(1, req.fit / Math.max(1, node.$.ow, node.$.oh));
        const w = Math.round(node.$.ow * (req.format === 'png' ? req.scale : 1));
        const h = Math.round(node.$.oh * (req.format === 'png' ? req.scale : 1));
        const data =
          req.format === 'svg' ? new TextEncoder().encode(exportSvg(doc, node, res)) : await exportPng(doc, node, res, req.scale);
        await bridge.design.reply(req.id, {
          ok: true,
          data,
          mime: req.format === 'svg' ? 'image/svg+xml' : 'image/png',
          width: w,
          height: h,
        });
      } finally {
        res.dispose();
        closeLibs(libs);
      }
    } catch (e) {
      await bridge.design.reply(req.id, { ok: false, error: cleanErr(e) });
    } finally {
      if (opened) void bridge.design.close(req.file);
    }
  });
}

// ——— Сверка страницы с макетом ———

/** Порог отличия пикселя (0–255 по самому разному каналу): ниже — сглаживание и шрифты, не расхождение. */
const PIXEL = 40;
const CELL = 48;

/**
 * Скриншот страницы против фрейма макета в той же ширине: доля отличающихся пикселей, области, где отличий больше
 * всего (в единицах макета), разница высоты; картинка — макет | страница | отличия (красным поверх страницы).
 */
async function compare(doc: PenDocument, node: PenNode, res: DesignResources, shot: Uint8Array) {
  const page = await createImageBitmap(new Blob([shot as BlobPart], { type: 'image/png' }));
  const W = page.width;
  const scale = W / Math.max(1, node.$.ow);
  const mock = await createImageBitmap(new Blob([(await exportPng(doc, node, res, scale)) as BlobPart], { type: 'image/png' }));
  const H = Math.min(page.height, mock.height);
  const read = (img: ImageBitmap) => {
    const c = new OffscreenCanvas(W, H);
    const x = c.getContext('2d')!;
    x.fillStyle = '#fff';
    x.fillRect(0, 0, W, H);
    x.drawImage(img, 0, 0);
    return x.getImageData(0, 0, W, H).data;
  };
  const a = read(mock);
  const b = read(page);
  const cols = Math.ceil(W / CELL);
  const rows = Math.ceil(H / CELL);
  const cells = new Uint32Array(cols * rows);
  const diff = new Uint8Array(W * H);
  let bad = 0;
  for (let i = 0, p = 0; p < W * H; p++, i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d < PIXEL) continue;
    diff[p] = 1;
    bad++;
    cells[Math.floor(Math.floor(p / W) / CELL) * cols + Math.floor((p % W) / CELL)]++;
  }
  // Области: клетки, где отличий больше трети, — от самых «красных».
  const regions = [...cells.keys()]
    .map((k) => ({ k, share: cells[k] / (CELL * CELL) }))
    .filter((c) => c.share > 0.33)
    .sort((x, y) => y.share - x.share)
    .slice(0, 12)
    .map(({ k, share }) => {
      const x = (k % cols) * CELL;
      const y = Math.floor(k / cols) * CELL;
      const r = (v: number) => Math.round(v / scale);
      return { x: r(x), y: r(y), w: r(Math.min(CELL, W - x)), h: r(Math.min(CELL, H - y)), share: Math.round(share * 100) };
    });
  // Картинка: макет | страница | отличия поверх приглушённой страницы.
  const k = Math.min(1, 1800 / (W * 3 + 32));
  const tw = Math.round(W * k);
  const th = Math.round(Math.max(mock.height, page.height) * k);
  const out = new OffscreenCanvas(tw * 3 + 32, th);
  const o = out.getContext('2d')!;
  o.fillStyle = '#1b1b1f';
  o.fillRect(0, 0, out.width, out.height);
  o.drawImage(mock, 0, 0, tw, mock.height * k);
  o.drawImage(page, tw + 16, 0, tw, page.height * k);
  const over = new OffscreenCanvas(W, H);
  const ov = over.getContext('2d')!;
  ov.globalAlpha = 0.35;
  ov.drawImage(page, 0, 0);
  ov.globalAlpha = 1;
  const red = ov.getImageData(0, 0, W, H);
  for (let p = 0; p < W * H; p++)
    if (diff[p]) {
      red.data[p * 4] = 255;
      red.data[p * 4 + 1] = 40;
      red.data[p * 4 + 2] = 90;
      red.data[p * 4 + 3] = 255;
    }
  ov.putImageData(red, 0, 0);
  o.drawImage(over, (tw + 16) * 2, 0, tw, H * k);
  const png = new Uint8Array(await (await out.convertToBlob({ type: 'image/png' })).arrayBuffer());
  return {
    png,
    width: out.width,
    height: out.height,
    info: {
      mismatch: Math.round((bad / Math.max(1, W * H)) * 1000) / 10,
      regions,
      scale: Math.round(scale * 1000) / 1000,
      frame: { width: Math.round(node.$.ow), height: Math.round(node.$.oh) },
      page: { width: page.width, height: page.height },
      heightDelta: Math.round((page.height - mock.height) / scale),
    },
  };
}
