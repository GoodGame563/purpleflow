import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AdapterMethod, AdapterNotice, AdapterPreview, AdapterRequest } from '../../model/adapters.js';
import { inspect, install } from '../packages.js';
import { invoke } from '../transport.js';

export type FixtureMode =
  | 'normal'
  | 'event-fragment'
  | 'event-conflict'
  | 'bad-utf8'
  | 'wrong-key'
  | 'exit-one'
  | 'stdout-overflow'
  | 'stderr-overflow'
  | 'secret-echo'
  | 'missing-artifact';
const operation = {
  id: 'add',
  title: 'Add',
  access: 'read',
  capability: 'generic.read',
  input: {
    type: 'object',
    properties: { x: { type: 'integer' }, y: { type: 'integer' } },
    required: ['x', 'y'],
    additionalProperties: false,
  },
  output: { type: 'object', properties: { sum: { type: 'integer' } }, required: ['sum'], additionalProperties: false },
  secrets: { preflight: ['token'], execute: ['token'], status: ['token'] },
  timeoutMs: 10000,
  retry: { intervalMs: 1000, limit: 3 },
  status: false,
  events: ['started', 'sent'],
  idempotency: 'none',
  cancelOperation: null,
  artifacts: ['receipt'],
};
function manifest(runtime: 'node' | 'python', entry: string) {
  return {
    protocol: 1,
    id: 'sum',
    version: '1.0.0',
    title: 'Sum fixture',
    runtime,
    entry,
    files: [entry],
    args: [],
    dependencies: [],
    secretNames: ['token'],
    config: { type: 'object', properties: {}, required: [], additionalProperties: false },
    operations: [operation],
  };
}
function source(runtime: 'node' | 'python', mode: FixtureMode): string {
  if (runtime === 'node')
    return `
const fs = require('node:fs');
let raw = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x => raw += x); process.stdin.on('end', () => {
 const r = JSON.parse(raw);
 ${mode === 'bad-utf8' ? `process.stdout.write(Buffer.from([255])); return;` : ''}
 ${mode === 'stdout-overflow' ? `process.stdout.write('x'.repeat(1048577)); return;` : ''}
 ${mode === 'stderr-overflow' ? `process.stderr.write('x'.repeat(1048577)); return;` : ''}
 ${mode === 'secret-echo' ? `process.stdout.write(r.secrets.token); return;` : ''}
 ${mode === 'event-fragment' ? `process.stderr.write('@har'); process.stderr.write('ness {"id":"n1","key":"' + r.key + '","kind":"started","externalId":"✓"}\\r\\n');` : ''}
 ${mode === 'event-conflict' ? `process.stderr.write('@harness {"id":"n1","key":"' + r.key + '","kind":"started"}\\n@harness {"id":"n1","key":"' + r.key + '","kind":"sent"}\\n');` : ''}
 const reply = { protocol: 1, method: r.method, key: ${mode === 'wrong-key' ? `'wrong'` : 'r.key'}, operation: r.operation,
   ...(r.method === 'preflight' ? { state: 'ready', checked: ['runtime','config','connection'] } : r.method === 'execute' ? { state: 'succeeded', output: { sum: r.input.x + r.input.y }, artifacts: ${mode === 'missing-artifact' ? '{}' : '{ receipt: String(r.input.x + r.input.y) }'} } : { state: 'unknown' }) };
 process.stdout.write(JSON.stringify(reply)); ${mode === 'exit-one' ? 'process.exitCode = 1;' : ''}
});`;
  return `import json, sys
r=json.load(sys.stdin)
${mode === 'bad-utf8' ? `sys.stdout.buffer.write(bytes([255]))\nraise SystemExit(0)` : ''}
${mode === 'stdout-overflow' ? `sys.stdout.write('x' * 1048577)\nsys.stdout.flush()\nraise SystemExit(0)` : ''}
${mode === 'stderr-overflow' ? `sys.stderr.write('x' * 1048577)\nsys.stderr.flush()\nraise SystemExit(0)` : ''}
${mode === 'secret-echo' ? `sys.stdout.write(r['secrets']['token'])\nsys.stdout.flush()\nraise SystemExit(0)` : ''}
${mode === 'event-fragment' ? `sys.stderr.write('@har'); sys.stderr.flush(); sys.stderr.write('ness {"id":"n1","key":"'+r['key']+'","kind":"started","externalId":"✓"}\\r\\n'); sys.stderr.flush()` : ''}
${mode === 'event-conflict' ? `sys.stderr.write('@harness {"id":"n1","key":"'+r['key']+'","kind":"started"}\\n@harness {"id":"n1","key":"'+r['key']+'","kind":"sent"}\\n')` : ''}
reply={'protocol':1,'method':r['method'],'key':${mode === 'wrong-key' ? `'wrong'` : `r['key']`},'operation':r['operation']}
if r['method']=='preflight': reply.update(state='ready',checked=['runtime','config','connection'])
elif r['method']=='execute': reply.update(state='succeeded',output={'sum':r['input']['x']+r['input']['y']},artifacts=${mode === 'missing-artifact' ? '{}' : `{'receipt':str(r['input']['x']+r['input']['y'])}`})
else: reply.update(state='unknown')
sys.stdout.write(json.dumps(reply, ensure_ascii=False))
${mode === 'exit-one' ? 'raise SystemExit(1)' : ''}`;
}

function pythonPath(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'python.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('python.exe not found on PATH');
}

export async function fixture(t: TestContext, runtime: 'python' | 'node', mode: FixtureMode = 'normal') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `adapter-${runtime}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'package');
  const dataDir = path.join(root, 'profile');
  fs.mkdirSync(sourceDir, { recursive: true });
  const entry = runtime === 'python' ? 'sum.py' : 'sum.cjs';
  fs.writeFileSync(path.join(sourceDir, entry), source(runtime, mode));
  fs.writeFileSync(path.join(sourceDir, 'adapter.json'), JSON.stringify(manifest(runtime, entry)));
  const preview: AdapterPreview = await inspect(sourceDir, runtime === 'node' ? process.execPath : pythonPath(), dataDir);
  await install(preview);
  preview.workDirectory = path.join(dataDir, 'adapters', 'work', '4f44fbc2-f6c4-48b5-a605-bda2a89a4403');
  let serial = 0;
  return {
    preview,
    invoke: (
      method: AdapterMethod,
      input: { x: number; y: number },
      opts: Partial<AdapterRequest> = {},
      onEvent: (n: AdapterNotice) => void = () => {},
    ) =>
      invoke(
        preview,
        {
          protocol: 1,
          method,
          key: `fixture-${++serial}`,
          operation: 'add',
          connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
          destination: 'local-fixture',
          config: {},
          input,
          secrets: {},
          ...opts,
        } as AdapterRequest,
        'adapter-fixture',
        onEvent,
        () => {},
      ),
  };
}
