// Живой макет в окне: исходник .pen (копия документа из main) → раскрытый и разложенный документ для холста,
// плюс адреса узлов в терминах операций (id или «экземпляр/узел»).
import {
  collectRequirements,
  createCanvasMeasurer,
  layoutDocument,
  prepareDocument,
  type PenDocument,
  type PenNode,
  type Reuse,
} from '@purpleflow/design';
import type { RawPen } from '@purpleflow/design';
import type { DesignResources } from './designResources';

const measurer = createCanvasMeasurer();
/** Шрифты макетов — один раз и только когда открыли макет (отдельным куском сборки). */
let fonts: Promise<unknown> | null = null;
const loadFonts = () => (fonts ??= import('./designFontsCss').catch(() => null));

/**
 * Раскрыть компоненты, загрузить шрифты и иконки, разложить. Исходник не меняется (фреймы копируются по одному).
 * reuse — пересобрать только задетые правкой фреймы, остальные взять из прошлого документа;
 * imports — библиотеки макета (общая дизайн-система) по псевдониму.
 */
export async function buildDoc(
  raw: RawPen,
  resources: DesignResources,
  reuse?: Reuse,
  imports?: Record<string, RawPen>,
): Promise<PenDocument> {
  await loadFonts();
  type File = Parameters<typeof prepareDocument>[0];
  const doc = prepareDocument(raw as unknown as File, reuse, imports as unknown as Record<string, File> | undefined);
  const need = collectRequirements(doc.fresh ? { ...doc, children: [...doc.fresh] } : doc);
  await Promise.all([
    ...need.fonts.map((f) => document.fonts.load(`${f.style} ${f.weight} 16px "${f.family}"`, 'AaЯяЁё0').catch(() => [])),
    resources.loadIcons(need.icons).catch(() => {}),
  ]);
  layoutDocument(doc, { measurer });
  return doc;
}

/**
 * Адрес узла для операций: id или «экземпляр/узел/…» — для узла внутри раскрытого экземпляра компонента
 * (от самого внешнего экземпляра: так пишет переопределения движок).
 */
export function pathOf(n: PenNode): string {
  const chain: PenNode[] = [];
  for (let p: PenNode | null = n; p; p = p.$.parent) chain.unshift(p);
  const inst = chain.findIndex((p) => p.$.component);
  if (inst < 0 || chain[inst] === n) return n.id ?? '';
  return chain
    .slice(inst)
    .map((p) => p.id)
    .join('/');
}

/** Узел раскрытого документа по адресу операции. */
export function nodeAt(doc: PenDocument, path: string): PenNode | null {
  const [head, ...sub] = path.split('/').filter(Boolean);
  let n = head ? find(doc.children, head) : undefined;
  for (const seg of sub) n = n?.children?.find((c) => c.id === seg);
  return n ?? null;
}

function find(list: PenNode[], id: string): PenNode | undefined {
  for (const n of list) {
    if (n.id === id) return n;
    // Внутрь экземпляров не заходим: там id узлов компонента, они повторяются в каждом экземпляре.
    const inner = !n.$.component && n.children && find(n.children, id);
    if (inner) return inner;
  }
  return undefined;
}
