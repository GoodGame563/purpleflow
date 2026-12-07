import type { StepState } from '../shared/types';
import { CLI_TOOLS, selectedTools } from '../shared/tools';

/** The installer can inspect versions and install packages; it has no provider configuration API. */
export interface ToolRuntime {
  version(command: string): Promise<string | undefined>;
  install(command: string, pkg: string, extraArgs: string[]): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
}

export async function checkTools(runtime: ToolRuntime): Promise<StepState[]> {
  return Promise.all(
    CLI_TOOLS.map(async (tool): Promise<StepState> => {
      const version = await runtime.version(tool.id);
      return { id: tool.id, status: version ? 'ok' : 'missing', detail: version };
    }),
  );
}

function atLeast(value: string, minimum: string): boolean {
  const current = value
    .match(/\d+\.\d+\.\d+/)?.[0]
    .split('.')
    .map(Number);
  if (!current) return false;
  const required = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (current[i] !== required[i]) return current[i]! > required[i]!;
  return true;
}

export async function installTools(ids: unknown, runtime: ToolRuntime, emit: (s: StepState) => void): Promise<void> {
  // Sequential installs share npm's global prefix and PATH.
  for (const tool of selectedTools(ids)) {
    try {
      const version = await runtime.version(tool.id);
      if (version) {
        emit({ id: tool.id, status: 'ok', detail: version });
        continue;
      }
      if ('node' in tool) {
        const node = await runtime.version('node');
        if (!node || !atLeast(node, tool.node)) throw new Error(`Для ${tool.title} нужен Node.js ${tool.node} или новее.`);
      }
      emit({ id: tool.id, status: 'running', detail: `Устанавливаем ${tool.pkg}` });
      const result = await runtime.install(tool.id, tool.pkg, 'extraArgs' in tool ? [...tool.extraArgs] : []);
      if (!result.ok) throw new Error(result.error);
      const installed = await runtime.version(tool.id);
      if (!installed) throw new Error('Пакет установлен, но команда не запускается. Проверьте PATH.');
      emit({ id: tool.id, status: 'done', detail: installed });
    } catch (error) {
      emit({ id: tool.id, status: 'failed', detail: (error as Error).message });
    }
  }
}
