import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareDocument } from '../src/document';
import type { PenFile } from '../src/types';

// Библиотека как у Pen: свои переменные, тема и компонент, который сам ссылается на её переменную.
const lib = {
  themes: { mode: ['light', 'dark'] },
  variables: {
    primary: {
      type: 'color',
      value: [
        { value: '#8A74EE', theme: { mode: 'light' } },
        { value: '#3A2A9E', theme: { mode: 'dark' } },
      ],
    },
    radius: { type: 'number', value: 12 },
  },
  children: [
    {
      id: 'kit',
      type: 'frame',
      children: [
        { id: 'btn', type: 'frame', reusable: true, fill: '$primary', cornerRadius: '$radius', children: [{ id: 'lbl', type: 'text' }] },
      ],
    },
  ],
} as unknown as PenFile;

test('imports: «$ds:имя», ref «ds:id» и тема «ds:mode» — из библиотеки; фреймы библиотеки в макете не рисуются', () => {
  const doc = prepareDocument(
    {
      imports: { ds: 'design-system.lib.pen' },
      variables: { primary: { type: 'color', value: '#FF0000' } },
      children: [
        { id: 'page', type: 'frame', fill: '$ds:primary', children: [{ id: 'b1', type: 'ref', ref: 'ds:btn' }] },
        { id: 'night', type: 'frame', theme: { 'ds:mode': 'dark' }, fill: '$ds:primary' },
        { id: 'local', type: 'frame', fill: '$primary' },
      ],
    } as unknown as PenFile,
    undefined,
    { ds: lib },
  );
  assert.equal(doc.children.length, 3, 'фрейм «kit» библиотеки — не в макете');
  const [page, night, local] = doc.children;
  assert.equal(page.fill, '#8A74EE');
  assert.deepEqual(page.$.vars, { fill: 'ds:primary' });
  const btn = page.children![0];
  assert.equal(btn.fill, '#8A74EE', 'компонент библиотеки берёт её переменную');
  assert.equal(btn.cornerRadius, 12);
  assert.equal(btn.$.component, 'ds:btn');
  assert.equal(night.fill, '#3A2A9E', 'тема библиотеки — по оси «ds:mode»');
  assert.equal(local.fill, '#FF0000', 'одноимённая переменная макета — своя');
  assert.deepEqual(doc.themes['ds:mode'], ['light', 'dark']);
  assert.equal(doc.stats.missingRefs, 0);
});
