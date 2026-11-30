/** Only these npm packages may be installed. Authentication stays in each tool's own CLI. */
export const CLI_TOOLS = [
  { id: 'claude', title: 'Claude Code', pkg: '@anthropic-ai/claude-code', extraArgs: ['--allow-scripts=@anthropic-ai/claude-code'] },
  { id: 'codex', title: 'Codex', pkg: '@openai/codex' },
  { id: 'opencode', title: 'OpenCode', pkg: 'opencode-ai' },
  { id: 'pi', title: 'Pi', pkg: '@earendil-works/pi-coding-agent', extraArgs: ['--ignore-scripts'], node: '22.19.0' },
  { id: 'qwen', title: 'Qwen Code', pkg: '@qwen-code/qwen-code', node: '22.0.0' },
  { id: 'crush', title: 'Crush', pkg: '@charmland/crush' },
  { id: 'openspec', title: 'OpenSpec', pkg: '@fission-ai/openspec' },
] as const;

export type CliId = (typeof CLI_TOOLS)[number]['id'];

export function selectedTools(ids: unknown) {
  return CLI_TOOLS.filter((tool) => Array.isArray(ids) && ids.includes(tool.id));
}
