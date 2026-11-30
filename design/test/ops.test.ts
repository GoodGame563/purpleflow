import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOps, OpError, penFormat, stringifyPen, type RawPen } from '../src/ops';

const doc = (): RawPen => ({
  version: '2.25',
  variables: { brand: { type: 'color', value: '#8A74EE' } },
  children: [
    { id: 'btn', type: 'frame', name: 'Кнопка', reusable: true, children: [{ id: 'lbl', type: 'text', content: 'Купить' }] },
    {
      id: 'page',
      type: 'frame',
      name: 'Страница',
      width: 800,
      children: [
        { id: 'ttl', type: 'text', content: 'Привет', fill: '$brand' },
        { id: 'inst', type: 'ref', ref: 'btn', x: 10 },
      ],
    },
  ],
});
const undo = (raw: RawPen, inverse: ReturnType<typeof applyOps>['inverse']) => applyOps(raw, inverse);

test('set: свойства узла, null удаляет; отмена возвращает как было', () => {
  const raw = doc();
  const before = structuredClone(raw);
  const { inverse } = applyOps(raw, [{ op: 'set', path: 'ttl', props: { content: 'Здравствуйте', fill: null, fontSize: 32 } }]);
  const ttl = raw.children[1].children![0];
  assert.equal(ttl.content, 'Здравствуйте');
  assert.equal('fill' in ttl, false);
  assert.equal(ttl.fontSize, 32);
  undo(raw, inverse);
  assert.deepEqual(raw, before);
});

test('set внутри экземпляра — в descendants, компонент не меняется; отмена убирает пустое переопределение', () => {
  const raw = doc();
  const before = structuredClone(raw);
  const { inverse } = applyOps(raw, [{ op: 'set', path: 'inst/lbl', props: { content: 'Заказать' } }]);
  assert.deepEqual(raw.children[1].children![1].descendants, { lbl: { content: 'Заказать' } });
  assert.equal(raw.children[0].children![0].content, 'Купить');
  undo(raw, inverse);
  assert.deepEqual(raw, before);
  assert.throws(() => applyOps(raw, [{ op: 'set', path: 'inst/nope', props: { x: 1 } }]), OpError);
  assert.throws(() => applyOps(raw, [{ op: 'set', path: 'ttl/x', props: { x: 1 } }]), /не экземпляр/);
});

test('insert с новыми id, remove и move; пачка целиком или никак', () => {
  const raw = doc();
  const before = structuredClone(raw);
  const { applied, inverse } = applyOps(raw, [
    { op: 'insert', parent: 'page', index: 1, node: { type: 'rectangle', width: 10, children: [{ type: 'text' }] } },
    { op: 'move', path: 'ttl', parent: null, index: 0 },
    { op: 'remove', path: 'inst' },
  ]);
  const ins = applied[0];
  assert.ok(ins.op === 'insert' && ins.node.id && ins.node.children![0].id, 'id новых узлов — в применённой операции');
  assert.equal(raw.children[0].id, 'ttl');
  assert.deepEqual(
    raw.children[2].children!.map((c) => c.type),
    ['rectangle'],
  );
  undo(raw, inverse);
  assert.deepEqual(raw, before);
  // Вторая операция с ошибкой — первая откатывается.
  assert.throws(() =>
    applyOps(raw, [
      { op: 'set', path: 'ttl', props: { content: 'x' } },
      { op: 'remove', path: 'нет' },
    ]),
  );
  assert.deepEqual(raw, before);
  assert.throws(() => applyOps(raw, [{ op: 'insert', parent: null, node: { id: 'ttl', type: 'text' } }]), /занят/);
  assert.throws(() => applyOps(raw, [{ op: 'move', path: 'page', parent: 'ttl' }]), /самого себя/);
  assert.throws(() => applyOps(raw, [{ op: 'set', path: 'ttl', props: { id: 'x' } }]), /так не меняется/);
});

test('переменные и формат файла: без правок — байт в байт', () => {
  const raw = doc();
  const { inverse } = applyOps(raw, [
    { op: 'var', name: 'brand', value: { type: 'color', value: '#000' } },
    { op: 'var', name: 'gap', value: { type: 'number', value: 8 } },
  ]);
  assert.deepEqual(raw.variables!.gap, { type: 'number', value: 8 });
  undo(raw, inverse);
  assert.deepEqual(raw.variables, doc().variables);
  const text = JSON.stringify(doc(), null, 2);
  assert.equal(stringifyPen(JSON.parse(text), penFormat(text)), text);
  const tabbed = JSON.stringify(doc(), null, '\t') + '\n';
  assert.equal(stringifyPen(JSON.parse(tabbed), penFormat(tabbed)), tabbed);
});
