// Макеты для вёрстки в чатах и задачах: где их находим и какой MCP дизайна получает агент.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setDesignBridge } from './designbridge.js';
import { DESIGN_READ_TOOL_NAMES, mockupMcp, mockupsIn } from './services/mockups.js';

test('mockupsIn: путь из блока макета, @упоминание, вложение; библиотеки и несуществующее — нет', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mockups-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'design'));
  for (const f of ['a.pen', 'b.pen', 'c.pen', 'design-system.lib.pen']) fs.writeFileSync(path.join(root, 'design', f), '{"children":[]}');
  const a = path.join(root, 'design', 'a.pen');
  const b = path.join(root, 'design', 'b.pen');
  const c = path.join(root, 'design', 'c.pen');
  const text = [
    'Сверстай блок:',
    `Блок макета a.pen: кнопка «Купить», адрес узла \`btn\`\n- файл макета: \`${a}\``,
    'и ещё @design/b.pen, а библиотеку @design/design-system.lib.pen не трогай,',
    'а вот @design/нет.pen нет.',
  ].join('\n');
  assert.deepEqual(mockupsIn(text, root, [c, path.join(root, 'x.txt')]), [a, b, c]);
  assert.deepEqual(mockupsIn('просто текст', root), []);
});

test('mockupMcp: адрес только для чтения, свои имена у нескольких макетов; без моста — ничего', () => {
  setDesignBridge(null);
  assert.deepEqual(mockupMcp('chat', 'turn', ['/x/a.pen']), []);
  setDesignBridge({ port: 4000, key: '00'.repeat(16) });
  try {
    const m = mockupMcp('chat', 'turn', ['/x/a.pen', '/x/b.pen']);
    assert.deepEqual(
      m.map((x) => x.name),
      ['purpleflow-design', 'purpleflow-design-2'],
    );
    assert.match(m[0].url, /^http:\/\/127\.0\.0\.1:4000\/mcp\/[\w-]+\/[\w-]+\/[\w-]+\/ro\/[0-9a-f]{32}$/);
    assert.ok(!m[0].tools.includes('design_set'), 'правящих инструментов нет');
    assert.deepEqual(m[0].tools, DESIGN_READ_TOOL_NAMES);
  } finally {
    setDesignBridge(null);
  }
});
