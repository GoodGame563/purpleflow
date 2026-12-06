import type { AdapterMethod, AdapterSecretView } from '@purpleflow/core';
import { Button } from '../../components/ui';

/** Existing scope is preserved when only replacing a value. New bindings start with no implicit grants. */
export function selectedSecretMethods(binding: AdapterSecretView['bindings'][number]): AdapterMethod[] {
  return [...binding.methods];
}

export function AdapterSecretLoadState({ error, pending, retry }: { error: string; pending: boolean; retry(): void }) {
  return (
    <section aria-label="Защищённые привязки секретов" className="adapter-connection">
      <h3>Секреты подключения</h3>
      {error ? (
        <p role="alert" className="harness-error">
          {error}
        </p>
      ) : (
        <p role="status">Проверяем привязки секретов…</p>
      )}
      {error && (
        <Button disabled={pending} onClick={retry}>
          Повторить проверку
        </Button>
      )}
    </section>
  );
}
