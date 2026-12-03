import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntime, verifyRuntimePackageAliasEvidence, type RuntimePackageAliasEvidence } from '../src/isolated/runtime-manifest.js';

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
PACKAGE_ROOTS = {}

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
def archive_tree_index(package):
    package_name=subprocess.run(['/usr/bin/dpkg-deb','-f',package['path'],'Package'],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True).stdout.strip()
    info=subprocess.run(['/usr/bin/dpkg-deb','-f',package['path'],'Version'],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True).stdout.strip()
    architecture=subprocess.run(['/usr/bin/dpkg-deb','-f',package['path'],'Architecture'],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True).stdout.strip()
    if package_name!=package['name'] or info!=package['version'] or architecture!='amd64' or sha(package['path'])!=package['digest'] or package['signer']!=UBUNTU_SIGNER: fail('verified Ubuntu archive metadata differs from signed package record: '+package['name'])
    process=subprocess.Popen(['/usr/bin/dpkg-deb','--fsys-tarfile',package['path']],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    try:
        entries={}; root_mode=None; seen=set(); selected_total=0; selected_prefix='usr/lib/python3.12/'
        with process.stdout,process.stderr:
            with tarfile.open(fileobj=process.stdout,mode='r|*') as archive:
                for member in archive:
                    raw=member.name
                    if raw.startswith('/') or '\\' in raw: fail('Ubuntu package contains an unsafe archive path')
                    while raw.startswith('./'): raw=raw[2:]
                    path=raw.rstrip('/')
                    if path in ('','.'): path='.'
                    components=[] if path=='.' else path.split('/')
                    if any(part in ('','.','..') for part in components): fail('Ubuntu package contains an unsafe archive path')
                    if path in seen: fail('Ubuntu package contains a duplicate archive path: '+path)
                    seen.add(path)
                    if path=='.': root_mode=stat.S_IMODE(member.mode); continue
                    if not path.startswith(selected_prefix) and not (package['name']=='python3.12-minimal' and path=='usr/bin/python3.12'): continue
                    if member.isdir(): entry={'type':'directory','mode':stat.S_IMODE(member.mode)}
                    elif member.issym(): entry={'type':'symlink','link':member.linkname,'mode':stat.S_IMODE(member.mode)}
                    elif member.isfile():
                        stream=archive.extractfile(member)
                        if stream is None: fail('Ubuntu package regular member has no byte stream: '+path)
                        digest=hashlib.sha256(); size=0
                        with stream:
                            for block in iter(lambda:stream.read(1024*1024),b''):
                                size+=len(block)
                                if size>MAX_TOTAL: fail('Ubuntu package selected member exceeds size limit')
                                digest.update(block)
                        if size!=member.size: fail('Ubuntu package member size differs from archive header: '+path)
                        selected_total+=size
                        if selected_total>MAX_TOTAL: fail('Ubuntu package selected namespace exceeds byte limit')
                        entry={'type':'file','mode':stat.S_IMODE(member.mode),'size':size,'sha256':digest.hexdigest()}
                    elif member.islnk(): entry={'type':'hardlink','link':member.linkname,'mode':stat.S_IMODE(member.mode)}
                    else: entry={'type':'other','mode':stat.S_IMODE(member.mode)}
                    entries[path]=entry
            stderr=process.stderr.read(); code=process.wait()
        if code!=0: fail('Ubuntu package archive stream failed: '+stderr.decode('utf-8','replace')[:400])
    except BaseException:
        try: process.kill()
        except BaseException: pass
        try: process.wait()
        except BaseException: pass
        for pipe in (process.stdout,process.stderr):
            if pipe is not None:
                try: pipe.close()
                except BaseException: pass
        raise
    if root_mode is None or root_mode not in (0o700,0o755): fail('Ubuntu package lacks a permitted signed extraction-root mode: '+package['name'])
    package['rootMode']=root_mode; package['architecture']=architecture
    return entries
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
def same_stat_identity(left, right):
    return (left.st_dev,left.st_ino,left.st_mode,left.st_uid,left.st_gid,left.st_nlink,left.st_size,left.st_mtime_ns,left.st_ctime_ns)==(right.st_dev,right.st_ino,right.st_mode,right.st_uid,right.st_gid,right.st_nlink,right.st_size,right.st_mtime_ns,right.st_ctime_ns)
def same_directory_identity(left, right):
    return stat.S_ISDIR(left.st_mode) and stat.S_ISDIR(right.st_mode) and (left.st_dev,left.st_ino,left.st_mode,left.st_uid,left.st_gid)==(right.st_dev,right.st_ino,right.st_mode,right.st_uid,right.st_gid)
def open_flags():
    if not hasattr(os,'O_NOFOLLOW') or not hasattr(os,'O_DIRECTORY'): fail('safe package descriptor traversal is unavailable')
    return os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW,os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW|os.O_DIRECTORY
class FDLease:
    def __init__(self): self.fd=None
    def acquire(self, fd):
        if self.fd is not None: fail('file descriptor lease is already occupied')
        self.fd=fd
        return fd
    def release(self):
        fd=self.fd
        if fd is None: fail('file descriptor lease is empty')
        self.fd=None
        return fd
    def close(self):
        fd=self.fd
        self.fd=None
        if fd is not None: os.close(fd)
def close_owned(owner):
    primary=sys.exc_info()[0] is not None
    try: owner.close()
    except BaseException:
        if not primary: raise
def close_owned_many(owners):
    primary=sys.exc_info()[0] is not None; first_error=None
    for owner in owners:
        try: owner.close()
        except BaseException as error:
            if first_error is None and not primary: first_error=error
    if first_error is not None: raise first_error
def open_base_directory():
    base=os.path.abspath(BASE)
    if not os.path.isabs(base) or base==os.sep: fail('private runtime BASE path is invalid')
    _,directory_flags=open_flags(); owner=FDLease(); owner.acquire(os.open('/',directory_flags))
    try:
        parts=[part for part in base.split(os.sep) if part]
        for index,component in enumerate(parts):
            item=os.stat(component,dir_fd=owner.fd,follow_symlinks=False)
            if not stat.S_ISDIR(item.st_mode) or item.st_uid not in (0,os.geteuid()) or stat.S_IMODE(item.st_mode)&0o022: fail('private runtime ancestor is unsafe')
            final=index==len(parts)-1
            if final and (item.st_uid!=os.geteuid() or stat.S_IMODE(item.st_mode)!=0o700): fail('private runtime BASE ownership mismatch')
            child=FDLease()
            try:
                child.acquire(os.open(component,directory_flags,dir_fd=owner.fd)); current=os.fstat(child.fd)
                if not same_stat_identity(item,current): fail('private runtime ancestor changed during validation')
                if final and (current.st_uid!=os.geteuid() or stat.S_IMODE(current.st_mode)!=0o700): fail('private runtime BASE identity mismatch')
                owner.close(); owner=child; child=None
            finally:
                if child is not None: close_owned(child)
        info=os.fstat(owner.fd); result=(owner.fd,info); owner.release(); return result
    except BaseException:
        close_owned(owner); raise
def verify_stage(stage):
    base_fd=stage['base_fd']; stage_fd=stage['stage_fd']
    base_info=os.fstat(base_fd); stage_info=os.fstat(stage_fd)
    if not same_directory_identity(stage['base_info'],base_info) or base_info.st_uid!=os.geteuid() or stat.S_IMODE(base_info.st_mode)!=0o700: fail('private runtime BASE identity changed')
    if not same_directory_identity(stage['stage_info'],stage_info) or stage_info.st_uid!=os.geteuid() or stat.S_IMODE(stage_info.st_mode)!=0o700 or stage_info.st_dev!=base_info.st_dev: fail('private stage identity changed')
    try: base_check_fd,base_check_info=open_base_directory()
    except BaseException: raise
    try:
        if not same_directory_identity(base_info,base_check_info): fail('private runtime BASE path was redirected')
    finally: os.close(base_check_fd)
    try: named=os.stat(stage['name'],dir_fd=base_fd,follow_symlinks=False)
    except OSError as error: fail('private stage name disappeared: '+str(error))
    if not same_directory_identity(stage_info,named) or named.st_uid!=os.geteuid() or stat.S_IMODE(named.st_mode)!=0o700: fail('private stage name no longer identifies its pinned directory')
    return stage_info
def pin_stage(stage_path):
    base=os.path.abspath(BASE); stage_path=os.path.abspath(stage_path)
    if os.path.dirname(stage_path)!=base: fail('private stage is not a direct child of BASE')
    name=os.path.basename(stage_path)
    if name in ('','.','..') or os.sep in name: fail('private stage name is invalid')
    base_fd=None; stage_fd=None
    try:
        base_fd,base_info=open_base_directory(); item=os.stat(name,dir_fd=base_fd,follow_symlinks=False)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid!=os.geteuid() or stat.S_IMODE(item.st_mode)!=0o700 or item.st_dev!=base_info.st_dev: fail('private stage must be an owned 0700 directory')
        _,directory_flags=open_flags(); stage_fd=os.open(name,directory_flags,dir_fd=base_fd); stage_info=os.fstat(stage_fd)
        if not same_stat_identity(item,stage_info): fail('private stage changed while pinning its descriptor')
        stage={'base_fd':base_fd,'base_info':base_info,'stage_fd':stage_fd,'stage_info':stage_info,'name':name,'path':stage_path,'apt_fd':None,'apt_info':None,'apt_mode':None}
        verify_stage(stage)
        base_fd=None; stage_fd=None
        return stage
    finally:
        if stage_fd is not None: os.close(stage_fd)
        if base_fd is not None: os.close(base_fd)
def register_apt(stage):
    verify_stage(stage)
    if stage['apt_fd'] is not None: fail('private stage apt directory is already registered')
    item=os.stat('apt',dir_fd=stage['stage_fd'],follow_symlinks=False)
    if not stat.S_ISDIR(item.st_mode) or item.st_uid!=os.geteuid() or item.st_dev!=stage['stage_info'].st_dev or stat.S_IMODE(item.st_mode)&0o022: fail('private stage apt directory is unsafe')
    _,directory_flags=open_flags(); apt_owner=FDLease()
    try:
        apt_owner.acquire(os.open('apt',directory_flags,dir_fd=stage['stage_fd'])); apt_info=os.fstat(apt_owner.fd)
        if not same_stat_identity(item,apt_info): fail('private stage apt directory changed while pinning its descriptor')
        stage['apt_fd']=apt_owner.release(); stage['apt_info']=apt_info; stage['apt_mode']=stat.S_IMODE(apt_info.st_mode)
        verify_apt(stage)
        return stage['apt_fd']
    finally: close_owned(apt_owner)
def create_apt(stage):
    verify_stage(stage); os.mkdir('apt',0o755,dir_fd=stage['stage_fd'])
    return register_apt(stage)
def verify_apt(stage):
    verify_stage(stage)
    if stage['apt_fd'] is None: fail('private stage apt directory is not registered')
    try: named=os.stat('apt',dir_fd=stage['stage_fd'],follow_symlinks=False)
    except OSError as error: fail('private stage apt directory disappeared: '+str(error))
    info=os.fstat(stage['apt_fd'])
    if not same_directory_identity(stage['apt_info'],info) or not same_directory_identity(info,named) or info.st_dev!=stage['stage_info'].st_dev or info.st_uid!=os.geteuid() or stat.S_IMODE(info.st_mode)&0o022: fail('private stage apt directory identity or mode changed')
    return info
def check_stage_directory_tree(stage):
    verify_stage(stage); _,directory_flags=open_flags(); initial=FDLease(); pending=[]; seen=set()
    try:
        initial.acquire(os.dup(stage['stage_fd'])); pending.append(initial); initial=None
        while pending:
            directory_owner=pending.pop(); directory_fd=directory_owner.fd
            try:
                info=os.fstat(directory_fd); key=(info.st_dev,info.st_ino)
                if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.geteuid() or info.st_dev!=stage['stage_info'].st_dev or stat.S_IMODE(info.st_mode)&0o022: fail('private stage contains an unsafe directory')
                if key in seen: fail('private stage contains a repeated directory identity')
                seen.add(key)
                for name in os.listdir(directory_fd):
                    item=os.stat(name,dir_fd=directory_fd,follow_symlinks=False)
                    if item.st_dev!=stage['stage_info'].st_dev: fail('private stage directory crosses a device boundary')
                    if stat.S_ISDIR(item.st_mode):
                        child_owner=FDLease()
                        try:
                            child_owner.acquire(os.open(name,directory_flags,dir_fd=directory_fd)); child_info=os.fstat(child_owner.fd)
                            if not same_stat_identity(item,child_info): fail('private stage directory changed during validation')
                            if child_info.st_uid!=os.geteuid() or stat.S_IMODE(child_info.st_mode)&0o022: fail('private stage contains an unsafe child directory')
                            pending.append(child_owner); child_owner=None
                        finally:
                            if child_owner is not None: close_owned(child_owner)
            finally: close_owned(directory_owner)
    finally:
        if initial is not None: close_owned(initial)
        close_owned_many(pending)
    verify_stage(stage)
    return len(seen)
def register_package_root(stage, package):
    verify_apt(stage)
    name='extract-'+package['name']; expected=package.get('rootMode')
    if not package['name'] or '/' in package['name'] or package['name'] in ('.','..') or not re.fullmatch('[a-f0-9]{64}',package.get('digest','')): fail('private package root identity is invalid')
    if expected not in (0o700,0o755): fail('private package root lacks a permitted signed archive mode')
    root_path=os.path.join(stage['path'],'apt',name)
    if root_path in PACKAGE_ROOTS: fail('private package root was already registered')
    item=os.stat(name,dir_fd=stage['apt_fd'],follow_symlinks=False); mode=stat.S_IMODE(item.st_mode)
    if not stat.S_ISDIR(item.st_mode) or item.st_uid!=os.geteuid() or item.st_dev!=stage['stage_info'].st_dev or mode not in (0o700,expected) or mode&0o022: fail('Ubuntu package root does not match its signed archive mode')
    _,directory_flags=open_flags(); root_owner=FDLease()
    try:
        root_owner.acquire(os.open(name,directory_flags,dir_fd=stage['apt_fd'])); root_info=os.fstat(root_owner.fd)
        if not same_stat_identity(item,root_info): fail('Ubuntu package root changed while pinning its descriptor')
        check_package_directory_tree(root_owner.fd,root_info)
    finally: close_owned(root_owner)
    PACKAGE_ROOTS[root_path]={'stage':stage,'name':name,'packageName':package['name'],'packageDigest':package['digest'],'rootMode':expected,'rootInfo':root_info}
    verify_apt(stage)
    return root_path
def close_stage(stage):
    for path,record in list(PACKAGE_ROOTS.items()):
        if record['stage'] is stage: del PACKAGE_ROOTS[path]
    primary=sys.exc_info()[0] is not None; first_error=None
    for key in ('apt_fd','stage_fd','base_fd'):
        fd=stage.get(key); stage[key]=None
        if fd is not None:
            try: os.close(fd)
            except BaseException as error:
                if first_error is None and not primary: first_error=error
    if first_error is not None: raise first_error
def open_package_root(package_root, expected_root_mode=None):
    root=os.fspath(package_root)
    if not os.path.isabs(root) or os.path.normpath(root)!=root: fail('Ubuntu package root path is not canonical')
    record=PACKAGE_ROOTS.get(root)
    if record is None: fail('Ubuntu package root is not registered to a pinned stage')
    stage=record['stage']; verify_apt(stage)
    expected_path=os.path.join(stage['path'],'apt',record['name'])
    if root!=expected_path: fail('Ubuntu package root is not the registered direct child of apt')
    if expected_root_mode is not None and record['rootMode']!=expected_root_mode: fail('Ubuntu package root archive mode mismatch')
    try: item=os.stat(record['name'],dir_fd=stage['apt_fd'],follow_symlinks=False)
    except OSError as error: fail('registered Ubuntu package root disappeared: '+str(error))
    mode=stat.S_IMODE(item.st_mode); expected=record['rootMode']
    if not stat.S_ISDIR(item.st_mode) or item.st_uid!=os.geteuid() or item.st_dev!=stage['stage_info'].st_dev or mode not in (0o700,expected) or expected not in (0o700,0o755) or mode&0o022 or not same_directory_identity(record['rootInfo'],item): fail('registered Ubuntu package root identity or mode changed')
    _,directory_flags=open_flags(); owner=FDLease()
    try:
        owner.acquire(os.open(record['name'],directory_flags,dir_fd=stage['apt_fd'])); current=os.fstat(owner.fd)
        if not same_stat_identity(item,current) or not same_directory_identity(record['rootInfo'],current): fail('registered Ubuntu package root changed during descriptor open')
        result=(owner.fd,current); owner.release(); return result
    finally: close_owned(owner)
def check_package_directory(fd, root_info):
    info=os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.geteuid() or info.st_gid!=root_info.st_gid or info.st_dev!=root_info.st_dev or stat.S_IMODE(info.st_mode)&0o022: fail('Ubuntu package path crosses an unverified or writable directory')
    return info
def check_package_directory_tree(root_fd, root_info):
    _,directory_flags=open_flags(); initial=FDLease(); pending=[]; seen=set()
    try:
        initial.acquire(os.dup(root_fd)); pending.append(initial); initial=None
        while pending:
            directory_owner=pending.pop(); directory_fd=directory_owner.fd
            try:
                info=check_package_directory(directory_fd,root_info); key=(info.st_dev,info.st_ino)
                if key in seen: fail('Ubuntu package contains a repeated directory identity')
                seen.add(key)
                for name in os.listdir(directory_fd):
                    item=os.stat(name,dir_fd=directory_fd,follow_symlinks=False)
                    if item.st_dev!=root_info.st_dev: fail('Ubuntu package path crosses a mount boundary')
                    if stat.S_ISDIR(item.st_mode):
                        child_owner=FDLease()
                        try:
                            child_owner.acquire(os.open(name,directory_flags,dir_fd=directory_fd)); child_info=os.fstat(child_owner.fd)
                            if not same_stat_identity(item,child_info): fail('Ubuntu package directory changed during private-tree validation')
                            check_package_directory(child_owner.fd,root_info)
                            pending.append(child_owner); child_owner=None
                        finally:
                            if child_owner is not None: close_owned(child_owner)
            finally: close_owned(directory_owner)
    finally:
        if initial is not None: close_owned(initial)
        close_owned_many(pending)
    return len(seen)
def package_hardlink_count(root_fd, root_info, target_info):
    _,directory_flags=open_flags(); initial=FDLease(); pending=[]; seen=set(); count=0
    try:
        initial.acquire(os.dup(root_fd)); pending.append(initial); initial=None
        while pending:
            directory_owner=pending.pop(); directory_fd=directory_owner.fd
            try:
                directory_info=check_package_directory(directory_fd,root_info); key=(directory_info.st_dev,directory_info.st_ino)
                if key in seen: fail('Ubuntu package contains a repeated directory identity')
                seen.add(key)
                for name in os.listdir(directory_fd):
                    item=os.stat(name,dir_fd=directory_fd,follow_symlinks=False)
                    if item.st_dev!=root_info.st_dev: fail('Ubuntu package path crosses a mount boundary')
                    if stat.S_ISDIR(item.st_mode):
                        child_owner=FDLease()
                        try:
                            child_owner.acquire(os.open(name,directory_flags,dir_fd=directory_fd)); child_info=os.fstat(child_owner.fd)
                            if not same_stat_identity(item,child_info): fail('Ubuntu package directory changed during ownership scan')
                            check_package_directory(child_owner.fd,root_info)
                            pending.append(child_owner); child_owner=None
                        finally:
                            if child_owner is not None: close_owned(child_owner)
                    elif stat.S_ISREG(item.st_mode) and (item.st_dev,item.st_ino)==(target_info.st_dev,target_info.st_ino): count+=1
            finally: close_owned(directory_owner)
    finally:
        if initial is not None: close_owned(initial)
        close_owned_many(pending)
    return count
def ubuntu_package_directory(source, package_root):
    root=os.path.abspath(package_root); path=os.fspath(source); boundary=root.rstrip(os.sep)+os.sep
    if not os.path.isabs(path) or not path.startswith(boundary): fail('Ubuntu package directory is outside its signed package')
    relative=path[len(boundary):]; parts=relative.split(os.sep)
    if not relative or any(part in ('','.','..') for part in parts): fail('Ubuntu package directory contains an unsafe path component')
    root_owner=None; stack=[]
    try:
        _,directory_flags=open_flags(); root_owner=FDLease(); root_fd,root_info=open_package_root(root); root_owner.acquire(root_fd)
        stack=[root_owner]; root_owner=None
        for component in parts:
            try: item=os.stat(component,dir_fd=stack[-1].fd,follow_symlinks=False)
            except FileNotFoundError: return False
            if not stat.S_ISDIR(item.st_mode) or item.st_dev!=root_info.st_dev: fail('Ubuntu package directory is linked or crosses a mount boundary')
            child_owner=FDLease()
            try:
                child_owner.acquire(os.open(component,directory_flags,dir_fd=stack[-1].fd)); child_info=os.fstat(child_owner.fd)
                if not same_stat_identity(item,child_info): fail('Ubuntu package directory changed during validation')
                check_package_directory(child_owner.fd,root_info)
                stack.append(child_owner); child_owner=None
            finally:
                if child_owner is not None: close_owned(child_owner)
        return True
    except OSError as error:
        fail('Ubuntu package directory validation failed: '+str(error))
    finally:
        close_owned_many(reversed(stack))
        if root_owner is not None: close_owned(root_owner)
def ubuntu_package_symlink(source, package_root, expected_root_mode):
    root=os.path.abspath(package_root); path=os.fspath(source); boundary=root.rstrip(os.sep)+os.sep
    if not os.path.isabs(path) or not path.startswith(boundary): fail('Ubuntu package link is outside its signed package')
    relative=path[len(boundary):]; parts=relative.split(os.sep)
    if not relative or any(part in ('','.','..') for part in parts): fail('Ubuntu package link has an unsafe path')
    root_owner=FDLease(); duplicate_owner=None; stack=[]
    try:
        try:
            _,directory_flags=open_flags(); root_fd,root_info=open_package_root(root,expected_root_mode); root_owner.acquire(root_fd); stack.append(root_owner); root_owner=None
            for component in parts[:-1]:
                item=os.stat(component,dir_fd=stack[-1].fd,follow_symlinks=False)
                if not stat.S_ISDIR(item.st_mode) or item.st_dev!=root_info.st_dev: fail('Ubuntu package link parent is not a regular directory')
                child_owner=FDLease()
                try:
                    child_owner.acquire(os.open(component,directory_flags,dir_fd=stack[-1].fd)); child_info=os.fstat(child_owner.fd)
                    if not same_stat_identity(item,child_info): fail('Ubuntu package link parent changed during validation')
                    check_package_directory(child_owner.fd,root_info)
                    stack.append(child_owner); child_owner=None
                finally:
                    if child_owner is not None: close_owned(child_owner)
            name=parts[-1]; item=os.stat(name,dir_fd=stack[-1].fd,follow_symlinks=False)
            if not stat.S_ISLNK(item.st_mode) or item.st_dev!=root_info.st_dev: fail('Ubuntu package alias source is not a package symlink')
            link=os.readlink(name,dir_fd=stack[-1].fd); after=os.stat(name,dir_fd=stack[-1].fd,follow_symlinks=False)
            if not same_stat_identity(item,after): fail('Ubuntu package alias changed during validation')
            duplicate_owner=FDLease(); duplicate_owner.acquire(os.dup(stack[-1].fd)); result=(link,duplicate_owner.fd,name,item)
        except OSError as error:
            fail('Ubuntu package symlink validation failed: '+str(error))
        finally:
            try:
                close_owned_many(reversed(stack))
            finally:
                if root_owner is not None: close_owned(root_owner)
        duplicate_owner.release()
        return result
    finally:
        if duplicate_owner is not None: close_owned(duplicate_owner)

def ubuntu_package_file(source, package_root, expected_root_mode):
    root=os.path.abspath(package_root); path=os.fspath(source)
    boundary=root.rstrip(os.sep)+os.sep
    if not os.path.isabs(path) or not path.startswith(boundary): fail('Ubuntu package path is outside its signed package')
    relative=path[len(boundary):]; source_parts=relative.split(os.sep)
    if not relative or any(part in ('','.','..') for part in source_parts): fail('Ubuntu package source contains an unsafe path component')
    root_owner=None; result_owner=None; stack=[]; logical=[]
    try:
        try:
            _,directory_flags=open_flags(); file_flags,_=open_flags(); root_owner=FDLease(); root_fd,root_info=open_package_root(root,expected_root_mode); root_owner.acquire(root_fd)
            stack=[root_owner]; root_owner=None; pending=list(reversed(source_parts)); seen=set(); links=0
            while pending:
                component=pending.pop()
                if component in ('','.'): continue
                if component=='..':
                    if len(stack)==1: fail('Ubuntu package link escapes its signed package')
                    close_owned(stack.pop()); logical.pop(); continue
                parent_fd=stack[-1].fd
                item=os.stat(component,dir_fd=parent_fd,follow_symlinks=False)
                if item.st_dev!=root_info.st_dev: fail('Ubuntu package path crosses a mount boundary')
                if stat.S_ISLNK(item.st_mode):
                    links+=1
                    if links>32: fail('Ubuntu package link depth exceeded')
                    state=(item.st_dev,item.st_ino,tuple((os.fstat(owner.fd).st_dev,os.fstat(owner.fd).st_ino) for owner in stack),tuple(pending))
                    if state in seen: fail('Ubuntu package link cycle')
                    seen.add(state); link=os.readlink(component,dir_fd=parent_fd); after=os.stat(component,dir_fd=parent_fd,follow_symlinks=False)
                    if not same_stat_identity(item,after): fail('Ubuntu package link changed during resolution')
                    if os.path.isabs(link):
                        while len(stack)>1: close_owned(stack.pop()); logical.pop()
                        target_parts=link.split('/')[1:]
                    else: target_parts=link.split('/')
                    pending.extend(reversed(target_parts)); continue
                if pending:
                    if not stat.S_ISDIR(item.st_mode): fail('Ubuntu package intermediate path is not a directory')
                    child_owner=FDLease()
                    try:
                        child_owner.acquire(os.open(component,directory_flags,dir_fd=parent_fd)); child_info=os.fstat(child_owner.fd)
                        if not same_stat_identity(item,child_info): fail('Ubuntu package directory changed during resolution')
                        check_package_directory(child_owner.fd,root_info)
                        stack.append(child_owner); child_owner=None; logical.append(component)
                    finally:
                        if child_owner is not None: close_owned(child_owner)
                    continue
                if not stat.S_ISREG(item.st_mode): fail('Ubuntu package entry is not a regular file')
                result_owner=FDLease(); result_owner.acquire(os.open(component,file_flags,dir_fd=parent_fd)); result_info=os.fstat(result_owner.fd)
                if not same_stat_identity(item,result_info) or result_info.st_uid!=os.getuid(): fail('Ubuntu package file changed during resolution')
                if result_info.st_nlink>1 and package_hardlink_count(stack[0].fd,root_info,result_info)!=result_info.st_nlink: fail('Ubuntu package hardlink leaves its signed package')
                result=(result_owner.fd,result_info,result_info.st_nlink>1,'/'.join(logical+[component]))
                break
            else:
                fail('Ubuntu package link does not resolve to a file')
        except OSError as error:
            fail('Ubuntu package descriptor traversal failed: '+str(error))
        finally:
            try:
                close_owned_many(reversed(stack))
            finally:
                if root_owner is not None: close_owned(root_owner)
        result_owner.release()
        return result
    finally:
        if result_owner is not None: close_owned(result_owner)

def ubuntu_package_regular_file(relative, package_root, expected_root_mode):
    parts=relative.split('/')
    if not relative or relative.startswith('/') or any(part in ('','.','..') for part in parts): fail('Ubuntu package member has an unsafe relative path')
    root_owner=None; result_owner=None; stack=[]
    try:
        try:
            file_flags,directory_flags=open_flags(); root_owner=FDLease(); root_fd,root_info=open_package_root(package_root,expected_root_mode); root_owner.acquire(root_fd)
            stack=[root_owner]; root_owner=None
            for component in parts[:-1]:
                try: item=os.stat(component,dir_fd=stack[-1].fd,follow_symlinks=False)
                except OSError as error: fail('Ubuntu package member parent is unavailable: '+str(error))
                if not stat.S_ISDIR(item.st_mode) or item.st_dev!=root_info.st_dev: fail('Ubuntu package member parent is linked or crosses a mount boundary')
                child_owner=FDLease()
                try:
                    child_owner.acquire(os.open(component,directory_flags,dir_fd=stack[-1].fd)); child_info=os.fstat(child_owner.fd)
                    if not same_stat_identity(item,child_info): fail('Ubuntu package member parent changed during descriptor open')
                    check_package_directory(child_owner.fd,root_info)
                    stack.append(child_owner); child_owner=None
                finally:
                    if child_owner is not None: close_owned(child_owner)
            name=parts[-1]
            try: item=os.stat(name,dir_fd=stack[-1].fd,follow_symlinks=False)
            except OSError as error: fail('Ubuntu package member is unavailable: '+str(error))
            if not stat.S_ISREG(item.st_mode) or item.st_dev!=root_info.st_dev or item.st_uid!=os.geteuid() or item.st_nlink!=1: fail('Ubuntu package member is not an independent regular file')
            result_owner=FDLease(); result_owner.acquire(os.open(name,file_flags,dir_fd=stack[-1].fd)); result_info=os.fstat(result_owner.fd)
            if not same_stat_identity(item,result_info) or result_info.st_uid!=os.geteuid() or result_info.st_nlink!=1: fail('Ubuntu package member changed during descriptor open')
            result=(result_owner.fd,result_info,False,'/'.join(parts))
        except OSError as error:
            fail('Ubuntu package member descriptor traversal failed: '+str(error))
        finally:
            try:
                close_owned_many(reversed(stack))
            finally:
                if root_owner is not None: close_owned(root_owner)
        result_owner.release()
        return result
    finally:
        if result_owner is not None: close_owned(result_owner)

def open_owned_file(source):
    file_flags,_=open_flags(); owner=FDLease()
    try:
        owner.acquire(os.open(source,file_flags)); info=os.fstat(owner.fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_nlink!=1: fail('runtime source is not an owned independent regular file: '+source)
        result=(owner.fd,info,False); owner.release(); return result
    finally: close_owned(owner)
def add_file(opened, destination, target, executable, all_files, expected_sha=None, expected_size=None):
    source_owner=opened[0] if isinstance(opened[0],FDLease) else FDLease()
    try:
        source_fd=source_owner.fd if isinstance(opened[0],FDLease) else source_owner.acquire(opened[0]); expected_info=opened[1]; package_links_verified=opened[2]
        info=os.fstat(source_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or (info.st_nlink!=1 and not package_links_verified) or not same_stat_identity(info,expected_info): fail('runtime source descriptor identity mismatch: '+target)
        if len(all_files)>100000: fail('runtime file count limit exceeded')
        size=info.st_size
        if size<0: fail('invalid runtime file size: '+target)
        if expected_size is not None and size!=expected_size: fail('signed package member size differs from opened file: '+target)
        total=sum(item['size'] for item in all_files)+size
        if total>MAX_TOTAL: fail('runtime byte limit exceeded')
        os.makedirs(os.path.dirname(destination),mode=0o700,exist_ok=True)
        if expected_sha is not None:
            if os.path.lexists(destination):
                existing_owner=FDLease()
                try:
                    existing_owner.acquire(os.open(destination,os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW)); existing=os.fstat(existing_owner.fd); existing_hash=hashlib.sha256()
                    for block in iter(lambda:os.read(existing_owner.fd,1024*1024),b''): existing_hash.update(block)
                finally: close_owned(existing_owner)
                source_hash=hashlib.sha256(); os.lseek(source_fd,0,os.SEEK_SET)
                for block in iter(lambda:os.read(source_fd,1024*1024),b''): source_hash.update(block)
                after=os.fstat(source_fd)
                if not same_stat_identity(info,after) or not stat.S_ISREG(existing.st_mode) or existing.st_uid!=os.geteuid() or existing.st_nlink!=1 or existing.st_size!=size or existing_hash.hexdigest()!=expected_sha or source_hash.hexdigest()!=expected_sha: fail('conflicting signed package alias destination: '+target)
                return
            pending_owner=FDLease(); pending_fd,pending_path=tempfile.mkstemp(prefix='.verified-alias-',dir=os.path.dirname(destination)); pending_owner.acquire(pending_fd)
            try:
                pending_initial=os.fstat(pending_owner.fd); source_hash=hashlib.sha256()
                os.lseek(source_fd,0,os.SEEK_SET)
                with os.fdopen(source_fd,'rb',closefd=False) as src,os.fdopen(pending_owner.fd,'wb',closefd=False) as dst:
                    while True:
                        block=src.read(1024*1024)
                        if not block: break
                        source_hash.update(block); dst.write(block)
                    dst.flush(); os.fsync(dst.fileno())
                after=os.fstat(source_fd)
                pending_before_mode=os.fstat(pending_owner.fd); pending_hash=hashlib.sha256(); os.lseek(pending_owner.fd,0,os.SEEK_SET)
                for block in iter(lambda:os.read(pending_owner.fd,1024*1024),b''): pending_hash.update(block)
                pending_after_read=os.fstat(pending_owner.fd)
                if not stat.S_ISREG(pending_before_mode.st_mode) or (pending_initial.st_dev,pending_initial.st_ino)!=(pending_before_mode.st_dev,pending_before_mode.st_ino) or not same_stat_identity(pending_before_mode,pending_after_read): fail('private alias staging descriptor changed before publication: '+target)
                if not same_stat_identity(info,after) or source_hash.hexdigest()!=expected_sha or pending_hash.hexdigest()!=expected_sha: fail('signed package alias bytes differ from archive member: '+target)
                if expected_size is not None and pending_after_read.st_size!=expected_size: fail('signed package alias size differs from archive member: '+target)
                os.fchmod(pending_owner.fd,0o500 if executable else 0o400)
                pending_info=os.fstat(pending_owner.fd); pending_path_info=os.stat(pending_path,follow_symlinks=False)
                if not same_stat_identity(pending_info,pending_path_info) or not stat.S_ISREG(pending_info.st_mode) or pending_info.st_uid!=os.geteuid() or pending_info.st_nlink!=1: fail('private alias staging file changed before publication: '+target)
                os.link(pending_path,destination,follow_symlinks=False)
                pending_after=os.lstat(pending_path); linked=os.lstat(destination)
                if not stat.S_ISREG(linked.st_mode) or linked.st_nlink!=2 or linked.st_size!=size: fail('signed package alias publication identity mismatch: '+target)
                if not same_stat_identity(pending_after,linked): fail('signed package alias destination differs from verified staging file: '+target)
                os.unlink(pending_path); directory_owner=FDLease()
                try:
                    directory_owner.acquire(os.open(os.path.dirname(destination),os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC|os.O_NOFOLLOW)); os.fsync(directory_owner.fd)
                finally: close_owned(directory_owner)
                all_files.append({'target':target,'sha256':expected_sha,'size':size,'executable':executable})
            finally: close_owned(pending_owner)
            return
        os.lseek(source_fd,0,os.SEEK_SET); source_hash=hashlib.sha256()
        if os.path.lexists(destination):
            existing=os.lstat(destination)
            for block in iter(lambda:os.read(source_fd,1024*1024),b''): source_hash.update(block)
            after=os.fstat(source_fd)
            if not same_stat_identity(info,after) or not stat.S_ISREG(existing.st_mode) or existing.st_uid!=os.getuid() or existing.st_nlink!=1 or existing.st_size!=size or sha(destination)!=source_hash.hexdigest() or (expected_sha is not None and source_hash.hexdigest()!=expected_sha): fail('conflicting runtime destination: '+target)
            return
        with os.fdopen(source_fd,'rb',closefd=False) as src,open(destination,'xb') as dst:
            while True:
                block=src.read(1024*1024)
                if not block: break
                source_hash.update(block); dst.write(block)
            dst.flush(); os.fsync(dst.fileno())
        after=os.fstat(source_fd)
        if not same_stat_identity(info,after) or source_hash.hexdigest()!=sha(destination) or (expected_sha is not None and source_hash.hexdigest()!=expected_sha): fail('runtime source changed while materializing: '+target)
        os.chmod(destination,0o500 if executable else 0o400)
        all_files.append({'target':target,'sha256':source_hash.hexdigest(),'size':size,'executable':executable})
    finally: close_owned(source_owner)
def add_opened_file(owner, opened, destination, target, executable, all_files, expected_sha=None, expected_size=None):
    transferred=(owner,)+opened[1:]
    add_file(transferred,destination,target,executable,all_files,expected_sha,expected_size)
def materialize_cross_package_alias(source, relative, package, package_root, output_root, packages, members, all_files, evidence):
    archive_path='usr/lib/python3.12/'+relative
    source_member=members[package['name']].get(archive_path)
    if source_member is None or source_member.get('type')!='symlink': fail('Python alias is absent from signed source archive: '+relative)
    parent_owner=FDLease(); link,parent_fd,_,_=ubuntu_package_symlink(source,package_root,package['rootMode']); parent_owner.acquire(parent_fd)
    try:
        if source_member.get('link')!=link: fail('Python alias differs from signed package member: '+relative)
        if not link or '/' in link or link in ('.','..'): return False
        target_relative=posixpath.join(posixpath.dirname(archive_path),link)
        if target_relative in members[package['name']]: return False
        try: os.stat(link,dir_fd=parent_owner.fd,follow_symlinks=False)
        except FileNotFoundError: pass
        else: fail('Python cross-package alias target exists only in extracted source package: '+relative)
        if package['name']!='libpython3.12-stdlib' or package['version']!=PYTHON_VERSION or package.get('architecture')!='amd64' or package['signer']!=UBUNTU_SIGNER: fail('Python cross-package alias source package identity is not allowed')
        matches=[(candidate,entries[target_relative]) for candidate,entries in members.items() if target_relative in entries]
        if len(matches)!=1: fail('Python cross-package alias target has missing or ambiguous package ownership: '+target_relative)
        target_name,target_member=matches[0]
        if target_name!='libpython3.12-minimal' or target_member.get('type')!='file': fail('Python cross-package alias target is not the selected signed regular member: '+target_relative)
        target_package=next((item for item in packages if item['name']==target_name),None)
        if target_package is None or target_package['version']!=package['version'] or target_package['version']!=PYTHON_VERSION or target_package['signer']!=package['signer'] or target_package['signer']!=UBUNTU_SIGNER or target_package.get('architecture')!='amd64': fail('Python cross-package alias package identities differ')
        target_root=os.path.join(os.path.dirname(package_root),'extract-'+target_name)
        destination=os.path.join(output_root,'python','lib','python3.12',relative)
        target_manifest='/python/lib/python3.12/'+relative
        opened_owner=FDLease()
        try:
            opened=ubuntu_package_regular_file(target_relative,target_root,target_package['rootMode']); opened_owner.acquire(opened[0])
            if opened[3]!=target_relative or opened[1].st_nlink!=1: fail('Python cross-package alias target is linked or resolves elsewhere')
            add_opened_file(opened_owner,opened,destination,target_manifest,False,all_files,target_member['sha256'],target_member['size'])
        finally: close_owned(opened_owner)
        evidence.append({'source':{'package':package['name'],'packageDigest':package['digest'],'architecture':'amd64','path':archive_path,'linkText':link},'target':{'package':target_name,'packageDigest':target_package['digest'],'architecture':'amd64','path':target_relative,'size':target_member['size'],'sha256':target_member['sha256']}})
        return True
    finally: close_owned(parent_owner)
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
    with open(sig,encoding='ascii') as signature_file: signed_lines=signature_file.read().splitlines()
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
        destination=os.path.join(root,target.lstrip('/')); opened_owner=FDLease()
        try:
            opened=open_owned_file(source); opened_owner.acquire(opened[0])
            add_opened_file(opened_owner,opened,destination,target,False,files)
        finally: close_owned(opened_owner)
    dependency_packages={package['name']:package for _,_,package in python_components}
    package=[{'name':'node','version':NODE_VERSION,'digest':NODE_SHA,'signer':signer}]+[{'name':p['name'],'version':p['version'],'digest':p['digest'],'signer':p['signer']} for p in dependency_packages.values()]
    artifact=[{'name':'node-v'+NODE_VERSION+'-linux-x64.tar.xz','digest':NODE_SHA}]+[{'name':p['name']+'.deb','digest':p['digest']} for p in dependency_packages.values()]
    node_digest,node_manifest=write_manifest(stage,'node',package,artifact,[x for x in files if not x['target'].startswith('/npm/')])
    npm_package=package+[{'name':'npm','version':npm_version,'digest':NODE_SHA,'signer':signer}]
    npm_digest,npm_manifest=write_manifest(stage,'npm',npm_package,artifact,files)
    return {'node':{'digest':node_digest,'version':NODE_VERSION,'files':len(node_manifest['files'])},'npm':{'digest':npm_digest,'version':npm_version,'files':len(npm_manifest['files'])}}

def python_bootstrap(stage):
    pinned=pin_stage(stage)
    try:
        create_apt(pinned)
        return python_bootstrap_pinned(stage,pinned)
    finally:
        close_stage(pinned)

def python_bootstrap_pinned(stage,pinned):
    apt=os.path.join(stage,'apt'); lists=os.path.join(apt,'lists'); cache=os.path.join(apt,'cache'); partial=os.path.join(lists,'partial')
    os.makedirs(partial,mode=0o700); os.mkdir(cache,0o700)
    source=os.path.join(apt,'sources.list')
    with open(source,'x',encoding='ascii') as f: f.write('deb https://archive.ubuntu.com/ubuntu noble main\n'+'deb https://archive.ubuntu.com/ubuntu noble-updates main\n'+'deb https://security.ubuntu.com/ubuntu noble-security main\n')
    status=os.path.join(apt,'status'); open(status,'x').close()
    verify_apt(pinned)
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
    package_members={}
    for package in packages:
        package_members[package['name']]=archive_tree_index(package)
    root=os.path.join(stage,'python-root'); os.mkdir(root,0o700)
    files=[]; cross_aliases=[]
    for package in packages:
        verify_apt(pinned)
        extracted=os.path.join(apt,'extract-'+package['name']); os.mkdir(extracted,0o700)
        run(['/usr/bin/dpkg-deb','-x',package['path'],extracted])
        register_package_root(pinned,package)
    for package in packages:
        extracted=os.path.join(apt,'extract-'+package['name'])
        if package['name']=='python3.12-minimal':
            source=os.path.join(extracted,'usr/bin/python3.12'); member=package_members[package['name']].get('usr/bin/python3.12')
            if member is None or member.get('type')!='file': fail('Python executable is absent from signed package member index')
            destination=os.path.join(root,'bin/python3'); opened_owner=FDLease()
            try:
                opened=ubuntu_package_file(source,extracted,package['rootMode']); opened_owner.acquire(opened[0])
                add_opened_file(opened_owner,opened,destination,'/bin/python3',True,files,member['sha256'],member['size'])
            finally: close_owned(opened_owner)
        if package['name'] in ('libpython3.12-stdlib','libpython3.12-minimal'):
            base=os.path.join(extracted,'usr/lib/python3.12')
            if not ubuntu_package_directory(base,extracted): continue
            for parent,dirs,names in os.walk(base,followlinks=False):
                dirs.sort(); names.sort()
                for d in dirs:
                    full=os.path.join(parent,d)
                    if stat.S_ISLNK(os.lstat(full).st_mode): fail('Python package has a linked directory')
                for name in names:
                    source=os.path.join(parent,name); rel=os.path.relpath(source,base)
                    if rel.lower().endswith(('.exe','.dll','.cmd','.bat','.ps1')): continue
                    if stat.S_ISLNK(os.lstat(source).st_mode) and (
                        rel.startswith('config-') or rel in ('sitecustomize.py','usercustomize.py')
                    ): continue
                    if stat.S_ISLNK(os.lstat(source).st_mode) and materialize_cross_package_alias(source,rel,package,extracted,root,packages,package_members,files,cross_aliases):
                        continue
                    archive_path='usr/lib/python3.12/'+rel
                    source_member=package_members[package['name']].get(archive_path)
                    if source_member is None or source_member.get('type') not in ('file','symlink'): fail('selected Python file is absent from signed package index: '+rel)
                    destination=os.path.join(root,'python','lib','python3.12',rel)
                    target='/python/lib/python3.12/'+rel
                    opened_owner=FDLease()
                    try:
                        opened=ubuntu_package_file(source,extracted,package['rootMode']); opened_owner.acquire(opened[0])
                        resolved_relative=opened[3]
                        if not resolved_relative.startswith('usr/lib/python3.12/'): fail('Python stdlib alias targets outside its registered root: '+rel+' -> '+resolved_relative)
                        target_member=package_members[package['name']].get(resolved_relative)
                        if target_member is None or target_member.get('type')!='file': fail('Python stdlib alias target is not a signed regular member: '+rel+' -> '+resolved_relative)
                        add_opened_file(opened_owner,opened,destination,target,False,files,target_member['sha256'],target_member['size'])
                    finally: close_owned(opened_owner)
        if package['name'] in ('libpython3.12-minimal','libc6','libexpat1','zlib1g','libssl3t64','libbz2-1.0','libcrypt1','libdb5.3t64','libffi8','liblzma5','libncursesw6','libreadline8t64','libsqlite3-0','libtinfo6','libstdc++6','libgcc-s1'):
            for parent,dirs,names in os.walk(extracted,followlinks=False):
                dirs.sort(); names.sort()
                for name in names:
                    source=os.path.join(parent,name); info=os.lstat(source)
                    if not (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)): continue
                    rel=os.path.relpath(source,extracted).replace(os.sep,'/')
                    if not (rel.startswith('lib/') or rel.startswith('usr/lib/x86_64-linux-gnu/')): continue
                    target='/lib/'+rel[len('usr/lib/'):] if rel.startswith('usr/lib/x86_64-linux-gnu/') else '/'+rel
                    dest=os.path.join(root,target.lstrip('/'))
                    opened_owner=FDLease()
                    try:
                        opened=ubuntu_package_file(source,extracted,package['rootMode']); opened_owner.acquire(opened[0])
                        add_opened_file(opened_owner,opened,dest,target,False,files)
                    finally: close_owned(opened_owner)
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
                opened_candidates=[]
                try:
                    for source in candidates_in_package:
                        candidate_owner=FDLease()
                        try:
                            candidate=ubuntu_package_file(source,extracted,package['rootMode']); candidate_owner.acquire(candidate[0])
                            opened_candidates.append((candidate_owner,candidate)); candidate_owner=None
                        finally:
                            if candidate_owner is not None: close_owned(candidate_owner)
                    selected=max(opened_candidates,key=lambda item:item[1][1].st_size)
                    destination=os.path.join(root,aliases[package['name']].lstrip('/'))
                    add_opened_file(selected[0],selected[1],destination,aliases[package['name']],False,files)
                    opened_candidates.remove(selected)
                finally:
                    close_owned_many(owner for owner,_ in opened_candidates)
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
    loader_destination=os.path.join(root,'lib64/ld-linux-x86-64.so.2'); loader_owner=FDLease()
    try:
        opened=open_owned_file(loader_source); loader_owner.acquire(opened[0])
        add_opened_file(loader_owner,opened,loader_destination,'/lib64/ld-linux-x86-64.so.2',False,files)
    finally: close_owned(loader_owner)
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
    check_stage_directory_tree(pinned)
    return {'result':{'python':{'digest':digest_value,'version':PYTHON_VERSION,'files':len(files)}},'components':components,'manifest':manifest,'crossAliases':cross_aliases}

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
    report={'status':'prepared','runtimeId':runtime_id,'runtimes':result,'manifestDigests':{'node':node_report['_manifestDigest'],'npm':npm_report['_manifestDigest'],'python':python_report['_manifestDigest']},'binarySha256':{'node':node_report['_binaryHashes']['node'],'python':python_report['_binaryHashes']['python'],'npmCli':npm_report['_binaryHashes']['npmCli']},'artifacts':{label:[{'name':a['name'],'sha256':a['digest']} for a in data['artifacts']] for label,data in [('node',node_report),('npm',npm_report),('python',python_report)]},'packageProvenance':{label:[{'name':p['name'],'version':p['version'],'sha256':p['digest'],'signer':p['signer']} for p in data['packages']] for label,data in [('node',node_report),('npm',npm_report),('python',python_report)]},'crossPackageAliases':python_result['crossAliases']}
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
  crossPackageAliases: RuntimePackageAliasEvidence[];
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
  const verified = verifyRuntime({ id: `${name}-${result.runtimeId.slice(0, 16)}`, digest: result.manifestDigests[name]! }, bytes);
  if (name === 'python') verifyRuntimePackageAliasEvidence(verified, result.crossPackageAliases);
}
console.log(JSON.stringify(result));
