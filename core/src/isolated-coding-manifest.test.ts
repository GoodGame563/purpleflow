import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import {
  canonicalManifestBytes,
  selectRuntimeArchiveEntries,
  verifyRuntime,
  verifyRuntimePackageAliasEvidence,
  verifyRuntimeBytes,
  type RuntimePackageAliasEvidence,
  type RuntimeManifest,
} from './isolated/runtime-manifest.js';

const h = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const signer = '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356';

function assertBootstrapSyntax(filename: string, source: string): void {
  const result = ts.transpileModule(source, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  });
  const errors = (result.diagnostics ?? []).filter((item) => item.category === ts.DiagnosticCategory.Error);
  assert.deepEqual(
    errors.map((item) => item.code),
    [],
    'bootstrap TypeScript source must parse cleanly',
  );
}

function exactBootstrapPython(): string {
  const filename = fileURLToPath(new URL('../scripts/bootstrap-isolated-runtime.ts', import.meta.url));
  const source = readFileSync(filename, 'utf8');
  assertBootstrapSyntax(filename, source);
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let template: ts.TemplateExpression | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'python' &&
      node.initializer &&
      ts.isTaggedTemplateExpression(node.initializer) &&
      ts.isPropertyAccessExpression(node.initializer.tag) &&
      node.initializer.tag.expression.getText(file) === 'String' &&
      node.initializer.tag.name.text === 'raw' &&
      ts.isTemplateExpression(node.initializer.template)
    ) {
      template = node.initializer.template;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  assert.ok(template, 'bootstrap Python template must be present in current source');

  const staticValue = (name: string): unknown => {
    let found: ts.Expression | undefined;
    const find = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
        found = node.initializer;
      }
      ts.forEachChild(node, find);
    };
    find(file);
    assert.ok(found, `expected static interpolation source ${name}`);
    if (ts.isStringLiteral(found) || ts.isNumericLiteral(found)) return found.text;
    if (ts.isArrayLiteralExpression(found)) {
      return found.elements.map((entry) => {
        assert.ok(ts.isStringLiteral(entry), `${name} must contain only string literals`);
        return entry.text;
      });
    }
    throw new Error(`unsupported bootstrap interpolation source: ${name}`);
  };

  const workerBytes = readFileSync(new URL('./isolated/worker.py', import.meta.url));
  const replacements: Record<string, unknown> = {
    NODE_VERSION: staticValue('NODE_VERSION'),
    PYTHON_PACKAGE_VERSION: staticValue('PYTHON_PACKAGE_VERSION'),
    NODE_ARCHIVE_SHA256: staticValue('NODE_ARCHIVE_SHA256'),
    TRUSTED_NODE_SIGNERS: staticValue('TRUSTED_NODE_SIGNERS'),
    UBUNTU_SIGNER: staticValue('UBUNTU_SIGNER'),
    nonce: 'cycle4-fd-mode-regression',
    sourceDigest: h(workerBytes),
  };
  let result = template.head.rawText ?? template.head.text;
  for (const span of template.templateSpans) {
    const expression = span.expression;
    assert.ok(ts.isCallExpression(expression) && expression.expression.getText(file) === 'JSON.stringify');
    const argument = expression.arguments[0];
    assert.ok(argument && ts.isIdentifier(argument));
    const name = argument.text;
    assert.ok(Object.hasOwn(replacements, name), `unexpected bootstrap interpolation ${name}`);
    result += JSON.stringify(replacements[name]) + (span.literal.rawText ?? span.literal.text);
  }
  return result;
}
function manifest(): RuntimeManifest {
  return {
    version: 1,
    platform: 'ubuntu-noble-x64',
    toolchain: 'node',
    packages: [{ name: 'node', version: '22.23.5', digest: h('node archive'), signer }],
    artifacts: [{ name: 'node-linux-x64.tar.xz', digest: h('archive') }],
    files: [
      { target: '/bin/node', sha256: h('node'), size: 1024, executable: true },
      { target: '/lib/x86_64-linux-gnu/libdl.so.2', sha256: h('libdl'), size: 512, executable: false },
      { target: '/lib/x86_64-linux-gnu/libstdc++.so.6', sha256: h('libstdc++'), size: 2048, executable: false },
      { target: '/lib/x86_64-linux-gnu/libm.so.6', sha256: h('libm'), size: 512, executable: false },
      { target: '/lib/x86_64-linux-gnu/libgcc_s.so.1', sha256: h('libgcc'), size: 512, executable: false },
      { target: '/lib/x86_64-linux-gnu/libpthread.so.0', sha256: h('libpthread'), size: 512, executable: false },
      { target: '/lib64/ld-linux-x86-64.so.2', sha256: h('loader'), size: 4096, executable: false },
      { target: '/lib/x86_64-linux-gnu/libc.so.6', sha256: h('libc'), size: 8192, executable: false },
    ],
    filterDigest: h('filter'),
    workerDigest: h('worker'),
  };
}
function encode(value: RuntimeManifest): Uint8Array {
  return canonicalManifestBytes(value);
}
function verify(value: unknown) {
  const bytes = encode(value as RuntimeManifest);
  const toolchain = (value as RuntimeManifest).toolchain;
  return verifyRuntime({ id: `${toolchain}-22-linux-x64`, digest: h(bytes) }, bytes);
}

test('accepts a canonical manifest only when its Ref covers exact bytes', () => {
  const result = verify(manifest());
  assert.equal(result.toolchain, 'node');
  assert.equal(result.packages[0]?.version, '22.23.5');
  assert.throws(() => verifyRuntime({ id: 'node-22-linux-x64', digest: h('other') }, encode(manifest())), /digest mismatch/);
  const malformed = encode(manifest());
  malformed[malformed.length - 2] ^= 1;
  assert.throws(() => verifyRuntime({ id: 'node-22-linux-x64', digest: h(encode(manifest())) }, malformed), /digest mismatch/);
});

test('rejects unknown signers, missing dependencies and Windows shims', () => {
  const wrongSigner = manifest();
  (wrongSigner.packages[0] as unknown as { signer: string }).signer = 'A'.repeat(40);
  assert.throws(() => verify(wrongSigner), /untrusted package signer/);

  const missing = manifest();
  (missing.files as unknown as Array<{ target: string }>).splice(1, 1);
  assert.throws(() => verify(missing), /runtime dependency missing/);

  const shim = manifest();
  (shim.files as unknown as Array<{ target: string }>)[0]!.target = '/bin/node.exe';
  assert.throws(() => verify(shim), /invalid runtime target/);
});

test('npm requires every shared Node ELF dependency from its canonical manifest', () => {
  const node = manifest();
  const npm: RuntimeManifest = {
    ...node,
    toolchain: 'npm',
    packages: [...node.packages, { name: 'npm', version: '10.9.9', digest: h('npm'), signer }],
    artifacts: [...node.artifacts, { name: 'npm-package.tar.xz', digest: h('npm archive') }],
    files: [...node.files, { target: '/npm/bin/npm-cli.js', sha256: h('npm cli'), size: 128, executable: false }],
  };

  assert.equal(verify(npm).toolchain, 'npm');

  const requiredByNode = new Set([
    '/bin/node',
    '/lib/x86_64-linux-gnu/libdl.so.2',
    '/lib/x86_64-linux-gnu/libstdc++.so.6',
    '/lib/x86_64-linux-gnu/libm.so.6',
    '/lib/x86_64-linux-gnu/libgcc_s.so.1',
    '/lib/x86_64-linux-gnu/libpthread.so.0',
    '/lib/x86_64-linux-gnu/libc.so.6',
    '/lib64/ld-linux-x86-64.so.2',
  ]);
  for (const target of requiredByNode) {
    const changed: RuntimeManifest = { ...npm, files: npm.files.filter((file) => file.target !== target) };
    assert.throws(() => verify(changed), new RegExp(`runtime dependency missing: ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
});

test('binds a cross-package Python alias witness to two signed artifacts and identical selected bytes', () => {
  const sourceDigest = h('signed stdlib archive');
  const targetDigest = h('signed minimal archive');
  const targetSha = h('selected target bytes');
  const aliasPath = 'usr/lib/python3.12/arbitrary_alias_name.py';
  const targetPath = 'usr/lib/python3.12/arbitrary_payload.py';
  const python: RuntimeManifest = {
    ...manifest(),
    toolchain: 'python',
    packages: [
      { name: 'libpython3.12-stdlib', version: '3.12.3-1ubuntu0.18', digest: sourceDigest, signer },
      { name: 'libpython3.12-minimal', version: '3.12.3-1ubuntu0.18', digest: targetDigest, signer },
    ],
    artifacts: [
      { name: 'libpython3.12-stdlib.deb', digest: sourceDigest },
      { name: 'libpython3.12-minimal.deb', digest: targetDigest },
    ],
    files: [
      { target: `/python/lib/python3.12/${aliasPath.slice('usr/lib/python3.12/'.length)}`, sha256: targetSha, size: 37, executable: false },
      {
        target: `/python/lib/python3.12/${targetPath.slice('usr/lib/python3.12/'.length)}`,
        sha256: targetSha,
        size: 37,
        executable: false,
      },
    ],
  };
  const evidence: RuntimePackageAliasEvidence = {
    source: {
      package: 'libpython3.12-stdlib',
      packageDigest: sourceDigest,
      architecture: 'amd64',
      path: aliasPath,
      linkText: 'arbitrary_payload.py',
    },
    target: {
      package: 'libpython3.12-minimal',
      packageDigest: targetDigest,
      architecture: 'amd64',
      path: targetPath,
      size: 37,
      sha256: targetSha,
    },
  };

  verifyRuntimePackageAliasEvidence(python, [evidence]);
  verifyRuntimePackageAliasEvidence({ ...python, packages: [...python.packages].reverse() }, [evidence]);

  const rejects = (change: (value: RuntimePackageAliasEvidence) => RuntimePackageAliasEvidence, message: RegExp) => {
    assert.throws(() => verifyRuntimePackageAliasEvidence(python, [change(evidence)]), message);
  };
  rejects((value) => ({ ...value, source: { ...value.source, architecture: 'arm64' } }), /invalid signed package alias identity/);
  rejects((value) => ({ ...value, target: { ...value.target, architecture: 'arm64' } }), /invalid signed package alias identity/);
  rejects((value) => ({ ...value, source: { ...value.source, linkText: '../outside.py' } }), /invalid signed package alias path/);
  rejects((value) => ({ ...value, source: { ...value.source, linkText: '/etc/passwd' } }), /invalid signed package alias path/);
  rejects((value) => ({ ...value, source: { ...value.source, linkText: 'nested/target.py' } }), /invalid signed package alias path/);
  rejects(
    (value) => ({ ...value, target: { ...value.target, path: 'usr/lib/python3.12/elsewhere/target.py' } }),
    /invalid signed package alias path/,
  );
  rejects(
    (value) => ({ ...value, target: { ...value.target, sha256: h('changed bytes') } }),
    /signed package alias bytes are absent or inconsistent/,
  );
  rejects(
    (value) => ({ ...value, target: { ...value.target, packageDigest: h('unregistered archive') } }),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, artifacts: [python.artifacts[0]!] }, [evidence]),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, artifacts: [python.artifacts[1]!] }, [evidence]),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, files: [python.files[0]!] }, [evidence]),
    /signed package alias bytes are absent or inconsistent/,
  );
  assert.throws(() => verifyRuntimePackageAliasEvidence(python, []), /unexpected number of signed package aliases/);
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, packages: [...python.packages, python.packages[1]!] }, [evidence]),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () =>
      verifyRuntimePackageAliasEvidence(
        {
          ...python,
          packages: python.packages.map((item) =>
            item.name === 'libpython3.12-minimal' ? { ...item, version: '3.12.3-1ubuntu0.19' } : item,
          ),
        },
        [evidence],
      ),
    /signed package alias artifacts are absent or ambiguous/,
  );
});

test('rejects traversal, duplicate targets and unselected npm payloads', () => {
  const traversal = manifest();
  (traversal.files as unknown as Array<{ target: string }>)[0]!.target = '/bin/../tmp/node';
  assert.throws(() => verify(traversal), /invalid runtime target|traversal/);

  const duplicate = manifest();
  (duplicate.files as unknown as Array<{ target: string; executable: boolean }>)[1]!.target = '/bin/node';
  (duplicate.files as unknown as Array<{ target: string; executable: boolean }>)[1]!.executable = true;
  assert.throws(() => verify(duplicate), /duplicate runtime target/);

  assert.throws(
    () =>
      selectRuntimeArchiveEntries(
        [
          { name: 'package/bin/node', type: 'file' },
          { name: 'package/etc/passwd', type: 'file' },
        ],
        new Set(['package/bin/node']),
      ),
    /unselected archive entry/,
  );
});

test('rejects symlink and hardlink archive entries before extraction', () => {
  const allowed = new Set(['package/bin/node']);
  assert.throws(() => selectRuntimeArchiveEntries([{ name: 'package/bin/node', type: 'symlink' }], allowed), /link or non-regular/);
  assert.throws(() => selectRuntimeArchiveEntries([{ name: 'package/bin/node', type: 'hardlink' }], allowed), /link or non-regular/);
});

test('rejects damaged archive and runtime file bytes against pinned digests', () => {
  const pinnedArchive = h('trusted archive');
  const pinnedFile = h('trusted node image');
  assert.throws(() => verifyRuntimeBytes(pinnedArchive, Buffer.from('damaged archive'), 'archive'), /digest mismatch/);
  assert.throws(() => verifyRuntimeBytes(pinnedFile, Buffer.from('damaged image'), 'file'), /digest mismatch/);
});

test('bootstrap package roots require pinned private Linux directories and reject writable ancestors', () => {
  const source = exactBootstrapPython();
  const probe = String.raw`
import ast, json, os, shutil, stat, sys, tempfile
source=json.load(sys.stdin)['source']
tree=ast.parse(source,filename='bootstrap-isolated-runtime.ts embedded Python')
names={'fail','verify_tree','same_stat_identity','same_directory_identity','open_flags','open_base_directory','verify_stage','pin_stage','register_apt','create_apt','verify_apt','check_stage_directory_tree','register_package_root','close_stage','open_package_root','check_package_directory','check_package_directory_tree','package_hardlink_count','ubuntu_package_directory','ubuntu_package_file','ubuntu_package_symlink','FDLease','close_owned','close_owned_many'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,(ast.FunctionDef,ast.ClassDef)) and node.name in names]
assert names=={node.name for node in body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}, names
assert 'PACKAGE_ROOT_MODES' not in source, 'obsolete unbound mode registry must not remain'
functions={node.name:node for node in tree.body if isinstance(node,ast.FunctionDef)}
python_bootstrap=functions['python_bootstrap']; boot_calls={node.func.id for node in ast.walk(python_bootstrap) if isinstance(node,ast.Call) and isinstance(node.func,ast.Name)}
assert {'pin_stage','create_apt','python_bootstrap_pinned','close_stage'}<=boot_calls, boot_calls
inner_calls={node.func.id for node in ast.walk(functions['python_bootstrap_pinned']) if isinstance(node,ast.Call) and isinstance(node.func,ast.Name)}
assert 'register_package_root' in inner_calls, inner_calls
tmp=tempfile.mkdtemp(prefix='harness-task1-cycle4-fd-',dir=os.path.expanduser('~'))
base=os.path.join(tmp,'base'); os.mkdir(base,0o700)
ns={'BASE':base,'PACKAGE_ROOTS':{}}
try:
 exec(compile(ast.Module(body=body,type_ignores=[]),'current-bootstrap-helpers.py','exec'),ns)
 passed=[]
 def rejected(label,action):
  try: action()
  except SystemExit: passed.append(label); return
  raise AssertionError(label+' was accepted')
 def fresh(label,stage_mode=0o700,root_mode=0o700,child_mode=None):
  stage=os.path.join(base,label); os.mkdir(stage,stage_mode)
  pinned=ns['pin_stage'](stage); ns['create_apt'](pinned)
  root_name='extract-test'; os.mkdir(os.path.join(stage,'apt',root_name),root_mode)
  root=os.path.join(stage,'apt',root_name)
  if child_mode is not None:
   child=os.path.join(root,'usr'); os.mkdir(child,child_mode); os.chmod(child,child_mode)
  package={'name':'test','digest':'a'*64,'rootMode':root_mode}
  ns['register_package_root'](pinned,package)
  return stage,pinned,root,package
 bad_stage=os.path.join(base,'bad-stage'); os.mkdir(bad_stage,0o755)
 rejected('stage-0755',lambda: ns['pin_stage'](bad_stage))
 runtime_root=os.path.join(tmp,'runtime-root'); os.mkdir(runtime_root,0o700)
 ns['verify_tree'](runtime_root,set()); os.chmod(runtime_root,0o755)
 rejected('runtime-root-0755',lambda: ns['verify_tree'](runtime_root,set()))
 apt_stage=os.path.join(base,'apt-mode'); os.mkdir(apt_stage,0o700); apt_pin=ns['pin_stage'](apt_stage); ns['create_apt'](apt_pin)
 os.chmod(os.path.join(apt_stage,'apt'),0o775)
 rejected('apt-0775',lambda: ns['verify_apt'](apt_pin)); ns['close_stage'](apt_pin)
 tree_stage=os.path.join(base,'stage-tree-mode'); os.mkdir(tree_stage,0o700); tree_pin=ns['pin_stage'](tree_stage); ns['create_apt'](tree_pin)
 unsafe=os.path.join(tree_stage,'apt','lists'); os.mkdir(unsafe,0o700); os.chmod(unsafe,0o777)
 rejected('stage-directory-tree-0777',lambda: ns['check_stage_directory_tree'](tree_pin)); ns['close_stage'](tree_pin)
 bad_archive_stage=os.path.join(base,'bad-archive-mode'); os.mkdir(bad_archive_stage,0o700); bad_archive_pin=ns['pin_stage'](bad_archive_stage); ns['create_apt'](bad_archive_pin)
 os.mkdir(os.path.join(bad_archive_stage,'apt','extract-test'),0o755)
 rejected('archive-root-mode-mismatch',lambda: ns['register_package_root'](bad_archive_pin,{'name':'test','digest':'c'*64,'rootMode':0o700}))
 ns['close_stage'](bad_archive_pin)
 outside=os.path.join(tmp,'outside-stage'); os.mkdir(outside,0o700)
 redirected=os.path.join(base,'redirected-stage'); os.symlink(outside,redirected)
 rejected('stage-symlink-redirect',lambda: ns['pin_stage'](redirected))
 def injected_stage_identity(label,field):
  stage=os.path.join(base,label); os.mkdir(stage,0o700)
  real_open=os.open; real_fstat=os.fstat; target=[None]
  class Changed:
   def __init__(self,value): self.value=value
   def __getattr__(self,name):
    if name==field: return getattr(self.value,name)+1
    return getattr(self.value,name)
  def tracked_open(path,*args,**kwargs):
   fd=real_open(path,*args,**kwargs)
   if path==label: target[0]=fd
   return fd
  def altered_fstat(fd): return Changed(real_fstat(fd)) if fd==target[0] else real_fstat(fd)
  os.open=tracked_open; os.fstat=altered_fstat
  try: rejected(label,lambda: ns['pin_stage'](stage))
  finally: os.open=real_open; os.fstat=real_fstat
 injected_stage_identity('stage-foreign-uid','st_uid')
 injected_stage_identity('stage-device-mismatch','st_dev')
 for mode in (0o777,0o775,0o757):
  label='nested-'+format(mode,'o'); stage=os.path.join(base,label); os.mkdir(stage,0o700)
  pinned=ns['pin_stage'](stage); ns['create_apt'](pinned)
  root=os.path.join(stage,'apt','extract-test'); os.mkdir(root,0o700)
  writable=os.path.join(root,'usr'); os.mkdir(writable,mode); os.chmod(writable,mode)
  rejected(label,lambda: ns['register_package_root'](pinned,{'name':'test','digest':'b'*64,'rootMode':0o700}))
  ns['close_stage'](pinned)
 stage,pinned,root,package=fresh('valid-root-755',0o700,0o755,0o755)
 ns['check_stage_directory_tree'](pinned); passed.append('stage-tree-valid-signed-root-0755')
 fd,info=ns['open_package_root'](root,0o755); os.close(fd)
 assert stat.S_IMODE(info.st_mode)==0o755
 passed.append('signed-root-0755-under-stage-0700')
 ns['close_stage'](pinned)
 stage,pinned,root,package=fresh('valid-root-700',0o700,0o700,0o700)
 ns['check_stage_directory_tree'](pinned); passed.append('stage-tree-valid-signed-root-0700')
 fd,info=ns['open_package_root'](root,0o700); os.close(fd)
 passed.append('signed-root-0700')
 ns['close_stage'](pinned)
 stage=os.path.join(base,'stage-swap'); os.mkdir(stage,0o700); pinned=ns['pin_stage'](stage)
 moved=stage+'-moved'; os.rename(stage,moved); os.mkdir(stage,0o700)
 rejected('stage-name-swap',lambda: ns['verify_stage'](pinned)); ns['close_stage'](pinned)
 stage,pinned,root,package=fresh('apt-swap')
 moved=os.path.join(stage,'apt-moved'); os.rename(os.path.join(stage,'apt'),moved); os.mkdir(os.path.join(stage,'apt'),0o755)
 rejected('apt-name-swap',lambda: ns['verify_apt'](pinned)); ns['close_stage'](pinned)
 stage,pinned,root,package=fresh('root-swap')
 moved=root+'-moved'; os.rename(root,moved); os.mkdir(root,0o700)
 rejected('package-root-name-swap',lambda: ns['open_package_root'](root)); ns['close_stage'](pinned)
 stage,pinned,root,package=fresh('walk-mode-change',child_mode=0o700)
 sub=os.path.join(root,'usr'); os.chmod(sub,0o777); os.mkdir(os.path.join(sub,'lib'),0o700)
 with open(os.path.join(sub,'lib','payload'),'xb') as f: f.write(b'canary')
 real_open=os.open; opened_payload=[]
 def tracked_open(path,*args,**kwargs):
  if path=='payload': opened_payload.append(path)
  return real_open(path,*args,**kwargs)
 os.open=tracked_open
 try: rejected('file-walk-0777',lambda: ns['ubuntu_package_file'](os.path.join(sub,'lib','payload'),root,0o700))
 finally: os.open=real_open
 assert opened_payload==[],opened_payload
 ns['close_stage'](pinned)
 stage,pinned,root,package=fresh('hardlink-scan')
 sub=os.path.join(root,'usr'); os.mkdir(sub,0o700); os.mkdir(os.path.join(sub,'lib'),0o700)
 first=os.path.join(sub,'lib','one'); second=os.path.join(sub,'lib','two')
 with open(first,'xb') as f: f.write(b'hardlink-canary')
 os.link(first,second)
 opened=ns['ubuntu_package_file'](first,root,0o700); root_fd,root_info=ns['open_package_root'](root)
 os.chmod(os.path.join(sub,'lib'),0o777)
 rejected('hardlink-scan-0777',lambda: ns['package_hardlink_count'](root_fd,root_info,opened[1]))
 os.close(opened[0]); os.close(root_fd); ns['close_stage'](pinned)
 print(json.dumps({'passed':passed,'uid':os.geteuid(),'platform':os.uname().sysname},sort_keys=True))
finally:
 shutil.rmtree(tmp)
`;
  const output = execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', probe], {
    encoding: 'utf8',
    input: Buffer.from(JSON.stringify({ source })),
    timeout: 15_000,
    windowsHide: true,
  });
  const result = JSON.parse(output) as { passed: string[]; uid: number; platform: string };
  assert.equal(result.platform, 'Linux');
  assert.equal(result.uid, 1000);
  assert.deepEqual(result.passed, [
    'stage-0755',
    'runtime-root-0755',
    'apt-0775',
    'stage-directory-tree-0777',
    'archive-root-mode-mismatch',
    'stage-symlink-redirect',
    'stage-foreign-uid',
    'stage-device-mismatch',
    'nested-777',
    'nested-775',
    'nested-757',
    'stage-tree-valid-signed-root-0755',
    'signed-root-0755-under-stage-0700',
    'stage-tree-valid-signed-root-0700',
    'signed-root-0700',
    'stage-name-swap',
    'apt-name-swap',
    'package-root-name-swap',
    'file-walk-0777',
    'hardlink-scan-0777',
  ]);
});

test('open_package_root owns its descriptor across validation failures and close_stage', () => {
  const source = exactBootstrapPython();
  const probe = String.raw`
import ast, json, os, shutil, stat, sys, tempfile
source=json.load(sys.stdin)['source']
tree=ast.parse(source,filename='bootstrap-isolated-runtime.ts embedded Python')
names={'fail','same_stat_identity','same_directory_identity','open_flags','open_base_directory','verify_stage','pin_stage','register_apt','create_apt','verify_apt','register_package_root','close_stage','open_package_root','check_package_directory','check_package_directory_tree','FDLease','close_owned','close_owned_many'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,(ast.FunctionDef,ast.ClassDef)) and node.name in names]
assert names=={node.name for node in body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}, names
tmp=tempfile.mkdtemp(prefix='harness-task1-cycle6-root-fd-',dir=os.path.expanduser('~'))
base=os.path.join(tmp,'base'); os.mkdir(base,0o700); ns={'BASE':base,'PACKAGE_ROOTS':{}}
def inventory():
 result={}
 for name in os.listdir('/proc/self/fd'):
  try:
   fd=int(name); info=os.fstat(fd); result[fd]=(info.st_dev,info.st_ino,stat.S_IFMT(info.st_mode))
  except (OSError,ValueError): pass
 return result
try:
 exec(compile(ast.Module(body=body,type_ignores=[]),'current-root-owner.py','exec'),ns)
 stage=os.path.join(base,'stage'); os.mkdir(stage,0o700); pinned=ns['pin_stage'](stage); ns['create_apt'](pinned)
 root=os.path.join(stage,'apt','extract-test'); os.mkdir(root,0o700)
 ns['register_package_root'](pinned,{'name':'test','digest':'a'*64,'rootMode':0o700})
 registered={pinned[key] for key in ('base_fd','stage_fd','apt_fd')}; stage_baseline=inventory(); cases=[]
 class InjectedBase(BaseException): pass
 failures=[('BaseException',InjectedBase()),('SystemExit',SystemExit('injected SystemExit')),('OSError',OSError('injected OSError'))]
 for label,fault in failures:
  for attempt in range(3):
   target=[None]; caught=[None]; real_open=os.open; real_fstat=os.fstat
   def tracked_open(path,*args,**kwargs):
    fd=real_open(path,*args,**kwargs)
    if path=='extract-test' and kwargs.get('dir_fd')==pinned['apt_fd']: target[0]=fd
    return fd
   def tracked_fstat(fd):
    if fd==target[0]: raise fault
    return real_fstat(fd)
   os.open=tracked_open; os.fstat=tracked_fstat
   try:
    try: ns['open_package_root'](root,0o700)
    except BaseException as error: caught[0]=error
   finally: os.open=real_open; os.fstat=real_fstat
   after_call=inventory()
   if caught[0] is not fault: raise AssertionError('injection did not fire at opened package-root fstat: '+label)
   if target[0] is None: raise AssertionError('injection did not observe the actual root open: '+label)
   cases.append({'label':label,'attempt':attempt+1,'targetFd':target[0],'targetIdentity':after_call.get(target[0]),'sameAsStageBaseline':stage_baseline==after_call,'openDescriptors':{fd:value for fd,value in after_call.items() if fd not in stage_baseline}})
 ns['close_stage'](pinned); after_stage_close=inventory(); expected_after_stage_close={fd:value for fd,value in stage_baseline.items() if fd not in registered}
 leaked=[fd for fd in after_stage_close if fd not in expected_after_stage_close]
 for fd in leaked: os.close(fd)
 stage=os.path.join(base,'success-stage'); os.mkdir(stage,0o700); pinned=ns['pin_stage'](stage); ns['create_apt'](pinned)
 root=os.path.join(stage,'apt','extract-test'); os.mkdir(root,0o700); ns['register_package_root'](pinned,{'name':'test','digest':'c'*64,'rootMode':0o700})
 success_baseline=inventory(); fd,info=ns['open_package_root'](root,0o700); live=inventory(); live_identity=live.get(fd); expected_identity=(info.st_dev,info.st_ino,stat.S_IFMT(info.st_mode)); os.close(fd); after_caller_close=inventory(); success_registered={pinned[key] for key in ('base_fd','stage_fd','apt_fd')}; ns['close_stage'](pinned); after_success_stage_close=inventory()
 print(json.dumps({'cases':cases,'afterStageClose':after_stage_close,'expectedAfterStageClose':expected_after_stage_close,'success':{'fd':fd,'liveIdentity':live_identity,'expectedIdentity':expected_identity,'fdWasLive':fd in live,'sameAfterCallerClose':after_caller_close==success_baseline,'afterStageClose':after_success_stage_close,'expectedAfterStageClose':{fd:value for fd,value in success_baseline.items() if fd not in success_registered}},'uid':os.geteuid(),'platform':os.uname().sysname},sort_keys=True))
finally:
 try:
  if 'pinned' in locals(): ns['close_stage'](pinned)
 finally: shutil.rmtree(tmp)
`;
  const output = execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', probe], {
    encoding: 'utf8',
    input: Buffer.from(JSON.stringify({ source })),
    timeout: 15_000,
    windowsHide: true,
  });
  const result = JSON.parse(output) as {
    cases: { label: string; attempt: number; sameAsStageBaseline: boolean; openDescriptors: Record<string, unknown> }[];
    afterStageClose: Record<string, unknown>;
    expectedAfterStageClose: Record<string, unknown>;
    success: {
      fdWasLive: boolean;
      liveIdentity: number[];
      expectedIdentity: number[];
      sameAfterCallerClose: boolean;
      afterStageClose: Record<string, unknown>;
      expectedAfterStageClose: Record<string, unknown>;
    };
    uid: number;
    platform: string;
  };
  assert.equal(result.platform, 'Linux');
  assert.equal(result.uid, 1000);
  assert.equal(result.cases.length, 9);
  for (const item of result.cases) {
    assert.equal(
      item.sameAsStageBaseline,
      true,
      `${item.label} attempt ${item.attempt} left descriptors open: ${JSON.stringify(item.openDescriptors)}`,
    );
  }
  assert.deepEqual(result.afterStageClose, result.expectedAfterStageClose, 'repeated root refusals survived close_stage');
  assert.equal(result.success.fdWasLive, true, 'successful root descriptor was not live at handoff');
  assert.deepEqual(result.success.liveIdentity, result.success.expectedIdentity);
  assert.equal(result.success.sameAfterCallerClose, true, 'caller close did not restore descriptor baseline');
  assert.deepEqual(result.success.afterStageClose, result.success.expectedAfterStageClose);
});

test('all package walkers retain opened descriptors across owner-allocation and close failures', () => {
  assert.throws(() => assertBootstrapSyntax('invalid-bootstrap.ts', 'const broken = ;'), /bootstrap TypeScript source must parse cleanly/);
  const source = exactBootstrapPython();
  const probe = String.raw`
import ast, errno, json, os, shutil, stat, sys, tempfile
source=json.load(sys.stdin)['source']; tree=ast.parse(source,filename='current bootstrap Python'); compile(tree,'current bootstrap Python','exec')
names={'fail','same_stat_identity','same_directory_identity','open_flags','open_base_directory','verify_stage','pin_stage','register_apt','create_apt','verify_apt','register_package_root','close_stage','open_package_root','check_package_directory','check_package_directory_tree','package_hardlink_count','ubuntu_package_directory','ubuntu_package_file','ubuntu_package_regular_file','ubuntu_package_symlink','FDLease','close_owned','close_owned_many'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,(ast.FunctionDef,ast.ClassDef)) and node.name in names]
assert names<={node.name for node in body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}, names-{node.name for node in body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}
ns={'BASE':'','PACKAGE_ROOTS':{}}; exec(compile(ast.Module(body=body,type_ignores=[]),'current-walker-regressions.py','exec'),ns)
def inventory():
 result={}
 for name in os.listdir('/proc/self/fd'):
  try:
   fd=int(name); info=os.fstat(fd); result[fd]=(info.st_dev,info.st_ino,stat.S_IFMT(info.st_mode))
  except (OSError,ValueError): pass
 return result
def fixture(kind):
 base=tempfile.mkdtemp(prefix='harness-cycle7-',dir=os.path.expanduser('~')); os.chmod(base,0o700); ns['BASE']=base
 stage=os.path.join(base,'stage'); os.mkdir(stage,0o700); initial=inventory(); pinned=ns['pin_stage'](stage); ns['create_apt'](pinned)
 root=os.path.join(stage,'apt','extract-own'); os.mkdir(root,0o700); parent=os.path.join(root,'parent'); os.mkdir(parent,0o700)
 leaf=os.path.join(parent,'leaf'); open(leaf,'xb').write(b'A'); link=os.path.join(parent,'link'); os.symlink('leaf',link)
 ns['register_package_root'](pinned,{'name':'own','digest':'a'*64,'rootMode':0o700})
 args={'ordinary':('ubuntu_package_file',(leaf,root,0o700),0),'strict':('ubuntu_package_regular_file',('parent/leaf',root,0o700),0),'directory':('ubuntu_package_directory',(parent,root),None),'symlink':('ubuntu_package_symlink',(link,root,0o700),1)}[kind]
 return base,initial,pinned,parent,args
cases=[]
for kind in ('ordinary','strict','directory','symlink'):
 base,initial,pinned,parent,(name,args,index)=fixture(kind); fn=ns[name]; baseline=inventory()
 # Successful controls transfer any result to the caller and restore the descriptor inventory.
 value=fn(*args)
 if index is not None: os.close(value[index])
 assert inventory()==baseline,(kind,'positive control leaked descriptors')
 first_hits=[]; root_opens=[]; first_held=None
 def first_allocation(frame,event,arg):
  if event=='call':
   if frame.f_code is ns['open_package_root'].__code__:
    root_opens.append(1)
   if frame.f_code is ns['FDLease'].__init__.__code__ and frame.f_back.f_code is fn.__code__:
    first_hits.append(('root_fd' in frame.f_back.f_locals,len(root_opens)))
    raise MemoryError('first direct root lease')
  return first_allocation
 try:
  sys.settrace(first_allocation)
  try: fn(*args)
  except MemoryError as error: first_held=(error,error.__traceback__)
 finally: sys.settrace(None)
 assert first_held is not None and str(first_held[0])=='first direct root lease',kind
 assert first_hits==[(False,0)] and root_opens==[],(kind,first_hits,root_opens)
 assert inventory()==baseline,(kind,'first allocation changed open descriptors')
 ns['close_stage'](pinned)
 assert inventory()==initial,(kind,'first allocation leaked after close_stage')
 shutil.rmtree(base); base,initial,pinned,parent,(name,args,index)=fixture(kind); fn=ns[name]; baseline=inventory()
 # Simulate failure constructing a subsequent lease after the root fd was returned.
 hits=[]; held=None
 def allocation_fault(frame,event,arg):
  if event=='call' and frame.f_code is ns['FDLease'].__init__.__code__ and frame.f_back.f_code is fn.__code__ and 'root_fd' in frame.f_back.f_locals:
   hits.append(frame.f_back.f_locals['root_fd']); raise MemoryError('simulated FDLease construction failure')
  return allocation_fault
 try:
  sys.settrace(allocation_fault)
  try: fn(*args)
  except MemoryError as error: held=(error,error.__traceback__)
 finally: sys.settrace(None)
 assert held is not None and hits,(kind,'constructor fault was not reached')
 after_allocation=inventory(); assert after_allocation==baseline,(kind,'constructor fault changed the live descriptor inventory',after_allocation,baseline)
 ns['close_stage'](pinned); after_stage=inventory()
 assert after_stage==initial,(kind,'constructor fault leaked descriptors',after_stage,initial)
 # Rebuild for a post-close error on the actual parent fd; retain the full traceback through cleanup.
 shutil.rmtree(base); base,initial,pinned,parent,(name,args,index)=fixture(kind); fn=ns[name]; baseline=inventory(); parent_ino=os.stat(parent).st_ino
 original_close=os.close; close_hits=[]; held=None
 def close_then_error(fd):
  info=os.fstat(fd); original_close(fd)
  if info.st_ino==parent_ino and not close_hits:
   close_hits.append((fd,info.st_dev,info.st_ino)); raise OSError(errno.EIO,'simulated post-close directory error')
 try:
  os.close=close_then_error
  try: fn(*args)
  except BaseException as error: held=(error,error.__traceback__)
 finally: os.close=original_close
 assert held is not None and close_hits and (held[0].errno==errno.EIO if isinstance(held[0],OSError) else isinstance(held[0],SystemExit) and isinstance(held[0].__context__,OSError) and held[0].__context__.errno==errno.EIO),(kind,'parent close fault not reached')
 after_failure=inventory(); assert after_failure==baseline,(kind,'retained close-error traceback leaked descriptors',after_failure,baseline)
 ns['close_stage'](pinned); after_stage=inventory()
 assert after_stage==initial,(kind,'close failure leaked descriptors',after_stage,initial)
 cases.append({'kind':kind,'constructorHit':hits,'constructorAfter':after_allocation,'closeHit':close_hits,'afterFailure':after_failure,'afterStageClose':after_stage,'tracebackRetained':held is not None})
 shutil.rmtree(base)
print(json.dumps({'platform':os.uname().sysname,'uid':os.geteuid(),'cases':cases},sort_keys=True))
`;
  const output = execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', probe], {
    encoding: 'utf8',
    input: Buffer.from(JSON.stringify({ source })),
    timeout: 15_000,
    windowsHide: true,
  });
  const result = JSON.parse(output) as { platform: string; uid: number; cases: { kind: string; tracebackRetained: boolean }[] };
  assert.equal(result.platform, 'Linux');
  assert.equal(result.uid, 1000);
  assert.deepEqual(
    result.cases.map((item) => item.kind),
    ['ordinary', 'strict', 'directory', 'symlink'],
  );
  assert.equal(
    result.cases.every((item) => item.tracebackRetained),
    true,
  );
});

test('archive indexing reaps its child and closes both pipes on parser failure', () => {
  const source = exactBootstrapPython();
  const probe = String.raw`
import ast, hashlib, json, os, shutil, stat, subprocess, sys, tarfile, tempfile, time
source=json.load(sys.stdin)['source']
tree=ast.parse(source,filename='bootstrap-isolated-runtime.ts embedded Python')
names={'fail','sha','archive_tree_index'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,ast.FunctionDef) and node.name in names]
assert names=={node.name for node in body if isinstance(node,ast.FunctionDef)}, names
ns={'MAX_TOTAL':1024*1024,'UBUNTU_SIGNER':'fixture-signer'}
exec(compile(ast.Module(body=body,type_ignores=[]),'current-archive-owner.py','exec'),ns)
def inventory():
 result={}
 for name in os.listdir('/proc/self/fd'):
  try:
   fd=int(name); info=os.fstat(fd); result[fd]=(info.st_dev,info.st_ino,stat.S_IFMT(info.st_mode))
  except (OSError,ValueError): pass
 return result
tmp=tempfile.mkdtemp(prefix='harness-task1-cycle6-pipes-',dir=os.path.expanduser('~')); archive=os.path.join(tmp,'synthetic.deb'); open(archive,'xb').write(b'fixture')
package={'name':'fixture','version':'1.0','digest':ns['sha'](archive),'signer':'fixture-signer','path':archive}; baseline=inventory(); children=[]; original_run=subprocess.run; original_popen=subprocess.Popen; original_tar_open=tarfile.open
class InjectedParserFailure(BaseException): pass
fault=InjectedParserFailure('injected tar parser exception')
def metadata_run(args,**kwargs):
 field=args[-1]
 return type('Completed',(),{'stdout':{'Package':'fixture\n','Version':'1.0\n','Architecture':'amd64\n'}[field]})()
def tracked_popen(args,**kwargs):
 child=original_popen([sys.executable,'-c','import os,time;os.write(1,b"not a tar archive");time.sleep(30)'],**kwargs); children.append(child); time.sleep(0.15)
 assert child.poll() is None,'synthetic child exited before parser fault'
 return child
def parser_failure(*args,**kwargs): raise fault
try:
 subprocess.run=metadata_run; subprocess.Popen=tracked_popen; tarfile.open=parser_failure
 try: ns['archive_tree_index'](package)
 except BaseException as error: caught=error
 else: raise AssertionError('injected archive parser failure was not propagated')
 child=children[0]; after=inventory()
 print(json.dumps({'exceptionType':type(caught).__name__,'sameException':caught is fault,'childPid':child.pid,'childReturnCode':child.returncode,'stdoutClosed':child.stdout.closed,'stderrClosed':child.stderr.closed,'fdBaselineRestored':baseline==after,'extraFds':{fd:value for fd,value in after.items() if fd not in baseline},'uid':os.geteuid(),'platform':os.uname().sysname},sort_keys=True))
finally:
 subprocess.run=original_run; subprocess.Popen=original_popen; tarfile.open=original_tar_open
 for child in children:
  if child.poll() is None: child.kill(); child.wait()
  child.stdout.close(); child.stderr.close()
 shutil.rmtree(tmp)
`;
  const output = execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', probe], {
    encoding: 'utf8',
    input: Buffer.from(JSON.stringify({ source })),
    timeout: 15_000,
    windowsHide: true,
  });
  const result = JSON.parse(output) as {
    exceptionType: string;
    sameException: boolean;
    childReturnCode: number | null;
    stdoutClosed: boolean;
    stderrClosed: boolean;
    fdBaselineRestored: boolean;
    extraFds: Record<string, unknown>;
    uid: number;
    platform: string;
  };
  assert.equal(result.platform, 'Linux');
  assert.equal(result.uid, 1000);
  assert.equal(result.exceptionType, 'InjectedParserFailure');
  assert.equal(result.sameException, true);
  assert.notEqual(result.childReturnCode, null, 'archive subprocess was not reaped');
  assert.equal(result.stdoutClosed, true);
  assert.equal(result.stderrClosed, true);
  assert.equal(result.fdBaselineRestored, true, JSON.stringify(result.extraFds));
});

test('FDLease close and release never close a descriptor after ownership has moved', () => {
  const source = exactBootstrapPython();
  const probe = String.raw`
import ast, json, os, shutil, tempfile
source=json.load(__import__('sys').stdin)['source']; tree=ast.parse(source)
names={'fail','FDLease'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,(ast.FunctionDef,ast.ClassDef)) and node.name in names]
assert names=={node.name for node in body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}
ns={}; exec(compile(ast.Module(body=body,type_ignores=[]),'current-FDLease-transfer.py','exec'),ns)
tmp=tempfile.mkdtemp(prefix='harness-task1-cycle6-fd-transfer-',dir=os.path.expanduser('~'))
try:
 first_path=os.path.join(tmp,'first'); second_path=os.path.join(tmp,'second')
 with open(first_path,'xb') as f:f.write(b'first')
 with open(second_path,'xb') as f:f.write(b'second')
 owner=ns['FDLease'](); first=owner.acquire(os.open(first_path,os.O_RDONLY)); first_info=os.fstat(first)
 owner.close(); assert owner.fd is None
 second=os.open(second_path,os.O_RDONLY); assert second==first,('descriptor number was not reused',first,second)
 second_info=os.fstat(second); owner.close(); after_idempotent=os.fstat(second)
 assert (second_info.st_dev,second_info.st_ino)==(after_idempotent.st_dev,after_idempotent.st_ino)
 owner2=ns['FDLease'](); moved=owner2.acquire(os.open(first_path,os.O_RDONLY)); released=owner2.release(); assert moved==released and owner2.fd is None
 owner2.close(); released_info=os.fstat(released); assert (released_info.st_dev,released_info.st_ino)==(first_info.st_dev,first_info.st_ino)
 os.close(released); os.close(second)
 print(json.dumps({'reusedDescriptor':first,'staleClosePreservedSentinel':True,'releaseTransferredExactlyOnce':True,'uid':os.geteuid(),'platform':os.uname().sysname},sort_keys=True))
finally: shutil.rmtree(tmp)
`;
  const output = execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', probe], {
    encoding: 'utf8',
    input: Buffer.from(JSON.stringify({ source })),
    timeout: 15_000,
    windowsHide: true,
  });
  const result = JSON.parse(output) as {
    reusedDescriptor: number;
    staleClosePreservedSentinel: boolean;
    releaseTransferredExactlyOnce: boolean;
    uid: number;
    platform: string;
  };
  assert.equal(result.platform, 'Linux');
  assert.equal(result.uid, 1000);
  assert.equal(result.staleClosePreservedSentinel, true);
  assert.equal(result.releaseTransferredExactlyOnce, true);
});

test('cross-package alias rejects target symlink segments before opening them and closes every fd', () => {
  const source = exactBootstrapPython();
  const probe = String.raw`
import ast, hashlib, json, os, posixpath, shutil, stat, sys, tempfile
payload_input=json.load(sys.stdin); source=payload_input['source']; candidate_root=payload_input['candidateRoot']
candidate_info=os.stat(candidate_root,follow_symlinks=False)
assert stat.S_ISDIR(candidate_info.st_mode) and candidate_info.st_uid==os.geteuid() and stat.S_IMODE(candidate_info.st_mode)==0o700,'read-only signed candidate root ownership/mode differs'
candidate_identity=(candidate_info.st_dev,candidate_info.st_ino,candidate_info.st_uid,stat.S_IMODE(candidate_info.st_mode))
tree=ast.parse(source,filename='bootstrap-isolated-runtime.ts embedded Python')
names={'fail','sha','same_stat_identity','same_directory_identity','open_flags','open_base_directory','verify_stage','pin_stage','register_apt','create_apt','verify_apt','check_stage_directory_tree','register_package_root','close_stage','open_package_root','check_package_directory','check_package_directory_tree','package_hardlink_count','ubuntu_package_directory','ubuntu_package_file','ubuntu_package_regular_file','ubuntu_package_symlink','archive_tree_index','add_file','add_opened_file','materialize_cross_package_alias','FDLease','close_owned','close_owned_many'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,(ast.FunctionDef,ast.ClassDef)) and node.name in names]
assert names=={node.name for node in body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}, names
tmp=tempfile.mkdtemp(prefix='harness-cycle5-alias-',dir=os.path.expanduser('~')); base=os.path.join(tmp,'base'); os.mkdir(base,0o700)
stdlib='libpython3.12-stdlib'; minimal='libpython3.12-minimal'; version='3.12.3-1ubuntu0.18'; signer='F6ECB3762474EDA9D21B7022871920D1991BC93C'
ns={'BASE':base,'PACKAGE_ROOTS':{},'PYTHON_VERSION':version,'UBUNTU_SIGNER':signer,'MAX_TOTAL':512*1024*1024}
try:
 exec(compile(ast.Module(body=body,type_ignores=[]),'current-bootstrap-alias-helpers.py','exec'),ns)
 stage=os.path.join(base,'stage'); os.mkdir(stage,0o700); pinned=ns['pin_stage'](stage); ns['create_apt'](pinned)
 source_package={'name':stdlib,'version':version,'path':os.path.join(candidate_root,'apt','debs','libpython3.12-stdlib_3.12.3-1ubuntu0.18_amd64.deb'),'digest':'25749b7d11d40a3ee0b0acb8d6def294e9cdf5910a11d10ddb9a0114bfeaa1f9','signer':signer}
 target_package={'name':minimal,'version':version,'path':os.path.join(candidate_root,'apt','debs','libpython3.12-minimal_3.12.3-1ubuntu0.18_amd64.deb'),'digest':'d79b8b27a0c92f47658ee72dd5c120063dba237c7d2e54c3748496ec867b17db','signer':signer}
 packages=[source_package,target_package]; members={stdlib:ns['archive_tree_index'](source_package),minimal:ns['archive_tree_index'](target_package)}
 aliases=[]
 for path,member in members[stdlib].items():
  if member.get('type')!='symlink' or not member.get('link') or '/' in member['link'] or member['link'] in ('.','..'): continue
  target_path=posixpath.join(posixpath.dirname(path),member['link'])
  if target_path not in members[stdlib] and members[minimal].get(target_path,{}).get('type')=='file': aliases.append((path,member,target_path,members[minimal][target_path]))
 assert len(aliases)==1,[(item[0],item[2]) for item in aliases]
 source_relative,source_member,target_relative,target_member=aliases[0]; alias_name=source_relative.rsplit('/',1)[1]; target_name=target_relative.rsplit('/',1)[1]
 roots={}
 for package in packages:
  root=os.path.join(stage,'apt','extract-'+package['name']); os.mkdir(root,package['rootMode'])
  roots[package['name']]=root; ns['register_package_root'](pinned,package)
 source=os.path.join(roots[stdlib],*source_relative.split('/')); os.makedirs(os.path.dirname(source),mode=0o755,exist_ok=True); os.chmod(os.path.dirname(source),0o755); os.symlink(source_member['link'],source)
 direct=os.path.join(roots[minimal],*target_relative.split('/')); os.makedirs(os.path.dirname(direct),mode=0o755,exist_ok=True); os.chmod(os.path.dirname(direct),0o755)
 candidate_target=os.path.join(candidate_root,'apt','extract-'+minimal,*target_relative.split('/'))
 with open(candidate_target,'rb') as src,open(direct,'xb') as dst: shutil.copyfileobj(src,dst)
 payload=open(direct,'rb').read(); digest=hashlib.sha256(payload).hexdigest()
 assert len(payload)==target_member['size'] and digest==target_member['sha256']
 output=os.path.join(tmp,'output'); os.mkdir(output,0o700); all_files=[]; evidence=[]
 original_open= os.open; original_stat=os.stat; original_readlink=os.readlink; original_root=ns['open_package_root']; original_add=ns['add_file']
 observations={'targetDirs':set(),'readlink':[],'stat':[],'open':[],'addFile':0,'copyBytes':0}
 def is_target_dir(fd):
  if not isinstance(fd,int): return False
  try:
   info=os.fstat(fd); return (info.st_dev,info.st_ino) in observations['targetDirs']
  except OSError: return False
 def tracked_root(path,*args,**kwargs):
  result=original_root(path,*args,**kwargs)
  if path==roots[minimal]:
   info=os.fstat(result[0]); observations['targetDirs'].add((info.st_dev,info.st_ino))
  return result
 def tracked_open(path,flags,*args,**kwargs):
  dirfd=kwargs.get('dir_fd')
  target=is_target_dir(dirfd)
  event={'name':path,'dirfd':dirfd} if target else None
  if event is not None: observations['open'].append(event)
  fd=original_open(path,flags,*args,**kwargs)
  if event is not None:
   info=os.fstat(fd); event.update({'fd':fd,'device':info.st_dev,'inode':info.st_ino,'kind':stat.S_IFMT(info.st_mode),'nlink':info.st_nlink,'size':info.st_size})
  if target and flags & getattr(os,'O_DIRECTORY',0):
   info=os.fstat(fd); observations['targetDirs'].add((info.st_dev,info.st_ino))
  return fd
 def tracked_stat(path,*args,**kwargs):
  target=is_target_dir(kwargs.get('dir_fd')); info=original_stat(path,*args,**kwargs)
  if target: observations['stat'].append({'name':path,'followSymlinks':kwargs.get('follow_symlinks',True),'device':info.st_dev,'inode':info.st_ino,'kind':stat.S_IFMT(info.st_mode),'nlink':info.st_nlink,'size':info.st_size})
  return info
 def tracked_readlink(path,*args,**kwargs):
  if is_target_dir(kwargs.get('dir_fd')): observations['readlink'].append(path)
  return original_readlink(path,*args,**kwargs)
 def tracked_add(opened,*args,**kwargs):
  observations['addFile']+=1
  before=os.path.getsize(args[0]) if args and os.path.exists(args[0]) else 0
  result=original_add(opened,*args,**kwargs)
  if args and os.path.exists(args[0]): observations['copyBytes']+=max(0,os.path.getsize(args[0])-before)
  return result
 ns['open_package_root']=tracked_root; ns['add_file']=tracked_add; os.open=tracked_open; os.stat=tracked_stat; os.readlink=tracked_readlink
 def reset():
  observations['targetDirs'].clear(); observations['readlink'].clear(); observations['stat'].clear(); observations['open'].clear(); observations['addFile']=0; observations['copyBytes']=0
 def fd_snapshot():
  result={}
  for name in os.listdir('/proc/self/fd'):
   try:
    fd=int(name); info=os.fstat(fd); result[fd]=(info.st_dev,info.st_ino,stat.S_IFMT(info.st_mode))
   except (OSError,ValueError): pass
  return result
 def run():
  reset(); before=fd_snapshot()
  accepted=False
  try:
   ok=ns['materialize_cross_package_alias'](source,alias_name,packages[0],roots[stdlib],output,packages,members,all_files,evidence)
   accepted=ok is True
  except SystemExit:
   pass
  after=fd_snapshot()
  result={k:(sorted(v) if isinstance(v,set) else list(v) if isinstance(v,list) else v) for k,v in observations.items()}
  result['accepted']=accepted; result['fdEqual']=before==after; result['leakedFds']={fd:after[fd] for fd in set(after)-set(before)}
  return result
 try:
  direct_result=run()
  assert direct_result['readlink']==[] and direct_result['addFile']==1 and direct_result['copyBytes']==len(payload),direct_result
  assert len(all_files)==1 and len(evidence)==1 and all_files[0]['sha256']==digest and all_files[0]['size']==len(payload)
  os.unlink(direct); os.mkdir(os.path.join(roots[minimal],'usr','lib','python3.12','real-dir'),0o755)
  with open(os.path.join(roots[minimal],'usr','lib','python3.12','real-dir',target_name),'xb') as f: f.write(payload)
  with open(direct,'xb') as f: f.write(payload)
  minimal_lib=os.path.join(roots[minimal],'usr','lib'); minimal_real_lib=os.path.join(roots[minimal],'usr','real-lib'); os.rename(minimal_lib,minimal_real_lib); os.symlink('real-lib',minimal_lib)
  # The same authentic archive index continues to declare the target as a regular file.
  os.unlink(os.path.join(output,'python','lib','python3.12',alias_name)); all_files.clear(); evidence.clear()
  parent_result=run()
  os.unlink(minimal_lib); os.rename(minimal_real_lib,minimal_lib)
  os.unlink(direct)
  os.symlink(os.path.join('real-dir',target_name),direct)
  leaf_result=run()
  os.unlink(direct); with_mode=os.path.join(roots[stdlib],'usr','lib'); source_mode_results=[]
  for mode in (0o775,0o777,0o757):
   os.chmod(with_mode,mode); item=run(); item['mode']=mode; source_mode_results.append(item); os.chmod(with_mode,0o755)
  final_candidate=os.stat(candidate_root,follow_symlinks=False); assert candidate_identity==(final_candidate.st_dev,final_candidate.st_ino,final_candidate.st_uid,stat.S_IMODE(final_candidate.st_mode))
  print(json.dumps({'direct':direct_result,'parent':parent_result,'leaf':leaf_result,'sourceModes':source_mode_results,'archiveProof':{'source':{'name':source_package['name'],'version':source_package['version'],'digest':source_package['digest'],'path':source_relative,'type':source_member['type'],'link':source_member['link']},'target':{'name':target_package['name'],'version':target_package['version'],'digest':target_package['digest'],'path':target_relative,'type':target_member['type'],'size':target_member['size'],'sha256':target_member['sha256']}},'candidateIdentity':candidate_identity,'platform':os.uname().sysname,'uid':os.geteuid()},sort_keys=True))
  leaked=set()
  for item in [direct_result,parent_result,leaf_result,*source_mode_results]: leaked.update(int(fd) for fd in item['leakedFds'])
  for fd in leaked:
   try: os.close(fd)
   except OSError: pass
 finally:
  os.open=original_open; os.stat=original_stat; os.readlink=original_readlink; ns['open_package_root']=original_root; ns['add_file']=original_add
  ns['close_stage'](pinned); shutil.rmtree(tmp)
finally:
 if os.path.exists(tmp):
  try: ns['close_stage'](pinned)
  except (NameError,OSError): pass
  shutil.rmtree(tmp)
`;
  const candidateRoot =
    '/home/radio/.local/share/purpleflow/harness/coding-runtimes/candidate-7f987286947b88bba852c481ecba8215b41274b0b5af0fa74b890c154bc639b8';
  const output = execFileSync('wsl.exe', ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', probe], {
    encoding: 'utf8',
    input: Buffer.from(JSON.stringify({ source, candidateRoot })),
    timeout: 15_000,
    windowsHide: true,
  });
  const result = JSON.parse(output) as { platform: string; uid: number };
  assert.equal(result.platform, 'Linux');
  assert.equal(result.uid, 1000);
  type AliasObservation = {
    accepted: boolean;
    fdEqual: boolean;
    readlink: string[];
    open: Array<{
      name: string;
      dirfd: number;
      fd?: number;
      device?: number;
      inode?: number;
      kind?: number;
      nlink?: number;
      size?: number;
    }>;
    stat: Array<{
      name: string;
      followSymlinks: boolean;
      device: number;
      inode: number;
      kind: number;
      nlink: number;
      size: number;
    }>;
    addFile: number;
  };
  const measured = result as unknown as {
    direct: AliasObservation;
    parent: AliasObservation;
    leaf: AliasObservation;
    sourceModes: Array<AliasObservation & { mode: number }>;
    archiveProof: {
      source: { name: string; version: string; digest: string; path: string; type: string; link: string };
      target: { name: string; version: string; digest: string; path: string; type: string; size: number; sha256: string };
    };
  };
  assert.equal(measured.direct.accepted, true);
  assert.equal(measured.direct.fdEqual, true);
  assert.deepEqual(measured.direct.readlink, []);
  assert.equal(measured.direct.addFile, 1);
  const targetOpen = measured.direct.open.find((item) => item.name === '_sysconfigdata__x86_64-linux-gnu.py');
  const targetStat = measured.direct.stat.find((item) => item.name === '_sysconfigdata__x86_64-linux-gnu.py');
  assert.ok(targetOpen);
  assert.ok(targetStat);
  assert.deepEqual(
    { device: targetOpen.device, inode: targetOpen.inode, kind: targetOpen.kind, nlink: targetOpen.nlink, size: targetOpen.size },
    { device: targetStat.device, inode: targetStat.inode, kind: 32768, nlink: 1, size: 49563 },
  );
  assert.equal(measured.parent.accepted, false);
  assert.deepEqual(measured.parent.readlink, [], JSON.stringify(measured.parent));
  assert.equal(
    measured.parent.stat.some((item) => item.name === 'lib' && item.kind === 40960),
    true,
  );
  assert.equal(
    measured.parent.open.some((item: { name: string }) => item.name === 'python3.12'),
    false,
  );
  assert.equal(measured.parent.addFile, 0);
  assert.equal(measured.leaf.accepted, false);
  assert.deepEqual(measured.leaf.readlink, []);
  assert.equal(
    measured.leaf.stat.some((item) => item.name === '_sysconfigdata__x86_64-linux-gnu.py' && item.kind === 40960),
    true,
  );
  assert.equal(
    measured.leaf.open.some((item) => item.name === 'arbitrary_regular_payload.py'),
    false,
  );
  assert.equal(measured.leaf.addFile, 0);
  assert.deepEqual(
    measured.sourceModes.map((item) => item.mode),
    [0o775, 0o777, 0o757],
  );
  assert.equal(
    measured.sourceModes.every((item) => !item.accepted && item.fdEqual),
    true,
  );
  assert.deepEqual(measured.archiveProof.source, {
    name: 'libpython3.12-stdlib',
    version: '3.12.3-1ubuntu0.18',
    digest: '25749b7d11d40a3ee0b0acb8d6def294e9cdf5910a11d10ddb9a0114bfeaa1f9',
    path: 'usr/lib/python3.12/_sysconfigdata__linux_x86_64-linux-gnu.py',
    type: 'symlink',
    link: '_sysconfigdata__x86_64-linux-gnu.py',
  });
  assert.deepEqual(measured.archiveProof.target, {
    name: 'libpython3.12-minimal',
    version: '3.12.3-1ubuntu0.18',
    digest: 'd79b8b27a0c92f47658ee72dd5c120063dba237c7d2e54c3748496ec867b17db',
    path: 'usr/lib/python3.12/_sysconfigdata__x86_64-linux-gnu.py',
    type: 'file',
    size: 49563,
    sha256: 'aa2e9808d2ffc0b74cbc74edd8eb252e010b267b45b97f850e422df8ec53fb81',
  });
});
