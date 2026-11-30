// Макеты .pen в обычных чатах и задачах: верстальщик получает MCP дизайна только на чтение — каркас кода, токены,
// ассеты и сверку страницы с макетом. Макет попадает к агенту, когда его упомянули (@файл.pen), приложили файлом
// или вставили блок макета (⌖ — в описании блока путь к файлу). Сам файл агенту не читать и не править текстом.
import fs from 'node:fs';
import path from 'node:path';
import type { ExtraMcp } from '../agents/common.js';
import { DESIGN_MCP_NAME, designEndpoint } from '../designbridge.js';
import type { Kernel } from '../kernel.js';

/** Инструменты MCP дизайна, которые не правят макет: им можно без подтверждения и без сессии «Дизайн». */
export const DESIGN_READ_TOOL_NAMES = [
  'design_overview',
  'design_tree',
  'design_node',
  'design_find',
  'design_screenshot',
  'design_export',
  'design_lint',
  'design_code',
  'design_tokens',
  'design_assets',
  'design_compare',
];

/** Сколько макетов подключать к одному ходу (у каждого — свой MCP-сервер). */
const MAX = 3;

const isMockup = (f: string) => /\.pen$/i.test(f) && !/\.lib\.pen$/i.test(f) && fs.existsSync(f);

/**
 * Макеты, на которые ссылается текст: путь в обратных кавычках (так его пишет блок макета), @путь от рабочей
 * папки или абсолютный. Библиотеки (*.lib.pen) — не макеты: их подключают сами макеты.
 */
export function mockupsIn(text: string, cwd: string, files: string[] = []): string[] {
  const out = new Set<string>();
  const add = (p: string) => {
    const abs = path.resolve(cwd, p.replace(/^@/, '').replace(/^~(?=\/)/, process.env.HOME ?? '~'));
    if (isMockup(abs)) out.add(abs);
  };
  for (const m of text.matchAll(/`([^`\n]+\.pen)`/gi)) add(m[1]);
  for (const m of text.matchAll(/(?:^|\s)@?((?:~?\/|\.{0,2}\/)?[^\s`'"«»]+\.pen)(?=$|[\s.,;:!?)»])/gim)) add(m[1]);
  for (const f of files) if (isMockup(f)) out.add(path.resolve(f));
  return [...out];
}

/** MCP-серверы макетов на ход: purpleflow-design, purpleflow-design-2… — только чтение; null — моста нет. */
export function mockupMcp(session: string, turn: string, files: string[]): ExtraMcp[] {
  const out: ExtraMcp[] = [];
  for (const [i, f] of files.slice(0, MAX).entries()) {
    const url = designEndpoint(session, turn, f, true);
    if (url) out.push({ name: i ? `${DESIGN_MCP_NAME}-${i + 1}` : DESIGN_MCP_NAME, url, tools: DESIGN_READ_TOOL_NAMES });
  }
  return out;
}

/** Блок промпта: какие макеты подключены и как по ним верстать. */
export function mockupBlock(k: Kernel, files: string[]): string {
  if (!files.length) return '';
  const list = files
    .slice(0, MAX)
    .map((f, i) => `- ${f} — MCP \`${i ? `${DESIGN_MCP_NAME}-${i + 1}` : DESIGN_MCP_NAME}\``)
    .join('\n');
  return `\n\n${k.prompts.render('mockup.md', { list })}`;
}
