import { useEffect, useMemo, useState } from 'react';
import type { AgentKind } from '@purpleflow/core';
import type { DropOption } from '../components/Dropdown';
import { bridge } from './api';
import { mergeModelOptions } from './models';

/** Последние списки показываются сразу, пока CLI обновляет их при открытии экрана. */
let opencodeLoaded: Promise<string[]> | null = null;
let opencodeLast: string[] = [];
let agyLast: string[] = [];

/** Подсказки моделей из собственных CLI и их провайдеров. */
/** dir — папка проекта: у opencode могут быть свои провайдеры в opencode.json проекта. */
export function useModelOptions(dir?: string): Record<AgentKind, DropOption<string>[]> {
  const [opencode, setOpencode] = useState(opencodeLast);
  const [agy, setAgy] = useState(agyLast);
  useEffect(() => {
    let alive = true;
    // Список провайдеров opencode меняется редко, но после `opencode auth login` должен подхватиться — спрашиваем при каждом открытии.
    opencodeLoaded = bridge.core.listOpencodeModels(dir).catch(() => []);
    void opencodeLoaded.then((m) => {
      opencodeLast = m;
      if (alive) setOpencode(m);
    });
    // Слаги agy зависят от тарифа Google-аккаунта, поэтому список тоже спрашиваем каждый раз, а не держим в памяти.
    const agyList = bridge.core.listAgyModels().catch(() => []);
    void agyList.then((m: string[]) => {
      agyLast = m;
      if (alive) setAgy(m);
    });
    return () => {
      alive = false;
    };
  }, [dir]);
  return useMemo(() => mergeModelOptions(opencode, agy), [opencode, agy]);
}
