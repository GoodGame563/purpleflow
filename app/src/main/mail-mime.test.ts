import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeMailHeaders, decodePlainTextPart, selectPlainTextPart, type SelectedTextPart } from './mail-mime.js';
import type { MessageStructureObject } from 'imapflow';

test('bounded header parsing decodes encoded words and caps returned identifiers', async () => {
  const headers = Buffer.from(
    [
      'Message-ID: <message@example.test>',
      'References: <root@example.test> <reply@example.test>',
      'In-Reply-To: <reply@example.test>',
      'From: =?UTF-8?B?0JrQsNC30L3QsA==?= <sender@example.test>',
      'Subject: =?UTF-8?B?0J/RgNC40LLQtdGC?=',
      'Date: Wed, 02 Dec 2026 12:34:56 +0000',
      '',
      '',
    ].join('\r\n'),
  );
  const parsed = await decodeMailHeaders(headers);
  assert.deepEqual(parsed.from, ['sender@example.test']);
  assert.equal(parsed.subject, 'Привет');
  assert.equal(parsed.messageId, '<message@example.test>');
  assert.deepEqual(parsed.references, ['<root@example.test>', '<reply@example.test>']);
  assert.equal(parsed.inReplyTo, '<reply@example.test>');
  assert.equal(parsed.date, '2026-12-02T12:34:56.000Z');

  await assert.rejects(() => decodeMailHeaders(Buffer.alloc(16 * 1024 + 1)), RangeError);
});

test('BODYSTRUCTURE selection excludes attachments and limits traversal', () => {
  const structure: MessageStructureObject = {
    type: 'multipart/mixed',
    childNodes: [
      { type: 'text/plain', part: '1', parameters: { charset: 'utf-8' }, encoding: '8bit', size: 5 },
      {
        type: 'multipart/alternative',
        part: '2',
        childNodes: [
          { type: 'text/html', part: '2.1', size: 4 },
          { type: 'text/plain', part: '2.2', disposition: 'attachment', size: 4 },
          { type: 'text/plain', part: '2.3', parameters: { name: 'part.txt' }, size: 4 },
        ],
      },
    ],
  };
  assert.deepEqual(selectPlainTextPart(structure), {
    kind: 'selected',
    part: { key: '1', charset: 'utf-8', encoding: '8bit', size: 5 },
  });
  assert.deepEqual(selectPlainTextPart({ type: 'text/html', part: '1', size: 4 }), { kind: 'none' });
  assert.deepEqual(
    selectPlainTextPart({
      type: 'multipart/mixed',
      childNodes: Array.from({ length: 129 }, () => ({ type: 'text/plain', part: '1', size: 1 })),
    }),
    { kind: 'unsupported' },
  );
});

test('PostalMime decodes base64 and quoted-printable without HTML or attachments', async () => {
  const base64: SelectedTextPart = {
    key: '1',
    charset: 'utf-8',
    encoding: 'base64',
    size: Buffer.byteLength('SGVsbG8='),
  };
  const decodedBase64 = await decodePlainTextPart(base64, Buffer.from('SGVsbG8=', 'ascii'));
  assert.deepEqual(decodedBase64, { body: 'text', plain: 'Hello' });

  const quotedPrintable: SelectedTextPart = {
    key: '1',
    charset: 'utf-8',
    encoding: 'quoted-printable',
    size: Buffer.byteLength('caf=C3=A9'),
  };
  const decodedQuotedPrintable = await decodePlainTextPart(quotedPrintable, Buffer.from('caf=C3=A9', 'ascii'));
  assert.deepEqual(decodedQuotedPrintable, { body: 'text', plain: 'café\n' });

  assert.deepEqual(await decodePlainTextPart({ ...base64, size: 64 * 1024 + 1 }, Buffer.from('ignored')), {
    body: 'too-large',
    plain: null,
  });
  assert.deepEqual(await decodePlainTextPart({ ...base64, charset: 'unknown-charset' }, Buffer.from('SGVsbG8=')), {
    body: 'unsupported',
    plain: null,
  });
});
