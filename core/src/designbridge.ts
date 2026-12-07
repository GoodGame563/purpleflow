// Мост к MCP-серверу дизайна в main-процессе (app/src/main/design.ts): агент сессии дизайна правит макет его
// инструментами. Ядро знает только порт и ключ — адрес хода (сессия, ход, файл) подписывает само.
import crypto from 'node:crypto';

let bridge: { port: number; key: string } | null = null;

export function setDesignBridge(b: { port: number; key: string } | null): void {
  bridge = b;
}

/** Имя сервера у агента: инструменты видны как purpleflow-design · design_set. */
export const DESIGN_MCP_NAME = 'purpleflow-design';

/** Fixed route on the existing listener. The bearer is sent in a header, never in this address. */
export function jobAgentEndpoint(): string | null {
  return bridge ? `http://127.0.0.1:${bridge.port}/mcp/jobs` : null;
}

/**
 * Адрес MCP для хода агента: в сессии дизайна — с правкой макета; readonly — только чтение (верстальщик в чате или
 * задаче: код, токены, ассеты, сверка). null — моста нет (ядро вне приложения, тесты).
 */
export function designEndpoint(session: string, turn: string, file: string, readonly = false): string | null {
  const b = bridge;
  if (!b) return null;
  const enc = (s: string) => Buffer.from(s).toString('base64url');
  const tail = `${enc(session)}/${enc(turn)}/${enc(file)}${readonly ? '/ro' : ''}`;
  const sig = crypto.createHmac('sha256', Buffer.from(b.key, 'hex')).update(tail).digest('hex').slice(0, 32);
  return `http://127.0.0.1:${b.port}/mcp/${tail}/${sig}`;
}
