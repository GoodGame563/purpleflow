/** Prefer a complete code before considering wrapped diagnostics, then prefer the specific code. */
export function adapterDiagnostic(code: string, messages: Record<string, string>): string {
  const key = Object.hasOwn(messages, code)
    ? code
    : Object.keys(messages)
        .sort((a, b) => b.length - a.length)
        .find((key) => code.includes(key));
  return key ? `${messages[key]} (${code})` : `${code}. Проверьте параметры, затем обновите состояние.`;
}
