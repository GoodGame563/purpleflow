import { readFileSync } from 'node:fs';
import { mailReader, type MailEndpoint, type MailLogin } from '../mail-client.js';
import type { MailStart } from '../mail-page.js';

type WorkerRequest = {
  mode: 'list' | 'page';
  endpoint: MailEndpoint;
  login: MailLogin;
  folder?: string;
  start?: MailStart;
  abortAfterMs?: number;
};

async function main(): Promise<void> {
  let request: WorkerRequest;
  try {
    request = JSON.parse(readFileSync(0, 'utf8')) as WorkerRequest;
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, code: 'INPUT' }));
    return;
  }

  const controller = new AbortController();
  const abortTimer =
    Number.isInteger(request.abortAfterMs) && (request.abortAfterMs ?? 0) > 0
      ? setTimeout(() => controller.abort(), request.abortAfterMs)
      : null;
  const result =
    request.mode === 'list'
      ? await mailReader.list(request.endpoint, request.login, controller.signal)
      : await mailReader.page(request.endpoint, request.login, request.folder ?? '', request.start ?? { kind: 'full' }, controller.signal);
  if (abortTimer) clearTimeout(abortTimer);
  process.stdout.write(JSON.stringify(result));
}

void main().catch(() => {
  process.stdout.write(JSON.stringify({ ok: false, code: 'UNAVAILABLE' }));
  process.exitCode = 1;
});
