import { useEffect, useRef, useState } from 'react';
import type { JobChatReadCatalog, JobChatReadSelection } from '@purpleflow/core';

type State = {
  epoch: number;
  catalog: JobChatReadCatalog | null;
  value: JobChatReadSelection | undefined;
  loading: boolean;
  locked: boolean;
};
const empty = (epoch: number): State => ({ epoch, catalog: null, value: undefined, loading: false, locked: false });

/** Only this mounted chat context can consume the choice. Catalog reads never select sources. */
export function useChatJobSources(
  context: string | null,
  busy: boolean,
  readCatalog: () => Promise<JobChatReadCatalog>,
  current: (catalog: JobChatReadCatalog | null, value: JobChatReadSelection | undefined) => boolean,
) {
  const scope = useRef({ context, epoch: 0 });
  if (scope.current.context !== context) scope.current = { context, epoch: scope.current.epoch + 1 };
  const epoch = scope.current.epoch;
  const [stored, setStored] = useState<State>(() => empty(epoch));
  const state = stored.epoch === epoch ? stored : empty(epoch);
  const latest = useRef({ state, busy, current });
  latest.current = { state, busy, current };
  const mounted = useRef(true);
  const reading = useRef<number | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const active = () => mounted.current && scope.current.epoch === epoch && scope.current.context === context;
  const change = (value: JobChatReadSelection | undefined) => {
    if (
      !active() ||
      !context ||
      latest.current.busy ||
      latest.current.state.locked ||
      latest.current.state.loading ||
      reading.current === epoch
    )
      return;
    setStored((previous) => ({ ...(previous.epoch === epoch ? previous : empty(epoch)), value }));
  };
  const refresh = async () => {
    if (
      !active() ||
      !context ||
      latest.current.busy ||
      latest.current.state.locked ||
      latest.current.state.loading ||
      reading.current === epoch
    )
      return;
    reading.current = epoch;
    setStored((previous) => ({ ...(previous.epoch === epoch ? previous : empty(epoch)), loading: true }));
    let catalog: JobChatReadCatalog;
    try {
      catalog = await readCatalog();
    } catch {
      catalog = { state: 'unavailable', reason: 'Не удалось проверить текущие источники. Обновите список перед выбором.' };
    }
    if (reading.current === epoch) reading.current = null;
    if (active()) setStored((previous) => ({ ...(previous.epoch === epoch ? previous : empty(epoch)), catalog, loading: false }));
  };
  const blocked = Boolean(state.value && (busy || state.loading || state.locked || !current(state.catalog, state.value)));
  const beginSend = () => {
    const value = latest.current.state.value;
    const assertCurrent = () => {
      if (
        !active() ||
        latest.current.state.value !== value ||
        (value &&
          (!context || latest.current.busy || latest.current.state.loading || !latest.current.current(latest.current.state.catalog, value)))
      )
        throw new Error('Источники этого запроса изменились. Проверьте выбор перед отправкой.');
    };
    assertCurrent();
    setStored((previous) => ({ ...(previous.epoch === epoch ? previous : empty(epoch)), locked: true }));
    return {
      selection: value ? structuredClone(value) : undefined,
      assertCurrent,
      finish(sent: boolean) {
        if (!active()) return;
        setStored((previous) =>
          previous.epoch === epoch
            ? { ...previous, locked: false, ...(sent && previous.value === value ? { value: undefined } : {}) }
            : previous,
        );
      },
    };
  };
  return { ...state, change, refresh, blocked, beginSend };
}
