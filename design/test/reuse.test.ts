import { test } from 'node:test';
import assert from 'node:assert/strict';
import { affectedRoots, prepareDocument } from '../src/document';
import { layoutDocument } from '../src/layout';
import type { PenFile } from '../src/types';

const measurer = { width: (_f: string, _ls: number, s: string) => s.length * 7, metrics: () => ({ asc: 12, desc: 4 }) };

const file = (): PenFile =>
  ({
    children: [
      // Фрейм с компонентом; экземпляр — в «Странице», а в «Пустом» — ничего связанного.
      {
        id: 'ds',
        type: 'frame',
        children: [
          { id: 'btn', type: 'frame', reusable: true, width: 100, height: 40, children: [{ id: 'lbl', type: 'text', content: 'OK' }] },
        ],
      },
      { id: 'page', type: 'frame', width: 400, layout: 'vertical', children: [{ id: 'inst', type: 'ref', ref: 'btn' }] },
      { id: 'card', type: 'frame', children: [{ id: 'nested', type: 'ref', ref: 'page' }] },
      { id: 'empty', type: 'frame', width: 10, height: 10, x: 500 },
    ],
  }) as unknown as PenFile;

test('affectedRoots: свой фрейм и фреймы с экземплярами задетых компонентов — по цепочке', () => {
  const raw = file();
  assert.deepEqual([...affectedRoots(raw, ['lbl'])].sort(), ['card', 'ds', 'page']);
  assert.deepEqual([...affectedRoots(raw, ['empty'])], ['empty']);
  assert.deepEqual([...affectedRoots(raw, ['inst/lbl'])].sort(), ['card', 'page'], 'узел внутри экземпляра — по экземпляру');
  assert.deepEqual([...affectedRoots(raw, ['нет-такого'])], []);
});

test('prepareDocument с reuse: незадетые фреймы — те же объекты, задетые — собраны заново', () => {
  const raw = file();
  const first = prepareDocument(raw);
  layoutDocument(first, { measurer });
  (raw.children![3] as { x: number }).x = 700;
  const next = prepareDocument(raw, { prev: first, dirty: new Set(['empty']) });
  layoutDocument(next, { measurer });
  assert.equal(next.children[0], first.children[0], 'незадетый фрейм — тот же объект');
  assert.equal(next.children[1], first.children[1]);
  assert.notEqual(next.children[3], first.children[3]);
  assert.equal(next.children[3].$.x, 700, 'задетый — разложен заново');
  assert.equal(next.stats.nodes, first.stats.nodes, 'узлы посчитаны и во взятых фреймах');
  // Новый фрейм (вставка на верхний уровень) собирается, хотя его нет в dirty: в прошлом документе его нет.
  raw.children!.push({ id: 'new', type: 'frame', width: 5, height: 5 } as never);
  const third = prepareDocument(raw, { prev: next, dirty: new Set() });
  layoutDocument(third, { measurer });
  assert.equal(third.children.length, 5);
  assert.equal(third.children[4].$.w, 5);
  // 'all' — всё заново.
  const all = prepareDocument(raw, { prev: third, dirty: 'all' });
  assert.notEqual(all.children[0], third.children[0]);
});
