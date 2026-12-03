import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntime } from '../src/isolated/runtime-manifest.js';

const NODE_VERSION = '22.23.5';
const PYTHON_PACKAGE_VERSION = '3.12.3-1ubuntu0.18';
const NODE_ARCHIVE_SHA256 = 'cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8';
const TRUSTED_NODE_SIGNERS = [
  '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356',
  'DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7',
  'CC68F5A3106FF448322E48ED27F5E38D5B0A215F',
  '890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4',
  'C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C',
  '108F52B48DB57BB0CC439B2997B01419BD92F80A',
  '655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD',
  'A363A499291CBBC940DD62E41F10027AF002F8B0',
];
const UBUNTU_SIGNER = 'F6ECB3762474EDA9D21B7022871920D1991BC93C';

if (process.argv.length !== 4 || process.argv[2] !== '--profile') {
  throw new Error('usage: bootstrap-isolated-runtime.ts --profile node22-python312');
}
if (process.argv[3] !== 'node22-python312') {
  throw new Error('unsupported runtime profile');
}

const nonce = randomBytes(16).toString('hex');
const workerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/isolated/worker.py');
const sourceDigest = createHash('sha256')
  .update(await readFile(workerPath))
  .digest('hex');
const wslExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
const python = String.raw`
import ctypes, hashlib, json, os, pathlib, posixpath, re, shutil, stat, subprocess, sys, tarfile, tempfile, urllib.request

NODE_VERSION = ${JSON.stringify(NODE_VERSION)}
PYTHON_VERSION = ${JSON.stringify(PYTHON_PACKAGE_VERSION)}
NODE_SHA = ${JSON.stringify(NODE_ARCHIVE_SHA256)}
NODE_SIGNERS = set(${JSON.stringify(TRUSTED_NODE_SIGNERS)})
UBUNTU_SIGNER = ${JSON.stringify(UBUNTU_SIGNER)}
NONCE = ${JSON.stringify(nonce)}
WORKER_DIGEST = ${JSON.stringify(sourceDigest)}
BASE = os.path.join(os.path.expanduser('~'), '.local', 'share', 'purpleflow', 'harness', 'coding-runtimes')
MAX_NODE_ARCHIVE = 100 * 1024 * 1024
MAX_TOTAL = 512 * 1024 * 1024

def fail(message): raise SystemExit(message)
def ensure_private(path):
    try: os.mkdir(path, 0o700)
    except FileExistsError: pass
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        fail('runtime parent is not an owned 0700 directory')
def ensure_owned_parent(path):
    try: os.mkdir(path, 0o700)
    except FileExistsError: pass
    st=os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid!=os.getuid() or stat.S_IMODE(st.st_mode)&0o022:
        fail('runtime storage parent is not safely owned')
def sha(path):
    h=hashlib.sha256()
    with open(path,'rb') as f:
        while True:
            block=f.read(1024*1024)
            if not block: break
            h.update(block)
    return h.hexdigest()
def fetch(url, target, maximum):
    req=urllib.request.Request(url, headers={'User-Agent':'PurpleFlow-isolated-runtime-bootstrap/1'})
    with urllib.request.urlopen(req, timeout=60) as response, open(target,'xb') as out:
        total=0
        while True:
            block=response.read(1024*1024)
            if not block: break
            total+=len(block)
            if total>maximum: fail('download exceeds fixed artifact limit')
            out.write(block)
        out.flush(); os.fsync(out.fileno())
    os.chmod(target,0o600)
def run(args, cwd=None, env=None, capture=True):
    return subprocess.run(args,cwd=cwd,env=env,check=True,stdout=subprocess.PIPE if capture else None,stderr=subprocess.PIPE if capture else None,text=True)
def canonical(value): return (json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode()
def write_manifest(stage, toolchain, packages, artifacts, files):
    m={'version':1,'platform':'ubuntu-noble-x64','toolchain':toolchain,'packages':packages,'artifacts':artifacts,
       'files':sorted(files,key=lambda x:x['target']),'filterDigest':hashlib.sha256(b'harness-linux-runtime-filter-v10').hexdigest(),'workerDigest':WORKER_DIGEST}
    raw=canonical(m); name=os.path.join(stage,toolchain+'.manifest.json')
    with open(name,'xb') as f: f.write(raw); f.flush(); os.fsync(f.fileno())
    os.chmod(name,0o400)
    return hashlib.sha256(raw).hexdigest(),m
def verify_tree(root, expected):
    info=os.lstat(root)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)!=0o700: fail('runtime root ownership mismatch')
    actual=set()
    for parent,dirs,names in os.walk(root,followlinks=False):
        dirs.sort(); names.sort()
        for name in dirs:
            directory=os.path.join(parent,name); item=os.lstat(directory)
            if not stat.S_ISDIR(item.st_mode) or item.st_uid!=os.getuid() or stat.S_IMODE(item.st_mode)!=0o700: fail('unowned runtime directory')
        for name in names:
            file=os.path.join(parent,name); item=os.lstat(file)
            if not stat.S_ISREG(item.st_mode) or item.st_uid!=os.getuid() or item.st_nlink!=1: fail('unowned or linked runtime file')
            actual.add(os.path.relpath(file,root).replace(os.sep,'/'))
    if actual!=expected: fail('runtime contains an unselected or missing file')
def lock_tree(root):
    info=os.lstat(root)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid(): fail('runtime root is not privately owned')
    for parent,dirs,names in os.walk(root,topdown=True,followlinks=False):
        for name in dirs:
            directory=os.path.join(parent,name); item=os.lstat(directory)
            if not stat.S_ISDIR(item.st_mode) or item.st_uid!=os.getuid(): fail('runtime contains an unowned directory')
            os.chmod(directory,0o700)
    os.chmod(root,0o700)
def add_file(source, destination, target, executable, all_files, allow_owned_links=False):
    info=os.lstat(source)
    if not stat.S_ISREG(info.st_mode) or (info.st_nlink!=1 and not allow_owned_links): fail('runtime source is not an independent regular file: '+target)
    if len(all_files)>100000: fail('runtime file count limit exceeded')
    size=info.st_size
    if size<0: fail('invalid runtime file size: '+target)
    total=sum(item['size'] for item in all_files)+size
    if total>MAX_TOTAL: fail('runtime byte limit exceeded')
    os.makedirs(os.path.dirname(destination),mode=0o700,exist_ok=True)
    if os.path.lexists(destination):
        existing=os.lstat(destination)
        if not stat.S_ISREG(existing.st_mode) or existing.st_uid!=os.getuid() or existing.st_nlink!=1 or existing.st_size!=size or sha(destination)!=sha(source):
            fail('conflicting runtime destination: '+target)
        return
    with open(source,'rb') as src, open(destination,'xb') as dst: shutil.copyfileobj(src,dst,1024*1024); dst.flush(); os.fsync(dst.fileno())
    os.chmod(destination,0o500 if executable else 0o400)
    all_files.append({'target':target,'sha256':sha(destination),'size':size,'executable':executable})
def ubuntu_package_file(source, package_root):
    root=os.path.abspath(package_root)
    resolved=os.path.abspath(source)
    for _ in range(32):
        if os.path.commonpath([root,resolved])!=root: fail('Ubuntu package link escapes its signed package: '+os.path.relpath(source,root))
        info=os.lstat(resolved)
        if not stat.S_ISLNK(info.st_mode): break
        link=os.readlink(resolved)
        resolved=os.path.normpath(os.path.join(root,link.lstrip('/'))) if os.path.isabs(link) else os.path.normpath(os.path.join(os.path.dirname(resolved),link))
    else: fail('Ubuntu package link cycle')
    if not stat.S_ISREG(info.st_mode): fail('Ubuntu package entry is not a regular file')
    if info.st_nlink>1:
        count=0
        for parent,dirs,names in os.walk(root,followlinks=False):
            for name in names:
                candidate=os.path.join(parent,name)
                try: item=os.lstat(candidate)
                except OSError: continue
                if stat.S_ISREG(item.st_mode) and item.st_dev==info.st_dev and item.st_ino==info.st_ino: count+=1
        if count!=info.st_nlink: fail('Ubuntu package hardlink leaves its signed package')
    return resolved
def status_signer(result):
    fingerprints=[line.split()[2] for line in result.stdout.splitlines() if line.startswith('[GNUPG:] VALIDSIG ')]
    if len(fingerprints)!=1: fail('signature did not have one verified signing identity')
    return fingerprints[0]
def node_bootstrap(stage, python_components):
    base='https://nodejs.org/dist/v'+NODE_VERSION+'/'
    sig=os.path.join(stage,'SHASUMS256.txt.asc'); archive=os.path.join(stage,'node.tar.xz')
    keys=os.path.join(stage,'node-release-keys.kbx')
    fetch(base+'SHASUMS256.txt.asc',sig,1024*1024)
    # This project-maintained public keyring is used only as a certificate store;
    # trust comes from the independently pinned full signer fingerprints below.
    fetch('https://github.com/nodejs/release-keys/raw/refs/heads/main/gpg/pubring.kbx',keys,8*1024*1024)
    result=run(['/usr/bin/gpgv','--status-fd','1','--keyring',keys,sig])
    signer=status_signer(result)
    if signer not in NODE_SIGNERS: fail('Node release signature signer is not pinned: '+signer)
    signed_lines=open(sig,encoding='ascii').read().splitlines()
    try: body=signed_lines[signed_lines.index('')+1:signed_lines.index('-----BEGIN PGP SIGNATURE-----')]
    except ValueError: fail('Node signature is not a canonical clear-signed checksum list')
    line=next((x for x in body if x.rstrip().endswith('node-v'+NODE_VERSION+'-linux-x64.tar.xz')),None)
    if line is None or line.split()[0]!=NODE_SHA: fail('Node release checksum differs from pinned archive identity')
    fetch(base+'node-v'+NODE_VERSION+'-linux-x64.tar.xz',archive,MAX_NODE_ARCHIVE)
    if sha(archive)!=NODE_SHA: fail('Node archive digest mismatch')
    prefix='node-v'+NODE_VERSION+'-linux-x64/'
    selected={prefix+'bin/node':'/bin/node'}
    npm_prefix=prefix+'lib/node_modules/npm/'
    with tarfile.open(archive,'r:xz') as tar:
        members=tar.getmembers(); selected_members=[]; seen=set(); npm_version=None
        member_by_name={item.name:item for item in members}
        for item in members:
            name=item.name
            if name.startswith('/') or any(p in ('.','..') for p in name.split('/')): fail('Node archive path traversal')
            if item.isdir(): continue
            if name in seen: fail('duplicate Node archive entry')
            seen.add(name)
            if name in selected:
                if not item.isfile(): fail('Node ELF archive entry is not regular')
                selected_members.append((item,selected[name],True))
            elif name.startswith(npm_prefix):
                relative=name[len(npm_prefix):]
                if not relative: continue
                if relative.lower().endswith(('.exe','.dll','.cmd','.bat','.ps1')): continue
                if relative=='package.json':
                    member_stream=tar.extractfile(item)
                    if member_stream is None: fail('npm package identity is missing')
                    npm_version=json.load(member_stream).get('version')
                    if npm_version!='10.9.9': fail('bundled npm version differs from pinned release')
                if item.isfile(): source_item=item
                elif item.issym():
                    resolved=posixpath.normpath(posixpath.join(posixpath.dirname(name),item.linkname))
                    if not resolved.startswith(npm_prefix) or resolved.startswith('/') or any(p in ('.','..') for p in resolved.split('/')):
                        fail('npm archive link escapes the selected npm package')
                    source_item=member_by_name.get(resolved)
                    if source_item is None or not source_item.isfile(): fail('npm symlink target is not a regular selected package file')
                else: fail('npm archive contains hardlink or non-regular entry')
                selected_members.append((source_item,'/npm/'+relative,False))
        if prefix+'bin/node' not in seen or not any(t=='/npm/bin/npm-cli.js' for _,t,_ in selected_members): fail('Node or npm executable payload missing')
        files=[]
        root=os.path.join(stage,'node-root')
        for item,target,executable in selected_members:
            relative=target.lstrip('/')
            stream=tar.extractfile(item)
            if stream is None: fail('cannot read selected Node archive file')
            dest=os.path.join(root,relative)
            os.makedirs(os.path.dirname(dest),mode=0o700,exist_ok=True)
            with stream,open(dest,'xb') as out: shutil.copyfileobj(stream,out,1024*1024)
            os.chmod(dest,0o500 if executable else 0o400)
            files.append({'target':target,'sha256':sha(dest),'size':os.path.getsize(dest),'executable':executable})
    # The loader and libc are pinned Ubuntu files, copied as private read-only bytes.
    for source,target,package in python_components:
        add_file(source,os.path.join(root,target.lstrip('/')),target,False,files)
    dependency_packages={package['name']:package for _,_,package in python_components}
    package=[{'name':'node','version':NODE_VERSION,'digest':NODE_SHA,'signer':signer}]+[{'name':p['name'],'version':p['version'],'digest':p['digest'],'signer':p['signer']} for p in dependency_packages.values()]
    artifact=[{'name':'node-v'+NODE_VERSION+'-linux-x64.tar.xz','digest':NODE_SHA}]+[{'name':p['name']+'.deb','digest':p['digest']} for p in dependency_packages.values()]
    node_digest,node_manifest=write_manifest(stage,'node',package,artifact,[x for x in files if not x['target'].startswith('/npm/')])
    npm_package=package+[{'name':'npm','version':npm_version,'digest':NODE_SHA,'signer':signer}]
    npm_digest,npm_manifest=write_manifest(stage,'npm',npm_package,artifact,files)
    return {'node':{'digest':node_digest,'version':NODE_VERSION,'files':len(node_manifest['files'])},'npm':{'digest':npm_digest,'version':npm_version,'files':len(npm_manifest['files'])}}

def python_bootstrap(stage):
    apt=os.path.join(stage,'apt'); lists=os.path.join(apt,'lists'); cache=os.path.join(apt,'cache'); partial=os.path.join(lists,'partial')
    os.makedirs(partial,mode=0o700); os.mkdir(cache,0o700)
    source=os.path.join(apt,'sources.list')
    with open(source,'x',encoding='ascii') as f: f.write('deb https://archive.ubuntu.com/ubuntu noble main\n'+'deb https://archive.ubuntu.com/ubuntu noble-updates main\n'+'deb https://security.ubuntu.com/ubuntu noble-security main\n')
    status=os.path.join(apt,'status'); open(status,'x').close()
    opts=['-o','Dir::State::lists='+lists,'-o','Dir::State::status='+status,'-o','Dir::Etc::sourcelist='+source,'-o','Dir::Etc::sourceparts=-','-o','Dir::Cache='+cache,'-o','Acquire::Languages=none','-o','APT::Get::AllowUnauthenticated=false']
    run(['/usr/bin/apt-get',*opts,'update'])
    release_files=[os.path.join(lists,n) for n in os.listdir(lists) if n.endswith('_InRelease')]
    if len(release_files)<3: fail('Ubuntu signed release indexes were not acquired from all pinned suites')
    for release in release_files:
        verified=run(['/usr/bin/gpgv','--status-fd','1','--keyring','/usr/share/keyrings/ubuntu-archive-keyring.gpg',release])
        if status_signer(verified)!=UBUNTU_SIGNER: fail('Ubuntu archive signer differs from pinned fingerprint: '+status_signer(verified))
    candidates=['python3.12-minimal','libpython3.12-minimal','libpython3.12-stdlib','libc6','libexpat1','zlib1g','libssl3t64','libbz2-1.0','libcrypt1','libdb5.3t64','libffi8','liblzma5','libncursesw6','libreadline8t64','libsqlite3-0','libtinfo6','libstdc++6','libgcc-s1']
    packages=[]; debs=os.path.join(apt,'debs'); os.mkdir(debs,0o700)
    for name in candidates:
        version=PYTHON_VERSION if name in ('python3.12-minimal','libpython3.12-minimal','libpython3.12-stdlib') else None
        query=run(['/usr/bin/apt-cache',*opts,'show',name]).stdout
        stanzas=[x for x in re.split(r'(?=^Package: )',query,flags=re.M) if x.startswith('Package: '+name+'\n')]
        if not stanzas: fail('signed Ubuntu package missing: '+name)
        requested=PYTHON_VERSION if name in ('python3.12-minimal','libpython3.12-minimal','libpython3.12-stdlib') else None
        stanza=next((x for x in stanzas if re.search(r'^Version: (.+)$',x,re.M) and (requested is None or re.search(r'^Version: '+re.escape(requested)+r'$',x,re.M))),None)
        if stanza is None: fail('pinned Ubuntu package version missing: '+name+'; available='+','.join(re.findall(r'^Version: (.+)$',query,re.M)[:6]))
        found=re.search(r'^Version: (.+)$',stanza,re.M)
        if not found: fail('package version missing: '+name)
        ver=found.group(1)
        package_file=re.search(r'^Filename: (.+)$',stanza,re.M); package_sha=re.search(r'^SHA256: ([a-f0-9]{64})$',stanza,re.M)
        if not package_file or not package_sha: fail('signed package digest metadata missing: '+name)
        # apt-get download independently validates the selected package against the signed Packages index.
        run(['/usr/bin/apt-get',*opts,'download',name+'='+ver],cwd=debs)
        path=next((os.path.join(debs,p) for p in os.listdir(debs) if p.startswith(name+'_') and p.endswith('.deb')),None)
        if not path or sha(path)!=package_sha.group(1): fail('Ubuntu package hash mismatch: '+name)
        signer=UBUNTU_SIGNER
        packages.append({'name':name,'version':ver,'digest':package_sha.group(1),'signer':signer,'path':path})
    root=os.path.join(stage,'python-root'); os.mkdir(root,0o700)
    files=[]; python_aliases=[]
    for package in packages:
        extracted=os.path.join(apt,'extract-'+package['name']); os.mkdir(extracted,0o700)
        run(['/usr/bin/dpkg-deb','-x',package['path'],extracted])
        if package['name']=='python3.12-minimal':
            source=os.path.join(extracted,'usr/bin/python3.12'); add_file(source,os.path.join(root,'bin/python3'),'/bin/python3',True,files)
        if package['name'] in ('libpython3.12-stdlib','libpython3.12-minimal'):
            base=os.path.join(extracted,'usr/lib/python3.12')
            if not os.path.isdir(base): continue
            for parent,dirs,names in os.walk(base,followlinks=False):
                dirs.sort(); names.sort()
                for d in dirs:
                    full=os.path.join(parent,d)
                    if os.path.islink(full): fail('Python package has a linked directory')
                for name in names:
                    source=os.path.join(parent,name); rel=os.path.relpath(source,base)
                    if rel.lower().endswith(('.exe','.dll','.cmd','.bat','.ps1')): continue
                    if stat.S_ISLNK(os.lstat(source).st_mode):
                        if rel.startswith('config-'): continue
                        if rel in ('sitecustomize.py','usercustomize.py'): continue
                        python_aliases.append((rel,os.readlink(source)))
                        continue
                    source=ubuntu_package_file(source,extracted)
                    destination=os.path.join(root,'python','lib','python3.12',rel)
                    target='/python/lib/python3.12/'+rel
                    if os.path.exists(destination):
                        if sha(destination)!=sha(source): fail('conflicting Python package file: '+rel)
                        continue
                    add_file(source,destination,target,False,files,True)
        if package['name'] in ('libpython3.12-minimal','libc6','libexpat1','zlib1g','libssl3t64','libbz2-1.0','libcrypt1','libdb5.3t64','libffi8','liblzma5','libncursesw6','libreadline8t64','libsqlite3-0','libtinfo6','libstdc++6','libgcc-s1'):
            for parent,dirs,names in os.walk(extracted,followlinks=False):
                dirs.sort(); names.sort()
                for name in names:
                    source=os.path.join(parent,name); info=os.lstat(source)
                    if not (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)): continue
                    rel=os.path.relpath(source,extracted).replace(os.sep,'/')
                    if not (rel.startswith('lib/') or rel.startswith('usr/lib/x86_64-linux-gnu/')): continue
                    source=ubuntu_package_file(source,extracted)
                    target='/lib/'+rel[len('usr/lib/'):] if rel.startswith('usr/lib/x86_64-linux-gnu/') else '/'+rel
                    dest=os.path.join(root,target.lstrip('/'))
                    add_file(source,dest,target,False,files,True)
            aliases={'libstdc++6':'/lib/x86_64-linux-gnu/libstdc++.so.6','libgcc-s1':'/lib/x86_64-linux-gnu/libgcc_s.so.1'}
            if package['name'] in aliases:
                soname=aliases[package['name']].rsplit('/',1)[1]
                candidates_in_package=[]
                for parent,dirs,names in os.walk(extracted,followlinks=False):
                    for filename in names:
                        if filename==soname or filename.startswith(soname+'.'):
                            full=os.path.join(parent,filename)
                            if stat.S_ISREG(os.lstat(full).st_mode): candidates_in_package.append(full)
                if not candidates_in_package: fail('ELF dependency missing from Ubuntu package: '+package['name'])
                source=ubuntu_package_file(max(candidates_in_package,key=lambda p:os.stat(p).st_size),extracted)
                add_file(source,os.path.join(root,aliases[package['name']].lstrip('/')),aliases[package['name']],False,files,True)
    for rel,link in python_aliases:
        if os.path.isabs(link):
            if not link.startswith('/usr/lib/python3.12/'): fail('Python stdlib alias targets outside its registered root: '+rel+' -> '+link)
            resolved_rel=link[len('/usr/lib/python3.12/'):]
        else: resolved_rel=os.path.normpath(os.path.join(os.path.dirname(rel),link))
        if resolved_rel.startswith('../') or resolved_rel in ('.','..'): fail('Python stdlib alias escapes its registered root')
        source=os.path.join(root,'python','lib','python3.12',resolved_rel)
        if os.path.islink(source) or not os.path.isfile(source): fail('Python stdlib alias target is absent or not regular: '+rel)
        destination=os.path.join(root,'python','lib','python3.12',rel)
        add_file(source,destination,'/python/lib/python3.12/'+rel,False,files)
    # Drop duplicate paths only when byte identity agrees; conflicting package owners fail.
    by_target={}
    for item in files:
        prior=by_target.get(item['target'])
        if prior and prior!=item: fail('conflicting Ubuntu package file ownership: '+item['target'])
        by_target[item['target']]=item
    files=list(by_target.values())
    loader='/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2'
    loader_source=os.path.join(root,loader.lstrip('/'))
    if not os.path.isfile(loader_source): fail('Ubuntu ELF loader missing')
    add_file(loader_source,os.path.join(root,'lib64/ld-linux-x86-64.so.2'),'/lib64/ld-linux-x86-64.so.2',False,files)
    python_pkg=[{'name':p['name'],'version':p['version'],'digest':p['digest'],'signer':UBUNTU_SIGNER} for p in packages]
    artifact=[{'name':p['name']+'.deb','digest':p['digest']} for p in packages]
    digest_value,manifest=write_manifest(stage,'python',python_pkg,artifact,files)
    needed=[
        ('/lib/x86_64-linux-gnu/libdl.so.2','libc6'),
        ('/lib/x86_64-linux-gnu/libstdc++.so.6','libstdc++6'),
        ('/lib/x86_64-linux-gnu/libm.so.6','libc6'),
        ('/lib/x86_64-linux-gnu/libgcc_s.so.1','libgcc-s1'),
        ('/lib/x86_64-linux-gnu/libpthread.so.0','libc6'),
        ('/lib/x86_64-linux-gnu/libc.so.6','libc6'),
        ('/lib64/ld-linux-x86-64.so.2','libc6'),
    ]
    components=[]
    for target,package_name in needed:
        if not any(item['target']==target for item in files): fail('Node ELF dependency is missing from verified packages: '+target)
        package=next((p for p in packages if p['name']==package_name),None)
        if package is None: fail('Node ELF dependency package is not registered: '+package_name)
        components.append((os.path.join(root,target.lstrip('/')),target,package))
    return {'result':{'python':{'digest':digest_value,'version':PYTHON_VERSION,'files':len(files)}},'components':components,'manifest':manifest}

for parent in [os.path.join(os.path.expanduser('~'),'.local'),os.path.join(os.path.expanduser('~'),'.local','share'),os.path.join(os.path.expanduser('~'),'.local','share','purpleflow'),os.path.join(os.path.expanduser('~'),'.local','share','purpleflow','harness')]: ensure_owned_parent(parent)
ensure_private(BASE)
stage=tempfile.mkdtemp(prefix='.runtime-'+NONCE+'-',dir=BASE); os.chmod(stage,0o700)
try:
    python_result=python_bootstrap(stage)
    result=dict(python_result['result']); result.update(node_bootstrap(stage,python_result['components']))
    node_root=os.path.join(stage,'node-root'); python_root=os.path.join(stage,'python-root')
    lock_tree(node_root); lock_tree(python_root)
    # Verify every materialized byte again immediately before atomic activation.
    for label in ('node','npm','python'):
        with open(os.path.join(stage,label+'.manifest.json'),'rb') as f: raw=f.read()
        data=json.loads(raw)
        if canonical(data)!=raw: fail('runtime manifest was not canonical')
        for item in data['files']:
            runtime_root=os.path.join(stage,'python-root' if label=='python' else 'node-root')
            file=os.path.join(runtime_root,item['target'].lstrip('/'))
            parent=runtime_root
            root_info=os.lstat(parent)
            if not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid!=os.getuid() or stat.S_IMODE(root_info.st_mode)!=0o700: fail('runtime root ownership mismatch')
            parts=item['target'].lstrip('/').split('/')
            for part in parts[:-1]:
                parent=os.path.join(parent,part); info=os.lstat(parent)
                if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)!=0o700: fail('runtime directory ownership mismatch')
            info=os.lstat(file)
            expected_mode=0o500 if item['executable'] else 0o400
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_nlink!=1 or stat.S_IMODE(info.st_mode)!=expected_mode or info.st_size!=item['size'] or sha(file)!=item['sha256']: fail('runtime output ownership or digest mismatch: '+item['target'])
        data['_manifestDigest']=hashlib.sha256(raw).hexdigest()
        data['_binaryHashes']={key:next((f['sha256'] for f in data['files'] if f['target']==target),None) for key,target in [('node','/bin/node'),('python','/bin/python3'),('npmCli','/npm/bin/npm-cli.js')]}
        if label=='node': node_report=data
        if label=='npm': npm_report=data
        if label=='python': python_report=data
    verify_tree(node_root,set(f['target'].lstrip('/') for f in node_report['files']+npm_report['files']))
    verify_tree(python_root,set(f['target'].lstrip('/') for f in python_report['files']))
    runtime_id=hashlib.sha256((node_report['_manifestDigest']+npm_report['_manifestDigest']+python_report['_manifestDigest']).encode()).hexdigest()
    final=os.path.join(BASE,'candidate-'+runtime_id)
    libc=ctypes.CDLL(None,use_errno=True); renameat2=libc.renameat2
    renameat2.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
    if renameat2(-100,os.fsencode(stage),-100,os.fsencode(final),1)!=0:
        error=ctypes.get_errno(); fail('atomic private candidate preparation failed: '+os.strerror(error))
    report={'status':'prepared','runtimeId':runtime_id,'runtimes':result,'manifestDigests':{'node':node_report['_manifestDigest'],'npm':npm_report['_manifestDigest'],'python':python_report['_manifestDigest']},'binarySha256':{'node':node_report['_binaryHashes']['node'],'python':python_report['_binaryHashes']['python'],'npmCli':npm_report['_binaryHashes']['npmCli']},'artifacts':{label:[{'name':a['name'],'sha256':a['digest']} for a in data['artifacts']] for label,data in [('node',node_report),('npm',npm_report),('python',python_report)]},'packageProvenance':{label:[{'name':p['name'],'version':p['version'],'sha256':p['digest'],'signer':p['signer']} for p in data['packages']] for label,data in [('node',node_report),('npm',npm_report),('python',python_report)]}}
    print(json.dumps(report,sort_keys=True,separators=(',',':')))
except BaseException:
    # Preserve failed private staging for inspection; never recursively delete by pathname.
    raise
`;

const child = spawn(wslExe, ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', python], {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
  env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
});
const stdout: Buffer[] = [];
const stderr: Buffer[] = [];
child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
const code = await new Promise<number>((resolve, reject) => {
  child.once('error', reject);
  child.once('close', (value) => resolve(value ?? 1));
});
if (code !== 0) throw new Error(`isolated runtime bootstrap failed (${code}): ${Buffer.concat(stderr).toString('utf8').trim()}`);
const output = Buffer.concat(stdout).toString('utf8').trim();
const result = JSON.parse(output) as {
  status: string;
  runtimeId: string;
  runtimes: Record<string, { digest: string; version: string; files: number }>;
  manifestDigests: Record<string, string>;
  binarySha256: Record<string, string>;
  artifacts: Record<string, Array<{ name: string; sha256: string }>>;
  packageProvenance: Record<string, Array<{ name: string; version: string; sha256: string; signer: string }>>;
};
if (result.status !== 'prepared' || !result.runtimes.node || !result.runtimes.npm || !result.runtimes.python) {
  throw new Error('runtime bootstrap did not report all qualified manifests');
}
if (!result.binarySha256.node || !result.binarySha256.python || !result.binarySha256.npmCli)
  throw new Error('runtime executable identity report is incomplete');
if (!/^[a-f0-9]{64}$/.test(result.runtimeId)) throw new Error('runtime identity is malformed');
const manifestReader = String.raw`
import base64,json,os,re,stat,sys
runtime=sys.argv[1]
if not re.fullmatch('[a-f0-9]{64}',runtime): raise SystemExit('invalid runtime id')
root=os.path.join(os.path.expanduser('~'),'.local','share','purpleflow','harness','coding-runtimes','candidate-'+runtime)
info=os.lstat(root)
if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)&0o077: raise SystemExit('runtime directory ownership mismatch')
out={}
for name in ('node','npm','python'):
 path=os.path.join(root,name+'.manifest.json'); info=os.lstat(path)
 if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)&0o222: raise SystemExit('runtime manifest ownership mismatch')
 with open(path,'rb') as f: out[name]=base64.b64encode(f.read()).decode('ascii')
print(json.dumps(out,separators=(',',':')))
`;
const manifestRead = await new Promise<{ code: number; stdout: Buffer; stderr: Buffer }>((resolve, reject) => {
  const reader = spawn(
    wslExe,
    ['--distribution', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/python3', '-I', '-c', manifestReader, result.runtimeId],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    },
  );
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  reader.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  reader.stderr.on('data', (chunk: Buffer) => err.push(chunk));
  reader.once('error', reject);
  reader.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
});
if (manifestRead.code !== 0) throw new Error(`cannot verify private runtime manifests: ${manifestRead.stderr.toString('utf8').trim()}`);
const manifests = JSON.parse(manifestRead.stdout.toString('utf8')) as Record<string, string>;
for (const name of ['node', 'npm', 'python'] as const) {
  const bytes = Buffer.from(manifests[name] ?? '', 'base64');
  verifyRuntime({ id: `${name}-${result.runtimeId.slice(0, 16)}`, digest: result.manifestDigests[name]! }, bytes);
}
console.log(JSON.stringify(result));
