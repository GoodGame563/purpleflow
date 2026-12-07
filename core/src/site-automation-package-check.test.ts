import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileSiteTask } from './sites/automation-task-plan.js';
import { checkSitePackage, SitePackageError } from './sites/automation-package-check.js';

const schema = () => ({ type: 'object', properties: {}, required: [], additionalProperties: false });
const plan = () =>
  compileSiteTask({
    version: 1,
    projectId: 'project-a',
    automationId: 'site-a',
    briefRevision: 1,
    url: 'https://www.example.org/articles',
    goal: 'Collect and publish selected items',
    operations: [
      { id: 'collect', title: 'Collect', access: 'read' },
      { id: 'publish', title: 'Publish', access: 'write' },
    ],
  });
function script(id: string, access: 'read' | 'write') {
  const routes = [{ id: 'list', origin: 'https://api.example.org', path: '/items', method: 'GET', effect: 'read' }];
  const steps: unknown[] = [
    { kind: 'request', route: 'list', next: 1 },
    { kind: 'assert', check: 'ready', next: 2 },
  ];
  if (access === 'write') {
    routes.push({ id: 'send', origin: 'https://api.example.org', path: '/items', method: 'POST', effect: 'write' });
    steps.push({ kind: 'submit', route: 'send' });
  } else steps.push({ kind: 'done' });
  return { version: 1, operation: id, access, capability: access === 'read' ? 'site.read' : 'site.publish', routes, steps };
}
function fixture() {
  const compiled = plan();
  const manifest = {
    protocol: 1,
    id: 'site-control',
    version: '1.0.0',
    title: 'Local code candidate',
    runtime: 'node',
    entry: 'adapter.cjs',
    files: ['adapter.cjs', 'site-automation.json', 'sites/collect.json', 'sites/publish.json'],
    args: [],
    dependencies: [],
    secretNames: [],
    config: schema(),
    operations: compiled.input.operations.map((op) => ({
      id: op.id,
      title: op.title,
      access: op.access,
      capability: op.access === 'read' ? 'site.read' : 'site.publish',
      input: schema(),
      output: schema(),
      secrets: { preflight: [], execute: [], status: [] },
      timeoutMs: 1000,
      retry: { intervalMs: 1000, limit: 0 },
      status: false,
      events: [],
      idempotency: op.access === 'read' ? 'none' : 'key',
      cancelOperation: null,
      artifacts: [],
    })),
  };
  const descriptor = {
    version: 1,
    inputHash: compiled.inputHash,
    operations: compiled.input.operations.map((op) => ({ id: op.id, script: `sites/${op.id}.json` })),
  };
  const files: { path: string; bytes: Uint8Array }[] = [
    { path: 'adapter.json', bytes: Buffer.from(JSON.stringify(manifest)) },
    { path: 'site-automation.json', bytes: Buffer.from(JSON.stringify(descriptor)) },
    { path: 'source.test.cjs', bytes: Buffer.from('// Tests have not been executed by this semantic checker.\n') },
    { path: 'adapter.cjs', bytes: Buffer.from('// Entrypoint has not been executed by this semantic checker.\n') },
    ...compiled.input.operations.map((op) => ({
      path: `sites/${op.id}.json`,
      bytes: Buffer.from(JSON.stringify(script(op.id, op.access))),
    })),
  ];
  return { compiled, manifest, descriptor, files };
}
type Documents = {
  'adapter.json': ReturnType<typeof fixture>['manifest'];
  'site-automation.json': ReturnType<typeof fixture>['descriptor'];
  'sites/collect.json': ReturnType<typeof script>;
};
function edit<K extends keyof Documents>(
  files: { path: string; bytes: Uint8Array }[],
  name: K,
  transform: (value: Documents[K]) => unknown,
) {
  const target = files.find((file) => file.path === name)!;
  target.bytes = Buffer.from(JSON.stringify(transform(JSON.parse(Buffer.from(target.bytes).toString('utf8')) as Documents[K])));
}
const invalid = (error: unknown) =>
  error instanceof SitePackageError && error.code === 'INVALID_PACKAGE' && error.message === 'INVALID_PACKAGE';

test('a pinned read/write package yields only a code candidate with explicit proposed API bounds', () => {
  const f = fixture(),
    candidate = checkSitePackage(f.compiled.input, f.files);
  assert.equal(candidate.kind, 'site-code-candidate');
  assert.equal(candidate.inputHash, f.compiled.inputHash);
  assert.equal(candidate.directory, f.compiled.directory);
  assert.deepEqual(candidate.adapter, { id: 'site-control', version: '1.0.0' });
  assert.equal(candidate.proposedBounds.length, 3);
  assert.ok(candidate.proposedBounds.every((bound) => bound.origin === 'https://api.example.org'));
  assert.equal(candidate.proposedBounds.filter((bound) => bound.effect === 'write').length, 1);
  assert.ok(!('approved' in candidate) && !('ready' in candidate) && !('authorized' in candidate));
  assert.deepEqual(checkSitePackage(f.compiled.input, [...f.files].reverse()), candidate);
});
test('changed test/entry bytes change the bundle, while only changed bounds change the bounds hash', () => {
  const f = fixture(),
    before = checkSitePackage(f.compiled.input, f.files);
  for (const name of ['source.test.cjs', 'adapter.cjs']) {
    f.files.find((file) => file.path === name)!.bytes = Buffer.from(`// a changed ${name}\n`);
    const changed = checkSitePackage(f.compiled.input, f.files);
    assert.notEqual(changed.bundleHash, before.bundleHash);
    assert.equal(changed.boundsHash, before.boundsHash);
  }
  edit(f.files, 'sites/collect.json', (value) => ({
    ...value,
    routes: value.routes.map((route) => ({ ...route, path: '/changed' })),
  }));
  const changed = checkSitePackage(f.compiled.input, f.files);
  assert.notEqual(changed.bundleHash, before.bundleHash);
  assert.notEqual(changed.boundsHash, before.boundsHash);
});
test('the descriptor must bind the exact retained revision and canonical operation scripts', () => {
  const changes: ((v: Documents['site-automation.json']) => unknown)[] = [
    (v) => ({ ...v, inputHash: 'a'.repeat(64) }),
    (v) => ({ ...v, version: 2 }),
    (v) => ({ ...v, operations: [v.operations[0], v.operations[0]] }),
    (v) => ({ ...v, operations: [{ id: 'collect', script: 'sites/publish.json' }, v.operations[1]] }),
    (v) => ({ ...v, approved: true }),
  ];
  for (const change of changes) {
    const f = fixture();
    edit(f.files, 'site-automation.json', change);
    assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
  }
  const f = fixture(),
    next = compileSiteTask({ ...f.compiled.input, briefRevision: 2 });
  assert.throws(() => checkSitePackage(next.input, f.files), invalid);
});
test('manifest and script operation, access, capability, version and finite graph must agree', () => {
  const changes: ((files: ReturnType<typeof fixture>['files']) => void)[] = [
    (files) => edit(files, 'adapter.json', (v) => ({ ...v, version: 'unversioned' })),
    (files) => edit(files, 'adapter.json', (v) => ({ ...v, operations: v.operations.slice(1) })),
    (files) =>
      edit(files, 'adapter.json', (v) => ({
        ...v,
        operations: v.operations.map((op) => (op.id === 'publish' ? { ...op, capability: 'site.cancel' } : op)),
      })),
    (files) => edit(files, 'sites/collect.json', (v) => ({ ...v, operation: 'other' })),
    (files) => edit(files, 'sites/collect.json', (v) => ({ ...v, access: 'write', capability: 'site.publish' })),
    (files) => edit(files, 'sites/collect.json', (v) => ({ ...v, steps: [{ kind: 'request', route: 'list', next: 0 }] })),
  ];
  for (const change of changes) {
    const f = fixture();
    change(f.files);
    assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
  }
});
test('all fixed and declared files are required; metadata and scripts must remain in the installed manifest', () => {
  for (const name of ['adapter.json', 'source.test.cjs', 'site-automation.json', 'adapter.cjs', 'sites/collect.json']) {
    const f = fixture();
    assert.throws(
      () =>
        checkSitePackage(
          f.compiled.input,
          f.files.filter((file) => file.path !== name),
        ),
      invalid,
    );
  }
  for (const name of ['site-automation.json', 'sites/collect.json']) {
    const f = fixture();
    edit(f.files, 'adapter.json', (value) => ({ ...value, files: value.files.filter((file: string) => file !== name) }));
    assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
  }
});
test('duplicate JSON keys, invalid UTF-8, unsafe paths and ambiguous aliases are rejected', () => {
  for (const name of ['adapter.json', 'site-automation.json', 'sites/collect.json']) {
    const f = fixture();
    f.files.find((file) => file.path === name)!.bytes = Buffer.from([255]);
    assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
  }
  const f = fixture();
  f.files.find((file) => file.path === 'site-automation.json')!.bytes = Buffer.from(
    `{"version":1,"version":1,"inputHash":"${f.compiled.inputHash}","operations":[]}`,
  );
  assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
  const oversized = fixture();
  const metadata = oversized.files.find((file) => file.path === 'site-automation.json')!;
  metadata.bytes = Buffer.concat([metadata.bytes, Buffer.alloc(65_536, 32)]);
  assert.throws(() => checkSitePackage(oversized.compiled.input, oversized.files), invalid);
  for (const path of ['ADAPTER.JSON', '../escape.cjs', 'C:/escape.cjs', 'sites\\other.json', 'con.cjs', 'extra.cjs']) {
    const f = fixture();
    f.files.push({ path, bytes: Buffer.from('extra') });
    assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
  }
});
test('candidate projections retain no mutable source bytes and cannot acquire approval through caller mutation', () => {
  const f = fixture(),
    candidate = checkSitePackage(f.compiled.input, f.files),
    snapshot = JSON.stringify(candidate);
  for (const file of f.files) file.bytes.fill(0);
  assert.equal(JSON.stringify(candidate), snapshot);
  assert.ok(
    Object.isFrozen(candidate) &&
      Object.isFrozen(candidate.files) &&
      Object.isFrozen(candidate.adapter) &&
      Object.isFrozen(candidate.proposedBounds),
  );
  assert.ok(candidate.files.every(Object.isFrozen) && candidate.proposedBounds.every(Object.isFrozen));
  assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
});

test('portable file/directory prefixes and spelling are checked independently of insertion order', () => {
  const conflicts = [
    ['docs', 'docs/guide.txt'],
    ['Docs', 'docs/guide.txt'],
    ['Docs/a.txt', 'docs/b.txt'],
    ['docs/a.txt', 'docs/a.txt/child.txt'],
    ['docs/Sub/a.txt', 'docs/sub/b.txt'],
  ];
  const siblings = [
    ['docs/a.txt', 'docs/b.txt'],
    ['Docs/Sub/a.txt', 'Docs/Sub/b.txt', 'Docs/other.txt'],
  ];
  for (const [cases, rejected] of [
    [conflicts, true],
    [siblings, false],
  ] as const) {
    for (const paths of cases)
      for (const reverse of [false, true]) {
        const f = fixture();
        f.manifest.files.push(...paths);
        edit(f.files, 'adapter.json', () => f.manifest);
        f.files.push(...paths.map((path) => ({ path, bytes: Buffer.of(1) })));
        if (reverse) f.files.reverse();
        if (rejected) assert.throws(() => checkSitePackage(f.compiled.input, f.files), invalid);
        else assert.equal(checkSitePackage(f.compiled.input, f.files).kind, 'site-code-candidate');
      }
  }
});
