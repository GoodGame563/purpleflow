import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareDocument, themedValue } from '../src/document';
import type { PenFile } from '../src/types';

test('темы: значение переменной — по теме узла (своей или предка), по умолчанию — первое значение оси', () => {
  const doc = prepareDocument({
    themes: { mode: ['light', 'dark'] },
    variables: {
      bg: {
        type: 'color',
        value: [
          { value: '#FFFFFF', theme: { mode: 'light' } },
          { value: '#000000', theme: { mode: 'dark' } },
        ],
      },
      size: { type: 'number', value: 16 },
    },
    children: [
      { id: 'a', type: 'frame', fill: '$bg' },
      {
        id: 'b',
        type: 'frame',
        theme: { mode: 'dark' },
        fill: '$bg',
        children: [{ id: 'c', type: 'rectangle', fill: '$bg', width: '$size' }],
      },
    ],
  } as unknown as PenFile);
  const [a, b] = doc.children;
  assert.equal(a.fill, '#FFFFFF');
  assert.equal(b.fill, '#000000');
  assert.equal(b.children![0].fill, '#000000', 'тема наследуется');
  assert.equal(b.children![0].width, 16);
  assert.deepEqual(b.children![0].$.vars, { fill: 'bg', width: 'size' }, 'привязки к переменным видны после подстановки');
  assert.deepEqual(doc.themes, { mode: ['light', 'dark'] });
  assert.equal(doc.vars.bg, '#FFFFFF');
});

test('themedValue: самый точный подходящий вариант; без подходящего — первый', () => {
  const list = [{ value: 1 }, { value: 2, theme: { mode: 'dark' } }, { value: 3, theme: { mode: 'dark', device: 'phone' } }];
  assert.equal(themedValue(list, { mode: 'dark', device: 'phone' }), 3);
  assert.equal(themedValue(list, { mode: 'dark', device: 'desktop' }), 2);
  assert.equal(themedValue(list, { mode: 'light' }), 1);
  assert.equal(themedValue([{ value: 9, theme: { mode: 'x' } }], {}), 9);
});
