import type { ComponentProps } from 'react';
import { ComboInput } from './Dropdown';

/** Имя модели передаётся собственному CLI без ограничений каталога. */
export function ModelInput(props: ComponentProps<typeof ComboInput>) {
  return <ComboInput {...props} />;
}
