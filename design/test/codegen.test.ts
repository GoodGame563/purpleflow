import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNode, nodeToCode, tokenSet, tokensCss, tokensJson, tokensTailwind } from '../src/codegen';
import { prepareDocument } from '../src/document';
import { layoutDocument } from '../src/layout';
import type { PenFile } from '../src/types';

const measurer = { width: (_f: string, _ls: number, s: string) => s.length * 8, metrics: () => ({ asc: 12, desc: 4 }) };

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
    'space-m': { type: 'number', value: 16 },
    'radius-md': { type: 'number', value: 12 },
  },
  children: [],
} as unknown as PenFile;

const file = {
  imports: { ds: 'design-system.lib.pen' },
  children: [
    {
      id: 'card',
      type: 'frame',
      name: 'Card',
      width: 320,
      height: 'fit_content',
      layout: 'vertical',
      gap: '$ds:space-m',
      padding: [16, 24],
      fill: '$ds:primary',
      cornerRadius: '$ds:radius-md',
      effect: { type: 'shadow', color: '#00000040', offset: { x: 0, y: 4 }, blur: 12 },
      children: [
        { id: 'title', type: 'text', name: 'Title', content: 'Привет <мир>', fontSize: 24, fontWeight: '700', fill: '#FFFFFF' },
        { id: 'btn', type: 'rectangle', name: 'Button', width: 'fill_container', height: 40, cornerRadius: 8, fill: '#FFFFFF' },
      ],
    },
  ],
} as unknown as PenFile;

test('nodeToCode: flex-раскладка, точные значения, токены — CSS-переменными, текст экранирован', () => {
  const doc = prepareDocument(file, undefined, { ds: lib });
  layoutDocument(doc, { measurer });
  const r = nodeToCode(findNode(doc, 'card')!, 'html');
  assert.match(r.code, /^<div style="[^"]*display: flex; flex-direction: column; gap: var\(--space-m\)/);
  assert.match(r.code, /padding: 16px 24px/);
  assert.match(r.code, /background: var\(--primary\)/);
  assert.match(r.code, /border-radius: var\(--radius-md\)/);
  assert.match(r.code, /box-shadow: 0px 4px 12px 0px #00000040/);
  assert.match(r.code, /<p style="[^"]*font-size: 24px; font-weight: 700[^"]*" data-name="Title">Привет &lt;мир&gt;<\/p>/);
  assert.match(r.code, /data-name="Button"/);
  assert.match(r.code, /flex: 1 1 0|align-self: stretch/, 'растянуть — в раскладке родителя');
  assert.doesNotMatch(r.code, /height: [\d.]+px[^"]*" data-name="Card"/, 'по содержимому — без высоты');
  assert.deepEqual(r.tokens, ['ds:primary', 'ds:radius-md', 'ds:space-m']);

  const j = nodeToCode(findNode(doc, 'card')!, 'jsx');
  assert.match(j.code, /style=\{\{ [^}]*display: "flex", flexDirection: "column"/);
  const c = nodeToCode(findNode(doc, 'card')!, 'css');
  assert.match(c.code, /<div class="card" data-name="Card">/);
  assert.match(c.css!, /\.card \{\n {2}width: 320px;/);
});

test('tokens: CSS-переменные и тёмная тема, тема Tailwind, JSON', () => {
  const t = tokenSet(file, { ds: lib });
  const css = tokensCss(t);
  assert.match(css, /--primary: #8A74EE;/);
  assert.match(css, /--space-m: 16px;/);
  assert.match(css, /\[data-mode="dark"\] \{\n {2}--primary: #3A2A9E;/);
  const tw = tokensTailwind(t);
  assert.match(tw, /"primary": "var\(--primary\)"/);
  assert.match(tw, /borderRadius: \{\s*"md": "var\(--radius-md\)"/);
  assert.match(tw, /spacing: \{\s*"m": "var\(--space-m\)"/);
  const json = JSON.parse(tokensJson(t));
  assert.deepEqual(json['space-m'], { $type: 'dimension', $value: 16 });
});
