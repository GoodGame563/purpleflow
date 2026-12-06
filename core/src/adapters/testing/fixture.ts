import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { AdapterMethod, AdapterNotice, AdapterPreview, AdapterRequest } from '../../model/adapters.js';
import { createHash } from 'node:crypto';
import { createLocalOwnerPort } from '../../windows-receipts.js';
import type { LocalOwnerPort } from '../../windows-receipts.js';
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
  | 'missing-artifact'
  | 'env-report'
  | 'event-tail'
  | 'event-bad-json'
  | 'event-secret'
  | 'state-array'
  | 'reason-array'
  | 'protocol-two'
  | 'import-helper'
  | 'timeout'
  | 'receipt-failure';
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
function manifest(runtime: 'node' | 'python', entry: string, extraFiles: string[] = [], timeout = false, status = false) {
  return {
    protocol: 1,
    id: 'sum',
    version: '1.0.0',
    title: 'Sum fixture',
    runtime,
    entry,
    files: [entry, ...extraFiles],
    args: [],
    dependencies: [],
    secretNames: ['token'],
    config: { type: 'object', properties: {}, required: [], additionalProperties: false },
    operations: [{ ...operation, status, timeoutMs: timeout ? 100 : operation.timeoutMs }],
  };
}
function source(runtime: 'node' | 'python', mode: FixtureMode): string {
  if (runtime === 'node')
    return `
const fs = require('node:fs');
let raw = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x => raw += x); process.stdin.on('end', () => {
 const r = JSON.parse(raw);
 ${mode === 'timeout' ? 'setInterval(() => {}, 1000); return;' : ''}
 ${mode === 'receipt-failure' ? `const root = require('node:path').resolve(process.env.TEMP, '..', '..', 'local-stops'); fs.writeFileSync(require('node:path').join(root, 'a14f47bd-427e-4e16-a1c3-1d3eb6cf490c.json'), '{}');` : ''}
 ${mode === 'env-report' ? `fs.writeFileSync('env-report.json', JSON.stringify(process.env));` : ''}
 ${mode === 'bad-utf8' ? `process.stdout.write(Buffer.from([255])); return;` : ''}
 ${mode === 'stdout-overflow' ? `process.stdout.write('x'.repeat(1048577)); return;` : ''}
 ${mode === 'stderr-overflow' ? `process.stderr.write('x'.repeat(1048577)); return;` : ''}
 ${mode === 'secret-echo' ? `process.stdout.write(r.secrets.token); return;` : ''}
 ${mode === 'event-fragment' ? `process.stderr.write('@har'); process.stderr.write('ness {"id":"n1","key":"' + r.key + '","kind":"started","externalId":"✓"}\\r\\n');` : ''}
 ${mode === 'event-conflict' ? `process.stderr.write('@harness {"id":"n1","key":"' + r.key + '","kind":"started"}\\n@harness {"id":"n1","key":"' + r.key + '","kind":"sent"}\\n');` : ''}
 ${mode === 'event-tail' ? `process.stderr.write('@harness {"id":"n1","key":"' + r.key + '","kind":"started"}');` : ''}
 ${mode === 'event-bad-json' ? `process.stderr.write('@harness {bad}\\n');` : ''}
 ${mode === 'event-secret' ? `process.stderr.write('@harness {"id":"n1","key":"' + r.key + '","kind":"started","externalId":"' + r.secrets.token + '"}\\n');` : ''}
 const reply = { protocol: ${mode === 'protocol-two' ? '2' : '1'}, method: r.method, key: ${mode === 'wrong-key' ? `'wrong'` : 'r.key'}, operation: r.operation,
   ...(r.method === 'preflight' ? { state: ${mode === 'reason-array' ? "'unavailable'" : "'ready'"}, ${mode === 'reason-array' ? "reason: ['dependency']" : "checked: ['runtime','config','connection']"} } : r.method === 'execute' ? { state: ${mode === 'state-array' ? "['pending']" : "'succeeded'"}, output: { sum: r.input.x + r.input.y }, artifacts: ${mode === 'missing-artifact' ? '{}' : '{ receipt: String(r.input.x + r.input.y) }'} } : { state: 'unknown' }) };
 process.stdout.write(JSON.stringify(reply)); ${mode === 'exit-one' ? 'process.exitCode = 1;' : ''}
});`;
  return `import json, os, sys
${mode === 'import-helper' ? 'import helper' : ''}
r=json.load(sys.stdin)
${mode === 'timeout' ? `import time; time.sleep(10)` : ''}
${mode === 'env-report' ? `open('env-report.json','w',encoding='utf-8').write(json.dumps(dict(os.environ)))` : ''}
${mode === 'bad-utf8' ? `sys.stdout.buffer.write(bytes([255]))\nraise SystemExit(0)` : ''}
${mode === 'stdout-overflow' ? `sys.stdout.write('x' * 1048577)\nsys.stdout.flush()\nraise SystemExit(0)` : ''}
${mode === 'stderr-overflow' ? `sys.stderr.write('x' * 1048577)\nsys.stderr.flush()\nraise SystemExit(0)` : ''}
${mode === 'secret-echo' ? `sys.stdout.write(r['secrets']['token'])\nsys.stdout.flush()\nraise SystemExit(0)` : ''}
${mode === 'event-fragment' ? `sys.stderr.write('@har'); sys.stderr.flush(); sys.stderr.write('ness {"id":"n1","key":"'+r['key']+'","kind":"started","externalId":"✓"}\\r\\n'); sys.stderr.flush()` : ''}
${mode === 'event-conflict' ? `sys.stderr.write('@harness {"id":"n1","key":"'+r['key']+'","kind":"started"}\\n@harness {"id":"n1","key":"'+r['key']+'","kind":"sent"}\\n')` : ''}
${mode === 'event-tail' ? `sys.stderr.write('@harness {"id":"n1","key":"'+r['key']+'","kind":"started"}')` : ''}
${mode === 'event-bad-json' ? `sys.stderr.write('@harness {bad}\\n')` : ''}
${mode === 'event-secret' ? `sys.stderr.write('@harness {"id":"n1","key":"'+r['key']+'","kind":"started","externalId":"'+r['secrets']['token']+'"}\\n')` : ''}
reply={'protocol':1,'method':r['method'],'key':${mode === 'wrong-key' ? `'wrong'` : `r['key']`},'operation':r['operation']}
if r['method']=='preflight': reply.update(state=${mode === 'reason-array' ? "'unavailable',reason=['dependency']" : "'ready',checked=['runtime','config','connection']"})
elif r['method']=='execute': reply.update(state=${mode === 'state-array' ? "['pending']" : "'succeeded'"},output={'sum':r['input']['x']+r['input']['y']},artifacts=${mode === 'missing-artifact' ? '{}' : `{'receipt':str(r['input']['x']+r['input']['y'])}`})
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

export async function fixture(
  t: TestContext,
  runtime: 'python' | 'node',
  mode: FixtureMode = 'normal',
  options: {
    localOwner?: LocalOwnerPort | ((preview: AdapterPreview) => LocalOwnerPort);
    status?: boolean;
    access?: 'read' | 'write';
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `adapter-${runtime}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'package');
  const dataDir = path.join(root, 'profile');
  fs.mkdirSync(sourceDir, { recursive: true });
  const entry = runtime === 'python' ? 'sum.py' : 'sum.cjs';
  if (mode === 'import-helper') fs.writeFileSync(path.join(sourceDir, 'helper.py'), 'VALUE = 1\n');
  fs.writeFileSync(path.join(sourceDir, entry), source(runtime, mode));
  const declared = manifest(runtime, entry, mode === 'import-helper' ? ['helper.py'] : [], mode === 'timeout', options.status);
  if (options.access === 'write') {
    declared.operations[0].access = 'write';
    declared.operations[0].capability = 'generic.add';
  }
  fs.writeFileSync(path.join(sourceDir, 'adapter.json'), JSON.stringify(declared));
  const preview: AdapterPreview = await inspect(sourceDir, runtime === 'node' ? process.execPath : pythonPath(), dataDir);
  await install(preview);
  preview.workDirectory = path.join(dataDir, 'adapters', 'work', '4f44fbc2-f6c4-48b5-a605-bda2a89a4403');
  let serial = 0;
  const helperPath = fileURLToPath(new URL('../../../../app/native-bin/win32-x64/ProcessOwner.exe', import.meta.url));
  const generatedOwner =
    process.platform === 'win32' && fs.existsSync(helperPath)
      ? createLocalOwnerPort(dataDir, '4f44fbc2-f6c4-48b5-a605-bda2a89a4403', {
          exe: helperPath,
          sha256: createHash('sha256').update(fs.readFileSync(helperPath)).digest('hex'),
        })
      : undefined;
  const localOwner = typeof options.localOwner === 'function' ? options.localOwner(preview) : (options.localOwner ?? generatedOwner);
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
        localOwner,
      ),
  };
}
