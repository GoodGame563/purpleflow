'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TEXT } = require('./main.cjs');
test('existing PackageInspector accepts the actual closed manifest and source outside Git', async () => {
  const root = path.resolve(__dirname, '../../..');
  const { inspect } = await import(pathToFileURL(path.join(root, 'core/src/adapters/packages.ts')).href);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-package-'));
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
  const source = path.join(temporary, 'source');
  fs.mkdirSync(source);
  for (const name of ['adapter.json', 'main.cjs']) fs.copyFileSync(path.join(__dirname, name), path.join(source, name));
  const preview = await inspect(source, process.execPath, path.join(temporary, 'inspection-profile'));
  const operation = preview.manifest.operations[0];
  assert.equal(preview.manifest.id, 'telegram-notifications');
  assert.deepEqual(preview.manifest.secretNames, ['botToken', 'chatId']);
  assert.deepEqual(operation.secrets, { preflight: [], execute: ['botToken', 'chatId'], status: [] });
  assert.deepEqual(operation.retry, { intervalMs: 1000, limit: 0 });
  assert.equal(operation.id, 'notify');
  assert.equal(operation.access, 'write');
  assert.equal(operation.capability, 'generic.notify');
  assert.equal(operation.status, false);
  assert.equal(operation.idempotency, 'none');
  assert.equal(operation.cancelOperation, null);
  assert.deepEqual(operation.events, []);
  assert.deepEqual(operation.artifacts, []);
  assert.deepEqual(preview.manifest.config, { type: 'object', properties: {}, required: [], additionalProperties: false });
  assert.deepEqual(operation.input.required, ['requestId', 'requestVersion', 'text']);
  assert.deepEqual(operation.input.properties.text.enum, [TEXT]);
  assert.deepEqual(operation.output, {
    type: 'object',
    properties: { accepted: { type: 'boolean' } },
    required: ['accepted'],
    additionalProperties: false,
  });
  assert.equal(preview.fileHashes.length, 1);
  assert.equal(preview.fileHashes[0].path, 'main.cjs');
  console.log(
    'PACKAGE_INSPECT ' +
      JSON.stringify({
        digest: preview.digest,
        runtimeHash: preview.runtimeHash,
        fileHashes: preview.fileHashes,
        source,
        installed: false,
        executed: false,
      }),
  );
});
