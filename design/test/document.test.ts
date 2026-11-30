import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareDocument, collectRequirements } from '../src/document';
import type { PenFile } from '../src/types';

const file: PenFile = {
  variables: { accent: { type: 'color', value: '#6c38cc' }, gap: { type: 'number', value: 12 } },
  children: [
    {
      type: 'frame',
      id: 'btn',
      name: 'Button',
      reusable: true,
      gap: '$gap',
      fill: '$accent',
      children: [
        { type: 'text', id: 'label', content: 'OK', fontFamily: 'Fira Sans', fontWeight: '600' },
        { type: 'icon', id: 'ic', icon: 'plus' },
      ],
    },
    {
      type: 'frame',
      id: 'screen',
      children: [
        {
          type: 'ref',
          id: 'b1',
          ref: 'btn',
          x: 10,
          descendants: { label: { content: 'Отправить' }, ic: { type: 'text', id: 'repl', content: '→' } },
        },
        { type: 'ref', id: 'missing', ref: 'nope' },
      ],
    },
  ] as never,
};

test('ref раскрывается в копию компонента с оверрайдами', () => {
  const doc = prepareDocument(structuredClone(file));
  const inst = doc.children[1].children![0];
  assert.equal(inst.type, 'frame');
  assert.equal(inst.id, 'b1');
  assert.equal(inst.x, 10);
  assert.equal(inst.reusable, undefined);
  assert.equal(inst.$.component, 'btn');
  assert.equal(inst.children![0].content, 'Отправить');
  // узел с type в оверрайде заменяется целиком
  assert.equal(inst.children![1].type, 'text');
  assert.equal(inst.children![1].content, '→');
  // мастер не изменился
  assert.equal(doc.children[0].children![0].content, 'OK');
});

test('переменные подставляются, в том числе в инстансах', () => {
  const doc = prepareDocument(structuredClone(file));
  assert.equal(doc.children[0].fill, '#6c38cc');
  assert.equal(doc.children[1].children![0].gap, 12);
});

test('битая ссылка не роняет документ', () => {
  const doc = prepareDocument(structuredClone(file));
  assert.equal(doc.stats.missingRefs, 1);
  assert.equal(doc.children[1].children![1].type, 'frame');
});

test('родители и требования к ресурсам', () => {
  const doc = prepareDocument(structuredClone(file));
  const label = doc.children[1].children![0].children![0];
  assert.equal(label.$.parent?.id, 'b1');
  const req = collectRequirements(doc);
  assert.deepEqual(req.icons, ['plus']);
  assert.ok(req.fonts.some((f) => f.family === 'Fira Sans' && f.weight === 600));
});
