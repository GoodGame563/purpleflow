import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateMailWindow, mailId, normalizeMailItems, type MailItem } from './mail-page.js';

const scope = { account: 'account-a', folder: 'INBOX' };

function item(uid: number, patch: Partial<MailItem> = {}): MailItem {
  return {
    id: mailId(scope.account, { folder: scope.folder, validity: '17', uid }),
    uid,
    flags: [],
    date: null,
    from: [],
    subject: '',
    messageId: null,
    references: [],
    inReplyTo: null,
    plain: null,
    body: 'no-plain',
    ...patch,
  };
}

test('mailId is stable and includes account, folder, and UIDVALIDITY', () => {
  const position = { folder: 'INBOX', validity: '17', uid: 5 };
  assert.notEqual(mailId('a', position), mailId('b', position));
  assert.notEqual(mailId('a', position), mailId('a', { ...position, validity: '18' }));
  assert.notEqual(mailId('a', position), mailId('a', { ...position, folder: 'Archive' }));
  assert.equal(mailId('a', position), mailId('a', { ...position }));
});

test('empty mailbox and UID bounds are represented without FETCH windows', () => {
  assert.deepEqual(calculateMailWindow(scope, { kind: 'full' }, '17', 1), {
    ok: true,
    value: { validity: '17', through: 0, scanned: null, next: null, reset: false },
  });
  assert.deepEqual(calculateMailWindow(scope, { kind: 'full' }, '17', 0), {
    ok: false,
    code: 'INPUT',
  });
  assert.deepEqual(calculateMailWindow(scope, { kind: 'full' }, '4294967295', 4294967295), {
    ok: true,
    value: {
      validity: '4294967295',
      through: 4294967294,
      scanned: { lo: 1, hi: 32 },
      next: { ...scope, validity: '4294967295', through: 4294967294, nextUid: 33 },
      reset: false,
    },
  });
  assert.deepEqual(calculateMailWindow(scope, { kind: 'full' }, '01', 2), {
    ok: false,
    code: 'INPUT',
  });
});

test('windows are bounded and continuation keeps the captured through watermark', () => {
  const first = calculateMailWindow(scope, { kind: 'full' }, '17', 100);
  assert.equal(first.ok, true);
  if (!first.ok || !first.value.next) assert.fail('expected a continuation cursor');
  assert.deepEqual(first.value.scanned, { lo: 1, hi: 32 });
  const next = calculateMailWindow(scope, { kind: 'continue', cursor: first.value.next }, '17', 200);
  assert.equal(next.ok, true);
  if (!next.ok) assert.fail('expected valid continuation');
  assert.deepEqual(next.value.scanned, { lo: 33, hi: 64 });
  assert.equal(next.value.through, 99);
  assert.equal(next.value.next?.nextUid, 65);
});

test('delta ends at UIDNEXT snapshot, while validity changes reset to a full scan', () => {
  const emptyDelta = calculateMailWindow(scope, { kind: 'delta', since: { ...scope, validity: '17', through: 42 } }, '17', 43);
  assert.deepEqual(emptyDelta, {
    ok: true,
    value: { validity: '17', through: 42, scanned: null, next: null, reset: false },
  });

  const reset = calculateMailWindow(scope, { kind: 'continue', cursor: { ...scope, validity: '17', through: 90, nextUid: 33 } }, '18', 10);
  assert.equal(reset.ok, true);
  if (!reset.ok) assert.fail('expected validity reset');
  assert.deepEqual(reset.value.scanned, { lo: 1, hi: 9 });
  assert.equal(reset.value.reset, true);
});

test('invalid mailbox scope, stale cursor, and regressed UIDNEXT fail closed', () => {
  assert.deepEqual(calculateMailWindow({ ...scope, folder: 'INBOX\r\nSTORE' }, { kind: 'full' }, '17', 2), { ok: false, code: 'INPUT' });
  assert.deepEqual(
    calculateMailWindow(
      scope,
      { kind: 'continue', cursor: { ...scope, account: 'other', validity: '17', through: 4, nextUid: 2 } },
      '17',
      6,
    ),
    { ok: false, code: 'INPUT' },
  );
  assert.deepEqual(calculateMailWindow(scope, { kind: 'delta', since: { ...scope, validity: '17', through: 5 } }, '17', 5), {
    ok: false,
    code: 'CHANGED',
  });
});

test('normalization sorts UID and flags and preserves equal Message-ID instances', () => {
  const first = item(8, { messageId: '<same@example.test>', flags: ['\\Seen', '\\Flagged'] });
  const second = item(3, { messageId: '<same@example.test>', flags: ['\\Seen', '\\Seen'] });
  const result = normalizeMailItems(scope, '17', { lo: 1, hi: 32 }, [first, second]);
  assert.equal(result.ok, true);
  if (!result.ok) assert.fail('expected normalized page');
  assert.deepEqual(
    result.value.map(({ uid }) => uid),
    [3, 8],
  );
  assert.deepEqual(result.value[0].flags, ['\\Seen']);
  assert.deepEqual(result.value[1].flags, ['\\Flagged', '\\Seen']);
});

test('normalization rejects conflicting duplicate UID, foreign UID, and malformed items', () => {
  const duplicate = normalizeMailItems(scope, '17', { lo: 1, hi: 32 }, [item(4), item(4, { subject: 'conflict' })]);
  assert.deepEqual(duplicate, { ok: false, code: 'PROTOCOL' });
  const foreign = normalizeMailItems(scope, '17', { lo: 1, hi: 3 }, [item(4)]);
  assert.deepEqual(foreign, { ok: false, code: 'PROTOCOL' });
  const missing = normalizeMailItems(scope, '17', { lo: 1, hi: 32 }, [item(4, { subject: undefined as unknown as string })]);
  assert.deepEqual(missing, { ok: false, code: 'PROTOCOL' });
});
