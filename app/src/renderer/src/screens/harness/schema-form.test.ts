import assert from 'node:assert/strict';
import test from 'node:test';
import { newSchemaValue, schemaNumber, setSchemaProperty } from './schema-form';

test('including values preserves absent, empty, zero and false as different states', () => {
  const empty = newSchemaValue({ type: 'object', properties: {}, required: [], additionalProperties: false });
  const text = setSchemaProperty(empty, 'text', '');
  const number = setSchemaProperty(text, 'count', 0);
  const flag = setSchemaProperty(number, 'enabled', false);
  assert.deepEqual(empty, {});
  assert.deepEqual(flag, { text: '', count: 0, enabled: false });
  assert.deepEqual(setSchemaProperty(flag, 'text', undefined), { count: 0, enabled: false });
});

test('arrays, scalar enums and invalid number drafts retain their declared types', () => {
  assert.deepEqual(newSchemaValue({ type: 'array', items: { type: 'boolean' } }), []);
  assert.equal(newSchemaValue({ type: 'boolean', enum: [false, true] }), false);
  assert.equal(newSchemaValue({ type: 'integer', enum: [0, 3] }), 0);
  assert.equal(schemaNumber('0'), 0);
  assert.equal(schemaNumber('-2.5'), -2.5);
  assert.equal(schemaNumber(''), '');
  assert.equal(schemaNumber('-'), '-');
  assert.equal(schemaNumber('Infinity'), 'Infinity');
});
