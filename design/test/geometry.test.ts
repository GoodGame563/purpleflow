import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathBounds, svgIconToPaths } from '../src/geometry';

const near = (a: number, b: number, eps = 0.05) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('ломаная: абсолютные и относительные команды', () => {
  assert.deepEqual(pathBounds('M0 0L10 20'), { x: 0, y: 0, w: 10, h: 20 });
  assert.deepEqual(pathBounds('m5 5 l10 0 v-8 h-20z'), { x: -5, y: -3, w: 20, h: 8 });
});

test('кубическая кривая: экстремум между контрольными точками', () => {
  const b = pathBounds('M0 0C0 10 10 10 10 0');
  near(b.h, 7.5);
  near(b.w, 10);
});

test('дуги и слитные флаги', () => {
  const circle = pathBounds('M0 10a10 10 0 1 0 20 0a10 10 0 1 0 -20 0');
  near(circle.x, 0, 0.2);
  near(circle.y, 0, 0.2);
  near(circle.w, 20, 0.2);
  near(circle.h, 20, 0.2);
  // «0 011 10 0» = rot 0, large 0, sweep 1, x 10, y 0
  const half = pathBounds('M0 0a5 5 0 0110 0');
  near(half.w, 10, 0.1);
  near(half.h, 5, 0.1);
});

test('пустая и битая геометрия', () => {
  assert.deepEqual(pathBounds(''), { x: 0, y: 0, w: 0, h: 0 });
  assert.equal(pathBounds('M0 0L10 10 L oops').w, 10);
});

test('svg lucide → path d', () => {
  const svg = `<svg viewBox="0 0 24 24"><path d="m21 21-4.34-4.34" /><circle cx="11" cy="11" r="8" /><rect width="18" height="18" x="3" y="3" rx="2" /><line x1="22" x2="2" y1="6" y2="6" /><polyline points="1 2 3 4 5 6" /></svg>`;
  const ds = svgIconToPaths(svg);
  assert.equal(ds.length, 5);
  const c = pathBounds(ds[1]);
  near(c.x, 3, 0.2);
  near(c.w, 16, 0.2);
  assert.deepEqual(pathBounds(ds[2]), { x: 3, y: 3, w: 18, h: 18 });
});
