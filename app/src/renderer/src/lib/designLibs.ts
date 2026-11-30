// Библиотеки макета (общая дизайн-система): imports .pen — псевдоним → путь относительно макета, сегменты
// URI-кодированы (так пишет Pen). Открываются у хозяина документа (main), как сам макет.
import type { RawPen } from '@purpleflow/design';
import { bridge } from './api';

export interface Lib {
  alias: string;
  file: string;
  raw: RawPen;
}

/** Имя и псевдоним общей системы по умолчанию. */
export const LIB_FILE = 'design-system.lib.pen';
export const LIB_ALIAS = 'ds';

const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || p;
const sep = (p: string) => (p.includes('\\') && !p.includes('/') ? '\\' : '/');

/** Абсолютный путь библиотеки: rel — от папки макета, сегменты URI-кодированы. */
export function libPath(file: string, rel: string): string {
  const s = sep(file);
  const parts = dirOf(file).split(/[\\/]/);
  for (const seg of rel.split('/')) {
    const d = (() => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })();
    if (d === '..') parts.pop();
    else if (d && d !== '.') parts.push(d);
  }
  return parts.join(s);
}

/** Путь библиотеки для imports: относительно папки макета, сегменты URI-кодированы. */
export function relImport(file: string, lib: string): string {
  const from = dirOf(file).split(/[\\/]/);
  const to = lib.split(/[\\/]/);
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => '..'), ...to.slice(i)].map(encodeURIComponent).join('/');
}

/** Открыть библиотеки макета; что не открылось — в missing (файла нет или он битый). */
export async function openLibs(file: string, raw: RawPen): Promise<{ libs: Lib[]; missing: string[] }> {
  const libs: Lib[] = [];
  const missing: string[] = [];
  for (const [alias, rel] of Object.entries((raw.imports ?? {}) as Record<string, string>)) {
    if (typeof rel !== 'string' || rel.startsWith('pencil:')) continue;
    const path = libPath(file, rel);
    try {
      const r = await bridge.design.open(path);
      libs.push({ alias, file: path, raw: r.raw as unknown as RawPen });
    } catch {
      missing.push(rel);
    }
  }
  return { libs, missing };
}

export const closeLibs = (libs: Lib[]) => libs.forEach((l) => void bridge.design.close(l.file).catch(() => {}));

/** Библиотеки для движка: псевдоним → исходник. */
export const importsOf = (libs: Lib[]) => Object.fromEntries(libs.map((l) => [l.alias, l.raw]));
