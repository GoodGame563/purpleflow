import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixOps, lintDesign, rawValues, tokensForLint } from '../src/lint';
import { applyOps, type RawPen } from '../src/ops';
import type { PenFile } from '../src/types';

const lib = {
  variables: { primary: { type: 'color', value: '#8A74EE' }, 'radius-m': { type: 'number', value: 12 } },
  children: [],
} as unknown as PenFile;

const mock = (): RawPen => ({
  imports: { ds: 'design-system.lib.pen' },
  variables: { 'space-m': { type: 'number', value: 16 } },
  children: [
    {
      id: 'page',
      type: 'frame',
      name: 'Страница',
      gap: 16,
      padding: [16, 24],
      fill: [{ type: 'color', color: '#8A75EE' }, '#123456'],
      children: [
        { id: 'btn', type: 'rectangle', name: 'Кнопка', fill: '#8A74EE', cornerRadius: 11, stroke: '$ds:primary' },
        { id: 'txt', type: 'text', name: 'Текст', fill: '#123456', fontSize: 15 },
      ],
    },
    {
      id: 'cover',
      type: 'frame',
      name: 'Обложка',
      metadata: { type: 'purpleflow', lint: 'free' },
      fill: '#FF00FF',
      children: [{ id: 'x', type: 'rectangle', fill: '#8A74EE' }],
    },
  ],
});

test('lintDesign: точные и почти-совпадения с токенами (и из общей системы), без токена; свободный фрейм пропускается', () => {
  const raw = mock();
  const tokens = tokensForLint(raw as unknown as PenFile, { ds: lib });
  const issues = lintDesign(raw, tokens);
  const by = (path: string, prop: string) =>
    issues.filter((i) => i.path === path && i.prop === prop).map((i) => [i.kind, i.token ?? null, i.value]);
  assert.deepEqual(by('btn', 'fill'), [['exact', 'ds:primary', '#8A74EE']]);
  assert.deepEqual(by('btn', 'cornerRadius'), [['near', 'ds:radius-m', 11]]);
  assert.deepEqual(by('btn', 'stroke'), [], 'уже привязанное — не проверяется');
  assert.deepEqual(by('page', 'gap'), [['exact', 'space-m', 16]]);
  assert.deepEqual(by('page', 'padding'), [
    ['exact', 'space-m', 16],
    ['raw', null, 24],
  ]);
  assert.deepEqual(by('page', 'fill'), [
    ['near', 'ds:primary', '#8A75EE'],
    ['raw', null, '#123456'],
  ]);
  assert.deepEqual(by('txt', 'fontSize'), [], 'кегль не привязывается к токену отступа, а токенов кегля в системе нет — не в счёт');
  assert.ok(!issues.some((i) => i.path === 'cover' || i.path === 'x'), 'фрейм «свободно» и всё внутри — без проверки');
  const top = rawValues(issues)[0];
  assert.deepEqual([top.value, top.count], ['#123456', 2]);
});

test('fixOps: привязать найденное — по узлу одна правка, места внутри значения сохраняются', () => {
  const raw = mock();
  const issues = lintDesign(raw, tokensForLint(raw as unknown as PenFile, { ds: lib })).filter((i) => i.kind !== 'raw');
  applyOps(raw, fixOps(raw, issues));
  const page = raw.children[0];
  assert.equal(page.gap, '$space-m');
  assert.deepEqual(page.padding, ['$space-m', 24]);
  assert.deepEqual(page.fill, [{ type: 'color', color: '$ds:primary' }, '#123456']);
  assert.equal(page.children![0].fill, '$ds:primary');
  assert.equal(page.children![0].cornerRadius, '$ds:radius-m');
});
