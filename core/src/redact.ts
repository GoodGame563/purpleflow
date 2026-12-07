/** Scrub process diagnostics before they enter durable state or the UI. Keep useful paths and normal output. */
export function redactDiagnostics(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let clean = text;
  const secrets = Object.entries(env)
    .filter(([name, value]) => /(?:key|token|secret|password|passwd|credential|authorization)/i.test(name) && value && value.length >= 4)
    .flatMap(([, value]) => [value!, ...value!.split(/\r?\n/).filter((part) => part.length >= 4)])
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) clean = clean.split(secret).join('<secret>');
  return clean
    .replace(
      /\b((?:Authorization|[\w-]*(?:api[_-]?key|token|secret|password|passwd|credential)[\w-]*)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
      (_match, prefix: string, value: string) => `${prefix}${value[0]}<secret>${value[0]}`,
    )
    .replace(/\bAuthorization(["']?\s*[:=]\s*["']?)(?:Bearer\s+|Basic\s+)?[^\s'"`,;]+/gi, 'Authorization$1<secret>')
    .replace(/\bBearer\s+[^\s'"`,;]+/gi, 'Bearer <secret>')
    .replace(/\b(?:sk|pk|rk)-[\w-]{8,}/g, '<secret>')
    .replace(/\bgh[pousr]_\w{8,}/g, '<secret>')
    .replace(/\b([\w-]*(?:api[_-]?key|token|secret|password|passwd|credential)[\w-]*)(["']?\s*[=:]\s*["']?)[^\s'"`,;&]+/gi, '$1$2<secret>');
}
