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

function exactBootstrapPython(): string {
  const filename = fileURLToPath(new URL('../scripts/bootstrap-isolated-runtime.ts', import.meta.url));
  const source = readFileSync(filename, 'utf8');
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
names={'fail','verify_tree','same_stat_identity','same_directory_identity','open_flags','open_base_directory','verify_stage','pin_stage','register_apt','create_apt','verify_apt','check_stage_directory_tree','register_package_root','close_stage','open_package_root','check_package_directory','check_package_directory_tree','package_hardlink_count','ubuntu_package_directory','ubuntu_package_file','ubuntu_package_symlink'}
body=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom)) or isinstance(node,ast.FunctionDef) and node.name in names]
assert names=={node.name for node in body if isinstance(node,ast.FunctionDef)}, names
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
