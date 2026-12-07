import type { AgentKind } from '@purpleflow/core';
import type { DropOption } from '../components/Dropdown';

/**
 * Встроенные подсказки моделей CLI. Можно ввести любое имя модели своего провайдера.
 */
export const MODEL_OPTIONS: Record<AgentKind, DropOption<string>[]> = {
  claude: [
    { value: 'claude-fable-5-2', label: 'claude-fable-5-2', hint: 'Fable 5.2 — самая сильная, сложные задачи и планирование' },
    { value: 'claude-fable-5-1', label: 'claude-fable-5-1', hint: 'Fable 5.1 — предыдущая Fable' },
    { value: 'opus', label: 'opus', hint: 'Сильная — планирование и сложный код' },
    { value: 'sonnet', label: 'sonnet', hint: 'Рабочая — баланс скорости и качества' },
    { value: 'haiku', label: 'haiku', hint: 'Быстрая и дешёвая — простые задачи' },
  ],
  codex: [
    { value: 'gpt-6.2-astra', label: 'gpt-6.2-astra', hint: 'Сложные задачи, планирование, независимое ревью и аудит' },
    { value: 'gpt-6.1-sol', label: 'gpt-6.1-sol', hint: 'Основная реализация и программные проверки' },
    { value: 'gpt-6-astra', label: 'gpt-6-astra', hint: 'Самая сильная — сложные задачи и планирование' },
    { value: 'gpt-6-sol', label: 'gpt-6-sol', hint: 'Сильная — планирование и сложный код' },
    { value: 'gpt-6.1-terra', label: 'gpt-6.1-terra', hint: 'Визуальная проверка и работа с интерфейсом' },
    { value: 'gpt-6-luna', label: 'gpt-6-luna', hint: 'Быстрая и дешёвая — простые задачи' },
  ],
  // Свои модели opencode — из его провайдеров (`opencode models`), подмешиваются в useModelOptions.
  opencode: [],
  // Модели Google (`agy models`) подмешиваются в useModelOptions.
  agy: [{ value: 'gemini-3.8-flash', label: 'gemini-3.8-flash', hint: 'Рабочая — уровень рассуждений суффиксом: -low, -medium, -high' }],
};

/** Подсказки CLI дополняются моделями явно настроенных пользователем провайдеров. */
export function mergeModelOptions(opencode: string[] = [], agy: string[] = []): Record<AgentKind, DropOption<string>[]> {
  const local = (list: string[]) => [...new Set(list)].map((value) => ({ value, label: value }));
  const known = new Set(MODEL_OPTIONS.opencode.map((o) => o.value));
  return {
    ...MODEL_OPTIONS,
    opencode: [...local(opencode.filter((m) => !known.has(m))), ...MODEL_OPTIONS.opencode],
    agy: agy.length ? local(agy) : MODEL_OPTIONS.agy,
  };
}
