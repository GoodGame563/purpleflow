import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AdapterOperationRow, ProgramAdapterConnection } from '@purpleflow/core';
import { OperationRecovery, operationReconciliationAvailability, operationRecovery } from './OperationRecovery';
import { runOperationAction } from './operation-recovery-action';

const row: AdapterOperationRow = {
  key: 'operation-42',
  seq: 4,
  state: 'unknown',
  call: { connectionId: 'connection-1', revision: 'r1', operation: 'reply', input: { message: 'exact-request' }, intent: 'intent-1' },
  context: { project: 'project-1', source: 'owner', principalId: 'owner' },
  artifactIds: [],
  externalId: 'external-42',
  code: 'OUTCOME_UNKNOWN',
  events: [
    { id: 'notice-1', kind: 'sent', at: '2026-12-06T10:00:00.000Z' },
    { id: 'notice-2', kind: 'accepted', at: '2026-12-06T10:00:01.000Z', externalId: 'external-42' },
    { id: 'notice-3', kind: 'started', at: '2026-12-06T10:00:02.000Z', externalId: 'external-42' },
  ],
};
const connection = {
  record: {
    connectionId: 'connection-1',
    revision: 'r1',
    trusted: true,
    revoked: false,
    destination: 'control-site',
    accountId: 'control-account',
  },
  manifest: { operations: [{ id: 'reply', status: true }] },
} as ProgramAdapterConnection;

test('timeline shows sent, accepted and started separately without treating any notice as a final result', () => {
  const html = renderToStaticMarkup(createElement(OperationRecovery, { row, connection }));
  assert.match(html, /Отправлено/);
  assert.match(html, /Принято адресатом/);
  assert.match(html, /Работа началась/);
  assert.match(html, /dateTime="2026-12-06T10:00:02.000Z"/i);
  assert.match(html, /Исход неизвестен/);
  assert.match(html, /не подтверждают завершение/);
  assert.match(html, /Сверить статус/);
  assert.doesNotMatch(html, /Получен проверенный результат/);
});

test('legacy history without events invents no sent, accepted or started fact', () => {
  const html = renderToStaticMarkup(createElement(OperationRecovery, { row: { ...row, events: undefined } }));
  assert.match(html, /События отправки, принятия и начала работы не получены/);
  assert.doesNotMatch(html, /<time/);
});

test('active dispatch guides the owner to wait or refresh rather than offering an unavailable reconciliation', () => {
  const guidance = operationRecovery({ ...row, state: 'dispatching' }, connection);
  assert.match(guidance?.next ?? '', /Дождитесь ответа/);
  assert.match(guidance?.next ?? '', /Обновить подключения и историю/);
  assert.doesNotMatch(guidance?.next ?? '', /Сверить статус/);
});

test('revoked or unsupported status presents an operation-bound manual next step without claiming a rejection', () => {
  const revoked = { ...connection, record: { ...connection.record, revoked: true } };
  const text = operationRecovery({ ...row, code: 'STATUS_ACCESS' }, revoked);
  assert.match(text?.reason ?? '', /Подключение отозвано/);
  assert.match(text?.next ?? '', /external-42/);
  assert.match(text?.next ?? '', /control-site/);
  assert.match(text?.next ?? '', /operation-42/);
  assert.match(text?.next ?? '', /не отправляйте/);
  assert.doesNotMatch(text?.reason ?? '', /операция отклонена/i);
  const unsupported = operationRecovery({ ...row, code: 'STATUS_UNAVAILABLE' }, connection);
  assert.match(unsupported?.next ?? '', /вручную/);
  assert.doesNotMatch(unsupported?.next ?? '', /Нажмите «Сверить статус»/);
});

test('reconciliation action matches the saved connection and status facts', () => {
  assert.equal(operationReconciliationAvailability(row, connection), 'available');
  assert.equal(operationReconciliationAvailability(row, undefined), 'connection-unavailable');
  assert.equal(
    operationReconciliationAvailability(row, { ...connection, record: { ...connection.record, revision: 'r2' } }),
    'connection-unavailable',
  );
  const mismatchedRevision = operationRecovery(row, { ...connection, record: { ...connection.record, revision: 'r2' } });
  assert.match(mismatchedRevision?.reason ?? '', /сохранённой ревизии недоступно/);
  assert.doesNotMatch(mismatchedRevision?.next ?? '', /Нажмите «Сверить статус»/);
  assert.equal(operationReconciliationAvailability(row, { ...connection, record: { ...connection.record, revoked: true } }), 'revoked');
  assert.equal(operationReconciliationAvailability(row, { ...connection, record: { ...connection.record, trusted: false } }), 'revoked');
  assert.equal(
    operationReconciliationAvailability(row, {
      ...connection,
      manifest: { ...connection.manifest, operations: connection.manifest.operations.map((operation) => ({ ...operation, status: false })) },
    }),
    'status-unavailable',
  );
  assert.equal(operationReconciliationAvailability({ ...row, code: 'STATUS_UNAVAILABLE' }, connection), 'status-unavailable');
});

test('Ask renders the exact operation, destination and input after a saved row is restored', () => {
  const restored = JSON.parse(JSON.stringify({ ...row, state: 'ask', events: [] })) as AdapterOperationRow;
  const html = renderToStaticMarkup(createElement(OperationRecovery, { row: restored, connection }));
  assert.match(html, /reply/);
  assert.match(html, /control-site/);
  assert.match(html, /control-account/);
  assert.match(html, /exact-request/);
  assert.match(html, /Разрешить эту отправку/);
  assert.match(html, /Отклонить/);
  assert.match(html, /operation-42/);
  assert.doesNotMatch(html, /разрешить все/i);
});

test('stage-owned unknown outcome points to its original execution and does not offer a bypass', () => {
  const stage = {
    ...row,
    context: { ...row.context, source: 'stage' as const, runId: 'run-7', stageId: 'stage-8', executionId: 'execution-9' },
  };
  const html = renderToStaticMarkup(createElement(OperationRecovery, { row: stage, connection }));
  assert.match(html, /run-7/);
  assert.match(html, /stage-8/);
  assert.match(html, /execution-9/);
  assert.match(html, /новый запуск/);
  assert.doesNotMatch(html, /Нажмите «Сверить статус»/);
});

test('failed reconciliation still reloads history and sends only the saved operation key and sequence', async () => {
  const calls: unknown[] = [];
  const failure = new Error('STATUS_ACCESS');
  let refreshed = false;
  await assert.rejects(
    runOperationAction(
      {
        actProgramAdapter: async (...args) => {
          calls.push(args);
          throw failure;
        },
      },
      'project-1',
      row,
      'reconcile',
      async () => {
        refreshed = true;
      },
    ),
    (error: unknown) => error === failure,
  );
  assert.equal(refreshed, true);
  assert.deepEqual(calls, [['project-1', 'operation-42', 4, 'reconcile']]);
});

test('a refresh failure cannot erase the original operation error and a successful action still refreshes', async () => {
  const failure = new Error('STATUS_ACCESS');
  await assert.rejects(
    runOperationAction(
      {
        actProgramAdapter: async () => {
          throw failure;
        },
      },
      'project-1',
      row,
      'reconcile',
      async () => {
        throw new Error('read unavailable');
      },
    ),
    (error: unknown) => error === failure,
  );
  let refreshed = false;
  await runOperationAction({ actProgramAdapter: async () => row }, 'project-1', row, 'reconcile', async () => {
    refreshed = true;
  });
  assert.equal(refreshed, true);
});
