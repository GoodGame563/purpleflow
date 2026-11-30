import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareDocument } from '../src/document';
import { layoutDocument, parsePad, parseSize } from '../src/layout';
import type { TextMeasurer } from '../src/host';
import type { PenNode } from '../src/types';

// моноширинный «шрифт»: каждый символ 10px, строка 20px при fontSize 10 и lineHeight 2
const measurer: TextMeasurer = {
  width: (_f, _ls, s) => s.length * 10,
  metrics: () => ({ asc: 8, desc: 2 }),
};

function lay(root: object): PenNode {
  const doc = prepareDocument({ children: [root] } as never);
  layoutDocument(doc, { measurer });
  return doc.children[0];
}

const box = (n: PenNode) => [n.$.x, n.$.y, n.$.w, n.$.h];

test('разбор размеров и отступов', () => {
  assert.deepEqual(parseSize('fill_container(390)'), { kind: 'fill', fallback: 390 });
  assert.deepEqual(parseSize(undefined), { kind: 'fit' });
  assert.deepEqual(parsePad([4, 8]), [4, 8, 4, 8]);
});

test('horizontal по умолчанию: fill делят остаток, fit по контенту', () => {
  const r = lay({
    type: 'frame',
    width: 300,
    padding: 10,
    gap: 10,
    alignItems: 'center',
    children: [
      { type: 'rectangle', width: 40, height: 20 },
      { type: 'rectangle', width: 'fill_container', height: 'fill_container' },
      { type: 'rectangle', width: 'fill_container', height: 60 },
    ],
  });
  assert.equal(r.$.h, 80); // 60 + padding
  const [a, b, c] = r.children!;
  assert.deepEqual(box(a), [10, 30, 40, 20]);
  // остаток: 300 − 2·10 (padding) − 40 − 2·10 (gap) = 220 → по 110 на каждый fill
  assert.deepEqual(box(b), [60, 10, 110, 60]);
  assert.deepEqual(box(c), [180, 10, 110, 60]);
});

test('vertical + space_between + absolute', () => {
  const r = lay({
    type: 'frame',
    layout: 'vertical',
    width: 100,
    height: 200,
    justifyContent: 'space_between',
    children: [
      { type: 'rectangle', width: 'fill_container', height: 20 },
      { type: 'rectangle', width: 50, height: 30 },
      { type: 'rectangle', width: 10, height: 10, layoutPosition: 'absolute', x: 5, y: 7 },
    ],
  });
  const [a, b, abs] = r.children!;
  assert.deepEqual(box(a), [0, 0, 100, 20]);
  assert.deepEqual(box(b), [0, 170, 50, 30]);
  assert.deepEqual(box(abs), [5, 7, 10, 10]);
});

test('текст: auto по ширине строки, fixed-width переносит слова', () => {
  const r = lay({
    type: 'frame',
    layout: 'vertical',
    width: 100,
    children: [
      { type: 'text', content: 'abc', fontSize: 10, lineHeight: 2 },
      { type: 'text', content: 'aaa bbb ccc', fontSize: 10, lineHeight: 2, textGrowth: 'fixed-width', width: 'fill_container' },
    ],
  });
  const [auto, wrap] = r.children!;
  assert.deepEqual([auto.$.w, auto.$.h], [30, 20]);
  assert.deepEqual(wrap.$.lines, ['aaa bbb', 'ccc']);
  assert.equal(wrap.$.h, 40);
  assert.equal(r.$.h, 60);
});

test('поворот вокруг (x, y) и габарит в потоке', () => {
  const r = lay({
    type: 'frame',
    children: [{ type: 'rectangle', width: 10, height: 30, rotation: 90 }],
  });
  const k = r.children![0];
  assert.ok(Math.abs(r.$.w - 30) < 1e-9 && Math.abs(r.$.h - 10) < 1e-9, `${r.$.w}×${r.$.h}`);
  assert.ok(Math.abs(k.$.ow - 30) < 1e-9 && Math.abs(k.$.oh - 10) < 1e-9);
});
