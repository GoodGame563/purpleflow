import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSchema, encodeBinarySchema, parseSchema } from 'kiwi-schema';
import { deflateSync } from 'fflate';
import { nodesFromClipboard } from '../src/clipboard';

// Схема — часть настоящей схемы Figma: те же имена полей, остальное ей не нужно.
const SCHEMA = `
enum NodeType { NONE = 0; DOCUMENT = 1; CANVAS = 2; FRAME = 3; TEXT = 4; RECTANGLE = 5; VECTOR = 6; INSTANCE = 7; SYMBOL = 8; ELLIPSE = 9; }
struct GUID { uint sessionID; uint localID; }
struct Color { float r; float g; float b; float a; }
struct Vector { float x; float y; }
struct Matrix { float m00; float m01; float m02; float m10; float m11; float m12; }
message ParentIndex { GUID guid = 1; string position = 2; }
message ColorStop { Color color = 1; float position = 2; }
message Paint { string type = 1; Color color = 2; float opacity = 3; bool visible = 4; ColorStop[] stops = 5; Matrix transform = 6; }
message FontName { string family = 1; string style = 2; }
message TextData { string characters = 1; }
message Number { float value = 1; string units = 2; }
message GUIDPath { GUID[] guids = 1; }
message SymbolOverride { GUIDPath guidPath = 1; TextData textData = 2; }
message SymbolData { GUID symbolID = 1; SymbolOverride[] symbolOverrides = 2; }
message VectorData { uint vectorNetworkBlob = 1; }
message NodeChange {
  GUID guid = 1; ParentIndex parentIndex = 2; NodeType type = 3; string name = 4; bool visible = 5; float opacity = 6;
  Vector size = 7; Matrix transform = 8; Paint[] fillPaints = 9; Paint[] strokePaints = 10; float strokeWeight = 11;
  float cornerRadius = 12; string stackMode = 13; float stackSpacing = 14; float stackVerticalPadding = 15;
  float stackHorizontalPadding = 16; float stackPaddingRight = 17; float stackPaddingBottom = 18;
  string stackPrimaryAlignItems = 19; string stackCounterAlignItems = 20; TextData textData = 21; FontName fontName = 22;
  float fontSize = 23; Number lineHeight = 24; string textAutoResize = 25; SymbolData symbolData = 26;
  VectorData vectorData = 27; GUID overrideKey = 28; string stackPrimarySizing = 29;
}
message Blob { byte[] bytes = 1; }
message Message { NodeChange[] nodeChanges = 1; Blob[] blobs = 2; }
`;

const g = (localID: number) => ({ sessionID: 1, localID });
const at = (id: number, position: string) => ({ guid: g(id), position });
const move = (x: number, y: number) => ({ m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y });
const white = { r: 1, g: 1, b: 1, a: 1 };

function clipboardHtml(message: unknown): string {
  const schema = parseSchema(SCHEMA);
  const compiled = compileSchema(schema) as { encodeMessage(m: unknown): Uint8Array };
  const chunks = [deflateSync(encodeBinarySchema(schema)), deflateSync(compiled.encodeMessage(message))];
  const size = 12 + chunks.reduce((s, c) => s + 4 + c.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode('fig-kiwi'), 0);
  view.setUint32(8, 15, true);
  let p = 12;
  for (const c of chunks) {
    view.setUint32(p, c.length, true);
    out.set(c, p + 4);
    p += 4 + c.length;
  }
  const b64 = Buffer.from(out).toString('base64');
  return `<meta charset="utf-8"><span data-metadata="<!--(figmeta)e30=(/figmeta)-->"></span><span data-buffer="<!--(figma)${b64}(/figma)-->"></span>`;
}

/** Сеть вершин: треугольник из трёх прямых отрезков, одна область. */
function triangle(): Uint8Array {
  const b = new ArrayBuffer(12 + 3 * 12 + 3 * 28 + 8 + 4 + 12);
  const v = new DataView(b);
  v.setUint32(0, 3, true);
  v.setUint32(4, 3, true);
  v.setUint32(8, 1, true);
  let o = 12;
  for (const [x, y] of [
    [0, 10],
    [5, 0],
    [10, 10],
  ]) {
    v.setFloat32(o + 4, x, true);
    v.setFloat32(o + 8, y, true);
    o += 12;
  }
  for (const [a, z] of [
    [0, 1],
    [1, 2],
    [2, 0],
  ]) {
    v.setUint32(o + 4, a, true);
    v.setUint32(o + 16, z, true);
    o += 28;
  }
  v.setUint32(o, 1, true);
  v.setUint32(o + 4, 1, true);
  v.setUint32(o + 8, 3, true);
  v.setUint32(o + 12, 0, true);
  v.setUint32(o + 16, 1, true);
  v.setUint32(o + 20, 2, true);
  return new Uint8Array(b);
}

test('Figma: фрейм с автораскладкой, текст, вектор и инстанс компонента — в узлы .pen', () => {
  const html = clipboardHtml({
    nodeChanges: [
      { guid: { sessionID: 0, localID: 0 }, type: 'DOCUMENT', name: 'Document' },
      { guid: g(1), parentIndex: { guid: { sessionID: 0, localID: 0 }, position: '!' }, type: 'CANVAS', name: 'Page', visible: true },
      { guid: g(9), parentIndex: { guid: { sessionID: 0, localID: 0 }, position: '"' }, type: 'CANVAS', name: 'Internal', visible: false },
      // Компонент «Кнопка» на служебной странице.
      {
        guid: g(20),
        parentIndex: at(9, '!'),
        type: 'SYMBOL',
        name: 'Кнопка',
        size: { x: 120, y: 40 },
        transform: move(0, 0),
        cornerRadius: 8,
      },
      {
        guid: g(21),
        parentIndex: at(20, '!'),
        type: 'TEXT',
        name: 'Подпись',
        textData: { characters: 'Купить' },
        size: { x: 50, y: 20 },
        transform: move(10, 10),
      },
      // Скопированный фрейм.
      {
        guid: g(2),
        parentIndex: at(1, '!'),
        type: 'FRAME',
        name: 'Карточка',
        size: { x: 300, y: 200 },
        transform: move(100, 50),
        fillPaints: [{ type: 'SOLID', color: { r: 0x8a / 255, g: 0x74 / 255, b: 0xee / 255, a: 1 }, opacity: 1, visible: true }],
        cornerRadius: 12,
        stackMode: 'VERTICAL',
        stackSpacing: 16,
        stackVerticalPadding: 20,
        stackHorizontalPadding: 20,
        stackPaddingRight: 20,
        stackPaddingBottom: 20,
        stackCounterAlignItems: 'CENTER',
        stackPrimarySizing: 'FIXED',
      },
      {
        guid: g(3),
        parentIndex: at(2, '!'),
        type: 'TEXT',
        name: 'Заголовок',
        textData: { characters: 'Привет' },
        fontName: { family: 'Inter', style: 'Semi Bold' },
        fontSize: 24,
        lineHeight: { value: 32, units: 'PIXELS' },
        textAutoResize: 'WIDTH_AND_HEIGHT',
        size: { x: 80, y: 32 },
        transform: move(20, 20),
        fillPaints: [{ type: 'SOLID', color: white, opacity: 1, visible: true }],
      },
      {
        guid: g(4),
        parentIndex: at(2, '"'),
        type: 'VECTOR',
        name: 'Стрелка',
        size: { x: 10, y: 10 },
        transform: move(0, 0),
        vectorData: { vectorNetworkBlob: 0 },
      },
      {
        guid: g(5),
        parentIndex: at(2, '#'),
        type: 'INSTANCE',
        name: 'Кнопка',
        size: { x: 120, y: 40 },
        transform: move(0, 100),
        symbolData: { symbolID: g(20), symbolOverrides: [{ guidPath: { guids: [g(21)] }, textData: { characters: 'В корзину' } }] },
      },
      // Скрытая заливка не переносится.
      {
        guid: g(6),
        parentIndex: at(2, '$'),
        type: 'RECTANGLE',
        name: 'Фон',
        size: { x: 10, y: 10 },
        transform: move(0, 0),
        fillPaints: [
          { type: 'SOLID', color: white, opacity: 0.5, visible: true },
          { type: 'IMAGE', visible: true },
        ],
      },
    ],
    blobs: [{ bytes: triangle() }],
  });
  const r = nodesFromClipboard(html);
  assert.ok(r);
  assert.equal(r.source, 'figma');
  assert.equal(r.nodes.length, 1, 'со служебной страницы компонент сам не вставляется');
  const card = r.nodes[0];
  assert.equal(card.type, 'frame');
  assert.equal(card.name, 'Карточка');
  assert.deepEqual([card.x, card.y, card.width, card.height], [100, 50, 300, 200]);
  assert.equal(card.fill, '#8A74EE');
  assert.equal(card.cornerRadius, 12);
  assert.equal(card.layout, 'vertical');
  assert.equal(card.gap, 16);
  assert.equal(card.padding, 20);
  assert.equal(card.alignItems, 'center');
  assert.equal(card.clip, true);
  const [title, arrow, button, bg] = card.children!;
  assert.equal(title.type, 'text');
  assert.equal(title.content, 'Привет');
  assert.equal(title.fontWeight, '600');
  assert.equal(title.lineHeight, 1.333);
  assert.equal(title.textGrowth, 'auto');
  assert.equal(title.width, undefined, 'размер по тексту — без чисел');
  assert.equal(arrow.type, 'path');
  assert.equal(arrow.geometry, 'M0 10 L5 0 L10 10 L0 10 Z');
  assert.deepEqual(arrow.viewBox, [0, 0, 10, 10]);
  assert.equal(button.type, 'frame', 'инстанс — копией компонента');
  assert.equal(button.cornerRadius, 8);
  assert.equal(button.y, 100);
  assert.equal(button.children![0].content, 'В корзину', 'переопределение текста');
  assert.equal(bg.fill, '#FFFFFF80');
  assert.ok(r.skipped.some((s) => s.startsWith('картинки')));
});

test('Pen: узлы и переменные из data-pen-node-clipboard', () => {
  const data = {
    source: 'x',
    remoteData: {
      nodes: [{ id: 'a1', type: 'rectangle', width: 10, height: 10, fill: '$brand' }],
      variables: { brand: { type: 'color', value: '#8A74EE' } },
    },
  };
  const b64 = Buffer.from(JSON.stringify(data)).toString('base64');
  const r = nodesFromClipboard(`<meta charset="utf-8"><span data-pen-node-clipboard="${b64}">Node ID: a1</span>`);
  assert.ok(r);
  assert.equal(r.source, 'pen');
  assert.equal(r.nodes[0].type, 'rectangle');
  assert.deepEqual(r.variables, { brand: { type: 'color', value: '#8A74EE' } });
});

test('Чужой HTML — не наш', () => {
  assert.equal(nodesFromClipboard('<b>привет</b>'), null);
  assert.equal(nodesFromClipboard(''), null);
});
