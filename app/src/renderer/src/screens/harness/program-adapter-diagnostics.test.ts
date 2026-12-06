import assert from 'node:assert/strict';
import test from 'node:test';
import { adapterDiagnostic } from './program-adapter-diagnostics';

test('unsupported status retains manual reconciliation guidance instead of the generic preflight hint', () => {
  const messages = {
    UNAVAILABLE: 'Повторите preflight',
    STATUS_UNAVAILABLE: 'Проверьте исход у адресата вручную',
    ADAPTER_SECRET_BINDING_UNAVAILABLE: 'Привяжите секрет',
  };
  for (const code of ['STATUS_UNAVAILABLE', 'Error: STATUS_UNAVAILABLE']) {
    assert.match(adapterDiagnostic(code, messages), /^Проверьте исход у адресата вручную/);
    assert.doesNotMatch(adapterDiagnostic(code, messages), /Повторите preflight/);
  }
  assert.match(adapterDiagnostic('ADAPTER_SECRET_BINDING_UNAVAILABLE', messages), /^Привяжите секрет/);
  assert.match(adapterDiagnostic('UNAVAILABLE', messages), /^Повторите preflight/);
});
