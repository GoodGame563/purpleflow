import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importDocument, latest } from './draft';

test('import keeps text and section boundaries but never confirms claims or infers facts', () => {
  const draft = importDocument('# Мой опыт\r\nРазработал сервис\r\n## Навыки\r\nTypeScript', 'Резюме');
  assert.equal(draft.source, 'import');
  assert.deepEqual(
    draft.sections.map((s) => [s.heading, s.text]),
    [
      ['Мой опыт', 'Разработал сервис'],
      ['Навыки', 'TypeScript'],
    ],
  );
  assert.ok(draft.sections.every((s) => !s.confirmedByOwner && s.facts.length === 0));
  assert.throws(() => importDocument('# Только заголовок', 'Без текста'));
});
test('latest selector retains each identity and ignores out of order historical revisions', () => {
  assert.deepEqual(
    latest([
      { id: 'a', version: 3 },
      { id: 'b', version: 1 },
      { id: 'a', version: 2 },
    ]),
    [
      { id: 'a', version: 3 },
      { id: 'b', version: 1 },
    ],
  );
});
