import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyOps, type RawPen } from '@purpleflow/design';
import {
  extractToLibrary,
  styleOfVars,
  deleteToken,
  freeName,
  renameToken,
  styleFromText,
  textStyles,
  tokensOf,
  usages,
  valueForTheme,
  withThemeValue,
} from './designTokens';

const raw = (): RawPen => ({
  variables: { brand: { type: 'color', value: '#8A74EE' }, gap: { type: 'number', value: 16 } },
  children: [
    {
      id: 'page',
      type: 'frame',
      gap: '$gap',
      fill: '$brand',
      children: [
        { id: 'btn', type: 'frame', reusable: true, fill: { type: 'color', color: '$brand' }, children: [{ id: 'lbl', type: 'text' }] },
        { id: 'inst', type: 'ref', ref: 'btn', descendants: { lbl: { fill: '$brand' } } },
      ],
    },
  ],
});

test('tokensOf и usages: токены по типам, сколько раз используются (и во вложенных значениях, и в переопределениях)', () => {
  const r = raw();
  assert.deepEqual(
    tokensOf(r).map((t) => [t.name, t.type]),
    [
      ['brand', 'color'],
      ['gap', 'number'],
    ],
  );
  assert.equal(usages(r).get('brand'), 3);
  assert.equal(usages(r).get('gap'), 1);
});

test('renameToken: новая переменная, все ссылки на неё, старой нет', () => {
  const r = raw();
  applyOps(r, renameToken(r, tokensOf(r)[0], 'primary'));
  assert.ok(!('brand' in r.variables!));
  assert.deepEqual(r.variables!.primary, { type: 'color', value: '#8A74EE' });
  const page = r.children[0];
  assert.equal(page.fill, '$primary');
  assert.deepEqual(page.children![0].fill, { type: 'color', color: '$primary' });
  assert.deepEqual(page.children![1].descendants, { lbl: { fill: '$primary' } });
});

test('deleteToken: на месте ссылок — значение, макет выглядит так же', () => {
  const r = raw();
  applyOps(r, deleteToken(r, tokensOf(r)[1]));
  assert.equal(r.children[0].gap, 16);
  assert.ok(!('gap' in r.variables!));
});

test('темы: значение для каждой темы; разошлись — варианты, сошлись — снова одно значение', () => {
  const t = { name: 'bg', type: 'color' as const, value: '#FFFFFF' };
  const dark = withThemeValue(t, 'mode', ['light', 'dark'], 'dark', '#000000');
  assert.deepEqual(dark, [
    { value: '#FFFFFF', theme: { mode: 'light' } },
    { value: '#000000', theme: { mode: 'dark' } },
  ]);
  const t2 = { ...t, value: dark };
  assert.equal(valueForTheme(t2, 'mode', 'dark'), '#000000');
  assert.equal(valueForTheme(t2, 'mode', 'light'), '#FFFFFF');
  assert.equal(withThemeValue(t2, 'mode', ['light', 'dark'], 'dark', '#FFFFFF'), '#FFFFFF');
});

test('стили текста: из значений текста — токены «text-<имя>-…» и привязка; распознаются по кеглю', () => {
  const r: RawPen = { children: [{ id: 't1', type: 'text', fontSize: 32, fontWeight: '700', lineHeight: 1.2 }] };
  const s = styleFromText('t1', 'h1', r.children[0]);
  applyOps(r, [...s.vars, ...s.bind]);
  assert.equal(r.children[0].fontSize, '$text-h1-size');
  assert.equal(r.children[0].fontWeight, '$text-h1-weight');
  const styles = textStyles(tokensOf(r));
  assert.deepEqual(styles, [{ name: 'h1', props: { fontSize: 'text-h1-size', fontWeight: 'text-h1-weight', lineHeight: 'text-h1-line' } }]);
  assert.equal(freeName(r, 'text-h1-size'), 'text-h1-size-2');
});

test('extractToLibrary: токены и темы макета — в общую систему, ссылки — на «$ds:…», расходящиеся — остаются', () => {
  const mock: RawPen = {
    themes: { mode: ['light', 'dark'] },
    variables: {
      brand: { type: 'color', value: '#8A74EE' },
      gap: { type: 'number', value: 16 },
      bg: { type: 'color', value: '#111111' },
    },
    children: [{ id: 'page', type: 'frame', theme: { mode: 'dark' }, fill: '$brand', gap: '$gap', stroke: '$bg' }],
  };
  const lib: RawPen = { variables: { gap: { type: 'number', value: 16 }, bg: { type: 'color', value: '#222222' } }, children: [] };
  const r = extractToLibrary(mock, lib, 'ds');
  assert.deepEqual(r.kept, ['bg'], 'одноимённый с другим значением — остаётся в макете');
  applyOps(lib, r.libOps);
  applyOps(mock, r.mockOps);
  assert.deepEqual(lib.variables!.brand, { type: 'color', value: '#8A74EE' });
  assert.deepEqual(lib.themes, { mode: ['light', 'dark'] });
  const page = mock.children[0];
  assert.equal(page.fill, '$ds:brand');
  assert.equal(page.gap, '$ds:gap', 'совпавший по значению — просто ссылка на системный');
  assert.equal(page.stroke, '$bg');
  assert.deepEqual(page.theme, { 'ds:mode': 'dark' });
  assert.deepEqual(Object.keys(mock.variables!), ['bg']);
  assert.equal(mock.themes, undefined);
});

test('стили текста библиотеки: имя «ds:h1», токены с псевдонимом; привязка текста — «$ds:text-…»', () => {
  const lib: RawPen = {
    variables: { 'text-h1-size': { type: 'number', value: 32 }, 'text-h1-weight': { type: 'string', value: '700' } },
    children: [],
  };
  const styles = textStyles(tokensOf(lib, 'ds'));
  assert.deepEqual(styles, [{ name: 'ds:h1', props: { fontSize: 'ds:text-h1-size', fontWeight: 'ds:text-h1-weight' } }]);
  assert.equal(styleOfVars({ fontSize: 'ds:text-h1-size' }), 'ds:h1');
  const s = styleFromText('t1', 'body', { fontSize: 16 }, 'ds');
  assert.deepEqual(s.bind, [{ op: 'set', path: 't1', props: { fontSize: '$ds:text-body-size' } }]);
  assert.deepEqual(s.vars, [{ op: 'var', name: 'text-body-size', value: { type: 'number', value: 16 } }]);
});
