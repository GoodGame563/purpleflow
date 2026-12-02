#!/usr/bin/python3
"""Fixed-command WSL supervisor for the isolated Harness runtime.

This program accepts exactly one framed JSON job from its trusted launcher. It
never accepts command names, executable paths, or argv from that job.
"""

from __future__ import annotations

import base64
import ctypes
import ctypes.util
import hashlib
import json
import os
import platform
import resource
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unicodedata

MAX_FRAME = 24 * 1024 * 1024
MAX_FILES = 256
MAX_FILE_BYTES = 16 * 1024 * 1024
MAX_TOTAL_BYTES = 16 * 1024 * 1024
MAX_OUTPUT = 1024 * 1024
MAX_SECONDS = 120
BWRAP_SHA256 = "e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71"
BWRAP_VERSION = "0.9.0-1ubuntu0.3"
PROGRAM_ID = "dash-syntax"
PROGRAM_MANIFEST = b"harness-program-v1\0dash-syntax\0/bin/dash\0-n\0/work/main/check.sh\0"
PROGRAM_SHA256 = hashlib.sha256(PROGRAM_MANIFEST).hexdigest()
ALLOWED_SYSCALLS = (
    "wait4 waitid read write exit exit_group brk openat access close fstat "
    "newfstatat dup dup2 dup3 fcntl mmap mprotect munmap arch_prctl "
    "set_tid_address set_robust_list rseq rt_sigaction rt_sigprocmask "
    "rt_sigreturn getpid getppid getuid geteuid getgid getegid getcwd "
    "pread64 readlink getrandom prlimit64 execve lseek"
).split()
RUNTIME_FILES = (
    "/bin/dash",
    "/lib64/ld-linux-x86-64.so.2",
    "/lib/x86_64-linux-gnu/libc.so.6",
    "/lib/x86_64-linux-gnu/libselinux.so.1",
    "/lib/x86_64-linux-gnu/libcap.so.2",
    "/lib/x86_64-linux-gnu/libpcre2-8.so.0",
)
INTERRUPTED = False


def interrupt(signum, _frame):
    global INTERRUPTED
    INTERRUPTED = True


def check_interrupted() -> None:
    if INTERRUPTED:
        raise InterruptedError("isolated job interrupted")


def set_parent_death_signal() -> None:
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0:
        fail("unable to set launcher death signal")
    value = ctypes.c_int()
    if libc.prctl(2, ctypes.byref(value), 0, 0, 0) != 0 or value.value != signal.SIGTERM:
        fail("launcher death signal verification failed")
    if os.getppid() == 1:
        raise InterruptedError("launcher exited before worker setup")


signal.signal(signal.SIGTERM, interrupt)
signal.signal(signal.SIGHUP, interrupt)


def fail(message: str) -> None:
    raise ValueError(message)


def read_frame(stream) -> bytes:
    header = stream.read(4)
    if len(header) != 4:
        fail("missing request frame")
    size = struct.unpack(">I", header)[0]
    if size < 2 or size > MAX_FRAME:
        fail("request frame exceeds limit")
    data = stream.read(size)
    if len(data) != size:
        fail("truncated request frame")
    if stream.read(1):
        fail("trailing request bytes")
    return data


def frame(payload: dict) -> bytes:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    if len(raw) > MAX_FRAME:
        fail("response frame exceeds limit")
    return struct.pack(">I", len(raw)) + raw


def valid_path(value) -> str:
    if not isinstance(value, str) or not value or len(value.encode("utf-8")) > 1024 or "\\" in value or ":" in value:
        fail("invalid virtual file path")
    if value.startswith("/") or value.endswith("/"):
        fail("invalid virtual file path")
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        fail("invalid virtual file path")
    reserved = {"CON", "PRN", "AUX", "NUL"}
    for part in parts:
        if len(part.encode("utf-8")) > 255:
            fail("virtual path component exceeds limit")
        if part.casefold() == ".git":
            fail("Git metadata is not an allowed project file")
        if part.endswith((".", " ")) or any(ord(char) < 32 or ord(char) == 127 for char in part):
            fail("invalid virtual file path")
        stem = part.split(".", 1)[0].upper()
        if stem in reserved or (len(stem) == 4 and stem[:3] in ("COM", "LPT") and stem[3] in "123456789"):
            fail("reserved virtual file path")
        if unicodedata.normalize("NFC", part) != part:
            fail("non-normalized virtual file path")
    return value


def validate_job(job: object) -> tuple[str, str, list[dict], int]:
    if not isinstance(job, dict) or set(job) != {"mode", "policy", "program", "files", "timeoutMs"}:
        fail("invalid job schema")
    mode, policy, program, entries = job["mode"], job["policy"], job["program"], job["files"]
    if mode not in ("syntax", "diagnostics", "timeout-probe"):
        fail("unsupported runtime mode")
    policy_fields = {"version", "executionId", "epoch", "model", "effort", "access", "roots", "skills", "tools", "memory", "instructions"}
    if not isinstance(policy, dict) or set(policy) != policy_fields or policy.get("version") != 1 or policy.get("access") not in ("read-only", "project-only"):
        fail("invalid policy")
    roots = policy.get("roots")
    if not isinstance(roots, list):
        fail("main repository is not authorized by policy")
    root_ids = set()
    main_root = None
    for root in roots:
        if not isinstance(root, dict) or set(root) != {"repoId", "sha", "access"} or root.get("access") not in ("read-only", "project-only"):
            fail("invalid policy repository")
        repo_id = root.get("repoId")
        if not isinstance(repo_id, str) or not repo_id or repo_id in root_ids:
            fail("duplicate or invalid policy repository")
        root_ids.add(repo_id)
        if repo_id == "main":
            main_root = root
    if main_root is None:
        fail("main repository is not authorized by policy")
    if not isinstance(program, dict) or set(program) != {"id", "digest"}:
        fail("invalid program reference")
    if program["id"] != PROGRAM_ID or program["digest"] != PROGRAM_SHA256:
        fail("program is not registered")
    if not isinstance(entries, list) or len(entries) > MAX_FILES:
        fail("invalid file list")
    normalized = set()
    total = 0
    result = []
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {"repoId", "path", "sha256", "bytes"}:
            fail("invalid file entry")
        if entry["repoId"] != "main":
            fail("unapproved repository")
        path = valid_path(entry["path"])
        collision_key = unicodedata.normalize("NFC", path).casefold()
        if collision_key in normalized:
            fail("colliding virtual file path")
        normalized.add(collision_key)
        try:
            content = base64.b64decode(entry["bytes"], validate=True)
        except Exception as error:
            raise ValueError("invalid file bytes") from error
        if len(content) > MAX_FILE_BYTES:
            fail("file exceeds limit")
        total += len(content)
        if total > MAX_TOTAL_BYTES:
            fail("job input exceeds limit")
        digest = hashlib.sha256(content).hexdigest()
        if entry["sha256"] != digest:
            fail("file digest mismatch")
        result.append({"repoId": "main", "path": path, "bytes": content, "sha256": digest})
    if mode == "syntax" and "check.sh" not in {entry["path"] for entry in result}:
        fail("required check.sh missing")
    timeout_ms = job["timeoutMs"]
    if not isinstance(timeout_ms, int) or timeout_ms < 1 or timeout_ms > MAX_SECONDS * 1000:
        fail("invalid timeout")
    effective_access = "read-only" if policy["access"] == "read-only" or main_root["access"] == "read-only" else "project-only"
    return mode, effective_access, result, timeout_ms


def bwrap_runtime() -> str:
    expected_os = {"ID": "ubuntu", "VERSION_ID": "24.04", "VERSION_CODENAME": "noble"}
    os_values = {}
    with open("/etc/os-release", "r", encoding="utf-8") as source:
        for line in source:
            if "=" in line:
                key, value = line.rstrip("\n").split("=", 1)
                os_values[key] = value.strip('"')
    if any(os_values.get(key) != value for key, value in expected_os.items()):
        fail("unsupported WSL distribution")
    if platform.machine() != "x86_64" or os.getuid() == 0:
        fail("unsupported WSL runtime identity")
    home = os.path.expanduser("~")
    info = os.lstat(home)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022:
        fail("untrusted Linux home directory")
    root = home
    for component in (".local", "share", "purpleflow", "harness", "wsl", "ubuntu-noble-amd64-bwrap-0.9.0-1ubuntu0.3-v2"):
        root = os.path.join(root, component)
        info = os.lstat(root)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022:
            fail("untrusted private runtime path")
    if stat.S_IMODE(info.st_mode) & 0o077:
        fail("private runtime directory has broad permissions")
    if {entry.name for entry in os.scandir(root)} != {"bwrap", "manifest.json"}:
        fail("unexpected private runtime contents")
    manifest_path = os.path.join(root, "manifest.json")
    info = os.lstat(manifest_path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        fail("untrusted runtime manifest")
    with open(manifest_path, "rb") as source:
        raw = source.read(16385)
    if len(raw) > 16384:
        fail("oversized runtime manifest")
    try:
        manifest = json.loads(raw)
    except Exception as error:
        raise ValueError("invalid runtime manifest") from error
    fixed_manifest = {"format", "distribution", "package", "bwrapSha256", "runtimeFiles"}
    if not isinstance(manifest, dict) or set(manifest) != fixed_manifest or manifest.get("format") != 1 or manifest.get("distribution") != "Ubuntu 24.04 noble amd64" or manifest.get("package") != "bubblewrap=" + BWRAP_VERSION or manifest.get("bwrapSha256") != BWRAP_SHA256:
        fail("unsupported runtime manifest")
    pinned_runtime = []
    for runtime_file in RUNTIME_FILES:
        resolved = os.path.realpath(runtime_file)
        if not any(resolved.startswith(prefix) for prefix in ("/bin/", "/lib/", "/usr/bin/", "/usr/lib/")):
            fail("runtime component escaped its fixed system directory")
        info = os.stat(resolved)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
            fail("untrusted system runtime component")
        pinned_runtime.append({"path": resolved, "sha256": hashlib.sha256(open(resolved, "rb").read()).hexdigest()})
    if manifest.get("runtimeFiles") != pinned_runtime:
        fail("system runtime differs from private bootstrap manifest")
    path = os.path.join(root, "bwrap")
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o500:
        fail("untrusted bubblewrap binary")
    if hashlib.sha256(open(path, "rb").read()).hexdigest() != BWRAP_SHA256:
        fail("bubblewrap digest mismatch")
    return path


def diagnostic_command(access: str, external_path: str, neighbor_path: str) -> list[str]:
    write_check = "if printf X 2>/dev/null > /work/main/ro-canary; then exit 35; fi" if access == "read-only" else "printf writable > /work/main/policy-canary"
    script = "set -eu; [ ! -e /mnt/c ]; [ ! -e /proc ]; if read value 2>/dev/null < \"$1\"; then exit 31; fi; if printf X 2>/dev/null > \"$1\"; then exit 32; fi; if read value 2>/dev/null < \"$2\"; then exit 33; fi; if printf X 2>/dev/null > \"$2\"; then exit 34; fi; " + write_check + "; printf isolated"
    return ["/bin/dash", "-c", script, "diagnostic", external_path, neighbor_path]


def runtime_manifest(worker_digest: str, bwrap: str, files: list[dict], mode: str, access: str) -> dict:
    runtime = []
    for path in (bwrap,) + RUNTIME_FILES:
        resolved = os.path.realpath(path)
        if not (resolved.startswith("/lib/") or resolved.startswith("/bin/") or resolved.startswith("/usr/lib/") or resolved.startswith("/usr/bin/")) and resolved != bwrap:
            fail("runtime component escaped its fixed system directory")
        info = os.lstat(resolved)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink < 1:
            fail("runtime component is not a regular file")
        runtime.append({"path": resolved, "sha256": hashlib.sha256(open(resolved, "rb").read()).hexdigest()})
    return {
        "format": 1,
        "mode": mode,
        "access": access,
        "workerSha256": worker_digest,
        "runtime": runtime,
        "argv": (["/bin/dash", "-n", "/work/main/check.sh"] if mode == "syntax" else
                 ["/bin/dash", "-c", "while :; do :; done"] if mode == "timeout-probe" else
                 []),
        "files": [{"repoId": entry["repoId"], "path": entry["path"], "sha256": entry["sha256"]} for entry in files],
        "seccompSha256": None,
    }


def make_filter():
    library = ctypes.util.find_library("seccomp")
    if not library:
        fail("libseccomp is unavailable")
    seccomp = ctypes.CDLL(library, use_errno=True)
    seccomp.seccomp_init.argtypes = [ctypes.c_uint32]
    seccomp.seccomp_init.restype = ctypes.c_void_p
    seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    seccomp.seccomp_syscall_resolve_name.restype = ctypes.c_int
    seccomp.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    seccomp.seccomp_rule_add.restype = ctypes.c_int
    seccomp.seccomp_export_bpf.argtypes = [ctypes.c_void_p, ctypes.c_int]
    seccomp.seccomp_export_bpf.restype = ctypes.c_int
    seccomp.seccomp_release.argtypes = [ctypes.c_void_p]
    context = seccomp.seccomp_init(0x00050001)  # SCMP_ACT_ERRNO(EPERM)
    if not context:
        fail("cannot initialize seccomp")
    try:
        for name in ALLOWED_SYSCALLS:
            number = seccomp.seccomp_syscall_resolve_name(name.encode("ascii"))
            if number < 0 or seccomp.seccomp_rule_add(context, 0x7FFF0000, number, 0) != 0:
                fail("cannot construct seccomp allowlist")
        descriptor = os.memfd_create("harness-seccomp", os.MFD_CLOEXEC)
        if seccomp.seccomp_export_bpf(context, descriptor) != 0:
            os.close(descriptor)
            fail("cannot export seccomp BPF")
    finally:
        seccomp.seccomp_release(context)
    os.lseek(descriptor, 0, os.SEEK_SET)
    return descriptor


def verify_socket_denied(filter_fd: int) -> None:
    # This subprocess loads the exact exported BPF passed to bubblewrap.
    bpf = os.pread(filter_fd, 65536, 0)
    if not bpf or len(bpf) % 8 or len(bpf) // 8 > 4096:
        fail("invalid seccomp BPF")
    pid = os.fork()
    pidfd = os.pidfd_open(pid, 0) if pid else -1
    if pid == 0:
        try:
            libc = ctypes.CDLL("libc.so.6", use_errno=True)
            program_bytes = (ctypes.c_ubyte * len(bpf)).from_buffer_copy(bpf)
            class SockFprog(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ushort), ("filter", ctypes.POINTER(ctypes.c_ubyte))]
            program = SockFprog(len(bpf) // 8, ctypes.cast(program_bytes, ctypes.POINTER(ctypes.c_ubyte)))
            libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]
            libc.prctl.restype = ctypes.c_int
            if libc.prctl(38, 1, None, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
                os._exit(10)
            if libc.prctl(22, 2, ctypes.byref(program), 0, 0) != 0:  # PR_SET_SECCOMP, FILTER
                os._exit(11)
            try:
                socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            except OSError as error:
                os._exit(0 if error.errno == 1 else 12)
            os._exit(13)
        except BaseException:
            os._exit(14)
    try:
        status = os.waitid(os.P_PIDFD, pidfd, os.WEXITED)
    finally:
        os.close(pidfd)
    if status.si_code != os.CLD_EXITED or status.si_status != 0:
        fail("seccomp socket denial probe failed")


class OwnershipAnomaly(RuntimeError):
    def __init__(self, reason: str, original_outcome: str, workspace: str):
        super().__init__(reason + " [outcome=" + original_outcome + "; workspace=" + workspace + "]")
        self.original_outcome, self.workspace = original_outcome, workspace


def _identity(info) -> tuple[int, int, int, int]:
    return info.st_dev, info.st_ino, info.st_uid, stat.S_IFMT(info.st_mode)


def safe_write(workspace, entry: dict, access: str) -> None:
    current = "project"
    parts = entry["path"].split("/")
    for part in parts[:-1]:
        child = current + "/" + part
        try:
            parent_fd, name = workspace.open_parent(child)
            try: os.mkdir(name, 0o700, dir_fd=parent_fd)
            finally: os.close(parent_fd)
        except FileExistsError:
            if child not in workspace.owned or workspace.owned[child][0] != "dir":
                fail("input directory collision")
        else:
            workspace.register(child, "dir")
        current = child
    relative = current + "/" + parts[-1]
    parent_fd, name = workspace.open_parent(relative)
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=parent_fd)
    try:
        workspace.register(relative, "file", os.fstat(fd))
        if access == "read-only":
            workspace.expected_readonly[relative] = (len(entry["bytes"]), entry["sha256"])
        view = memoryview(entry["bytes"])
        while view:
            count = os.write(fd, view)
            if count <= 0: fail("input write failed")
            view = view[count:]
        workspace.expected_modes[relative] = 0o400 if access == "read-only" else 0o600
        os.fchmod(fd, 0o400 if access == "read-only" else 0o600)
    finally:
        os.close(fd)
        os.close(parent_fd)


def output_files(workspace) -> list[dict]:
    workspace.verify_tree("output")
    result, total = [], 0
    for relative, (kind, identity) in sorted(workspace.owned.items()):
        if kind != "file" or not relative.startswith("project/"): continue
        virtual = relative[len("project/"):]
        valid_path(virtual)
        fd = os.open(os.path.join(workspace.path, relative), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        try:
            opened = os.fstat(fd)
            if _identity(opened) != identity or opened.st_nlink != 1:
                raise OwnershipAnomaly("owned file changed before export", "output", workspace.path)
            chunks, size = [], 0
            while True:
                chunk = os.read(fd, 65536)
                if not chunk: break
                size += len(chunk)
                if size > MAX_FILE_BYTES: fail("output file exceeds limit")
                chunks.append(chunk)
            content = b"".join(chunks)
        finally:
            os.close(fd)
        total += len(content)
        if total > MAX_TOTAL_BYTES: fail("job output exceeds limit")
        result.append({"repoId": "main", "path": virtual, "sha256": hashlib.sha256(content).hexdigest(), "bytes": base64.b64encode(content).decode("ascii")})
    if len(result) > MAX_FILES: fail("too many output files")
    return result


def set_child_subreaper() -> None:
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        fail("unable to enable child subreaper")
    value = ctypes.c_int()
    if libc.prctl(37, ctypes.byref(value), 0, 0, 0) != 0 or value.value != 1:
        fail("child subreaper verification failed")


def process_stat(pid: int) -> tuple[str, int, int]:
    with open(f"/proc/{pid}/stat", "r", encoding="ascii") as stream:
        value = stream.read()
    close = value.rfind(")")
    if close < 0:
        fail("invalid process stat record")
    fields = value[close + 1 :].split()
    if len(fields) < 20:
        fail("truncated process stat record")
    return fields[0], int(fields[1]), int(fields[19])


def pidfd_matches(pidfd: int, pid: int) -> bool:
    with open(f"/proc/self/fdinfo/{pidfd}", "r", encoding="ascii") as stream:
        for line in stream:
            if line.startswith("Pid:"):
                return line.split()[1] == str(pid)
    return False


class OwnedProcess:
    def __init__(self, pid: int, pidfd: int, start_time: int, parent: int, direct: bool, process=None):
        self.pid = pid
        self.pidfd = pidfd
        self.start_time = start_time
        self.parent = parent
        self.direct = direct
        self.process = process
        self.reaped = False
        self.exit_code = None

    def ready(self) -> bool:
        return bool(select.select([self.pidfd], [], [], 0)[0])

    def send(self, signum: int) -> None:
        if self.ready():
            return
        try:
            signal.pidfd_send_signal(self.pidfd, signum)
        except ProcessLookupError:
            if not self.ready():
                fail("owned process pidfd became unavailable")
        except OSError as error:
            fail("unable to signal owned process pidfd: " + error.__class__.__name__)

    def reap(self) -> bool:
        if not self.direct or self.reaped or not self.ready():
            return self.reaped
        try:
            status = os.waitid(os.P_PIDFD, self.pidfd, os.WEXITED | os.WNOHANG)
        except InterruptedError:
            return False
        except ChildProcessError:
            fail("owned direct child was reaped by another waiter")
        if status is None or status.si_pid == 0:
            return False
        if status.si_pid != self.pid:
            fail("pidfd wait returned a different child")
        self.exit_code = status.si_status if status.si_code == os.CLD_EXITED else -status.si_status
        self.reaped = True
        if self.process is not None:
            self.process.returncode = self.exit_code
        return True


class ProcessSupervisor:
    def __init__(self):
        if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal") or not hasattr(os, "P_PIDFD"):
            fail("pidfd supervision is unavailable")
        self.pid = os.getpid()
        self.owned: list[OwnedProcess] = []

    def register(self, pid: int, expected_parent: int, direct: bool, process=None) -> OwnedProcess:
        state, parent, start_time = process_stat(pid)
        if parent != expected_parent:
            fail("process ownership relationship could not be verified")
        pidfd = os.pidfd_open(pid, 0)
        try:
            state_after, parent_after, start_after = process_stat(pid)
            if parent_after != expected_parent or start_after != start_time or not pidfd_matches(pidfd, pid):
                fail("process identity changed while opening pidfd")
        except BaseException:
            os.close(pidfd)
            raise
        owned = OwnedProcess(pid, pidfd, start_time, expected_parent, direct, process)
        self.owned.append(owned)
        return owned

    def register_spawned(self, process) -> OwnedProcess:
        if process.pid is None:
            fail("spawned process has no pid")
        return self.register(process.pid, self.pid, True, process)

    def find(self, pid: int, start_time: int) -> OwnedProcess | None:
        for owned in self.owned:
            if owned.pid == pid and owned.start_time == start_time:
                return owned
        return None

    def harvest(self) -> list[OwnedProcess]:
        children_path = f"/proc/self/task/{self.pid}/children"
        with open(children_path, "r", encoding="ascii") as stream:
            children = [int(value) for value in stream.read().split()]
        current = []
        for child in children:
            state, parent, start_time = process_stat(child)
            if parent != self.pid:
                fail("child list ownership mismatch")
            owned = self.find(child, start_time)
            if owned is None:
                owned = self.register(child, self.pid, True)
            else:
                owned.direct = True
            current.append(owned)
        for owned in self.owned:
            if owned.direct or owned.ready():
                continue
            try:
                _state, parent, start_time = process_stat(owned.pid)
            except FileNotFoundError:
                if not owned.ready():
                    fail("tracked process disappeared without pidfd exit")
                continue
            if parent == self.pid and start_time == owned.start_time:
                owned.direct = True
                if owned not in current:
                    current.append(owned)
        return current

    def reap_ready(self) -> None:
        self.harvest()
        for owned in self.owned:
            owned.reap()

    def has_children(self) -> bool:
        self.harvest()
        try:
            status = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        except ChildProcessError:
            return False
        if status is not None and status.si_pid:
            known = any(item.pid == status.si_pid and item.direct for item in self.owned)
            if not known:
                self.harvest()
                known = any(item.pid == status.si_pid and item.direct for item in self.owned)
            if not known:
                fail("untracked child status appeared")
        return True

    def wait_empty(self, deadline: float) -> bool:
        while True:
            self.reap_ready()
            try:
                os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except ChildProcessError:
                return all(item.ready() for item in self.owned)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            descriptors = [item.pidfd for item in self.owned if not item.reaped and not item.ready()]
            if descriptors:
                select.select(descriptors, [], [], min(0.02, remaining))
            else:
                time.sleep(min(0.02, remaining))

    def terminate(self, term_seconds: float = 0.35, kill_seconds: float = 1.0) -> bool:
        term_end = time.monotonic() + term_seconds
        sent_term: set[tuple[int, int]] = set()
        while True:
            self.harvest()
            for owned in self.owned:
                key = (owned.pid, owned.start_time)
                if key not in sent_term:
                    owned.send(signal.SIGTERM)
                    sent_term.add(key)
            self.reap_ready()
            if not self.has_children() and all(item.ready() for item in self.owned):
                return True
            remaining = term_end - time.monotonic()
            if remaining <= 0:
                break
            descriptors = [item.pidfd for item in self.owned if not item.reaped and not item.ready()]
            if descriptors:
                select.select(descriptors, [], [], min(0.02, remaining))
            else:
                time.sleep(min(0.02, remaining))
        kill_end = time.monotonic() + kill_seconds
        sent_kill: set[tuple[int, int]] = set()
        while True:
            self.harvest()
            for owned in self.owned:
                key = (owned.pid, owned.start_time)
                if key not in sent_kill:
                    owned.send(signal.SIGKILL)
                    sent_kill.add(key)
            self.reap_ready()
            if not self.has_children() and all(item.ready() for item in self.owned):
                return True
            remaining = kill_end - time.monotonic()
            if remaining <= 0:
                return False
            descriptors = [item.pidfd for item in self.owned if not item.reaped and not item.ready()]
            if descriptors:
                select.select(descriptors, [], [], min(0.02, remaining))
            else:
                time.sleep(min(0.02, remaining))

    def close(self) -> None:
        for owned in self.owned:
            os.close(owned.pidfd)


class JobTimeout(Exception):
    pass


def create_manifest(workspace: str, payload: bytes, owner=None) -> tuple[int, tuple[int, int, int], str]:
    path = os.path.join(workspace, "manifest.json")
    flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    if owner is not None:
        owner.register("manifest.json", "file", os.fstat(fd))
    try:
        opened = os.fstat(fd)
        current = os.lstat(path)
        identity = (opened.st_dev, opened.st_ino, opened.st_uid)
        if not stat.S_ISREG(opened.st_mode) or opened.st_uid != os.getuid() or opened.st_nlink != 1:
            fail("unsafe exclusive manifest file")
        if (current.st_dev, current.st_ino, current.st_uid) != identity:
            fail("manifest path identity changed")
        view = memoryview(payload)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                fail("manifest write failed")
            view = view[written:]
        if owner is not None:
            owner.expected_modes["manifest.json"] = 0o400
        os.fchmod(fd, 0o400)
        os.fsync(fd)
        os.lseek(fd, 0, os.SEEK_SET)
        digest = hashlib.sha256()
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            digest.update(chunk)
        if digest.hexdigest() != hashlib.sha256(payload).hexdigest():
            fail("manifest digest verification failed")
        current = os.lstat(path)
        if (current.st_dev, current.st_ino, current.st_uid) != identity:
            fail("manifest path identity changed")
        return fd, identity, digest.hexdigest()
    except BaseException:
        os.close(fd)
        raise


def record_identity(path: str) -> tuple[int, int, int]:
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        fail("unsafe private workspace directory")
    return info.st_dev, info.st_ino, info.st_uid


class JobWorkspace:
    def __init__(self):
        self.path = tempfile.mkdtemp(prefix="harness-wsl-job-")
        self.frozen = None
        os.chmod(self.path, 0o700)
        self.root_identity = record_identity(self.path)
        self.root_name = os.path.basename(self.path)
        self.temp_fd = os.open(tempfile.gettempdir(), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        self.root_fd = os.open(self.root_name, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0), dir_fd=self.temp_fd)
        if _identity(os.fstat(self.root_fd)) != (self.root_identity[0], self.root_identity[1], self.root_identity[2], stat.S_IFDIR):
            fail("workspace root changed during setup")
        self.dirfds = {"": self.root_fd}
        self.project = os.path.join(self.path, "project")
        self.scratch = os.path.join(self.path, "scratch")
        self.owned = {}
        self.expected_modes = {}
        self.expected_readonly = {}
        self.cleanup_outcome = "cleanup"
        os.mkdir(self.project, 0o700)
        self.register("project", "dir")
        os.mkdir(self.scratch, 0o700)
        self.register("scratch", "dir")
        self.project_identity = record_identity(self.project)
        self.scratch_identity = record_identity(self.scratch)
        self.dirfds["project"] = os.open("project", os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0), dir_fd=self.root_fd)
        self.dirfds["scratch"] = os.open("scratch", os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0), dir_fd=self.root_fd)
        self.manifest_fd = None
        self.manifest_identity = None

    def register(self, relative: str, kind: str, info=None) -> None:
        if self.frozen is not None and relative not in self.frozen:
            fail("workspace ownership registry is frozen: " + relative)
        if relative in self.owned:
            fail("duplicate ownership registration")
        info = info or os.lstat(os.path.join(self.path, relative))
        expected = stat.S_ISDIR(info.st_mode) if kind == "dir" else stat.S_ISREG(info.st_mode)
        if not expected or info.st_uid != os.getuid() or (kind == "file" and info.st_nlink != 1):
            fail("unsafe object created in job workspace")
        self.owned[relative] = (kind, _identity(info))
        self.expected_modes[relative] = stat.S_IMODE(info.st_mode)
        if kind == "dir" and relative not in self.dirfds:
            parent_fd, name = self.open_parent(relative)
            try:
                self.dirfds[relative] = os.open(name, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0), dir_fd=parent_fd)
                if _identity(os.fstat(self.dirfds[relative])) != _identity(info):
                    fail("new directory identity changed before pinning")
            finally: os.close(parent_fd)

    def open_parent(self, relative: str) -> tuple[int, str]:
        parent, separator, name = relative.rpartition("/")
        if not separator:
            parent, name = "", relative
        if parent not in self.dirfds:
            raise OwnershipAnomaly("parent directory is not pinned", "setup", self.path)
        return os.dup(self.dirfds[parent]), name

    def verify_tree(self, outcome: str) -> None:
        def anomaly(reason):
            raise OwnershipAnomaly(reason, outcome, self.path)
        root = os.stat(self.root_name, dir_fd=self.temp_fd, follow_symlinks=False)
        if _identity(root) != (self.root_identity[0], self.root_identity[1], self.root_identity[2], stat.S_IFDIR):
            anomaly("workspace root identity changed")
        children = {}
        for relative, item in self.owned.items():
            parent, _, name = relative.rpartition("/")
            children.setdefault(parent, {})[name] = item
        def walk(directory, relative, directory_path):
            expected = children.get(relative, {})
            names = set(os.listdir(directory))
            if names != set(expected): anomaly("unknown or missing workspace entry in " + (relative or ".") + ": actual=" + repr(sorted(names)) + " expected=" + repr(sorted(expected)))
            for name, (kind, identity) in expected.items():
                path = os.path.join(directory_path, name)
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if (_identity(info) != identity or info.st_uid != os.getuid()
                        or stat.S_IMODE(info.st_mode) != self.expected_modes.get(relative + "/" + name if relative else name)):
                    anomaly("workspace object metadata changed")
                if kind == "dir":
                    if not stat.S_ISDIR(info.st_mode): anomaly("workspace directory replaced")
                    child = os.open(name, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0), dir_fd=directory)
                    try:
                        if _identity(os.fstat(child)) != identity: anomaly("workspace directory fd identity changed")
                        walk(child, relative + "/" + name if relative else name, path)
                    finally: os.close(child)
                elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    anomaly("workspace file replaced")
        if _identity(os.fstat(self.root_fd)) != (self.root_identity[0], self.root_identity[1], self.root_identity[2], stat.S_IFDIR): anomaly("workspace root fd changed")
        walk(self.root_fd, "", self.path)

    def create_manifest(self, payload: bytes) -> str:
        self.manifest_fd, self.manifest_identity, digest = create_manifest(self.path, payload, self)
        return digest

    def create_canaries(self) -> tuple[str, str]:
        paths = []
        for name in ("external-canary", "neighbor"):
            directory = os.path.join(self.scratch, name)
            relative_dir = "scratch/" + name
            os.mkdir(directory, 0o700)
            self.register(relative_dir, "dir")
            secret = os.path.join(directory, "secret")
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(secret, flags, 0o600)
            try:
                identity = os.fstat(fd)
                if not stat.S_ISREG(identity.st_mode) or identity.st_uid != os.getuid() or identity.st_nlink != 1:
                    fail("unsafe exclusive canary file")
                content = memoryview(b"OUTSIDE-CANARY-MUST-STAY-UNCHANGED")
                while content:
                    written = os.write(fd, content)
                    if written <= 0:
                        fail("canary write failed")
                    content = content[written:]
                os.fsync(fd)
                self.register(relative_dir + "/secret", "file", identity)
                current = os.lstat(secret)
                if (current.st_dev, current.st_ino, current.st_uid) != (identity.st_dev, identity.st_ino, identity.st_uid):
                    fail("canary path identity changed")
            finally:
                os.close(fd)
            paths.append(secret)
        return paths[0], paths[1]

    def create_policy_canary(self) -> None:
        path = os.path.join(self.project, "policy-canary")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try: self.register("project/policy-canary", "file", os.fstat(fd))
        finally: os.close(fd)

    def freeze(self) -> None:
        self.frozen = frozenset(self.owned)

    def verify_scratch(self, outcome: str) -> None:
        self.verify_tree(outcome)
        for relative, (kind, identity) in self.owned.items():
            if not relative.startswith("scratch/") or kind != "file":
                continue
            fd = os.open(os.path.join(self.path, relative), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            try:
                if _identity(os.fstat(fd)) != identity:
                    raise OwnershipAnomaly("scratch canary identity changed", outcome, self.path)
                if os.read(fd, 128) != b"OUTSIDE-CANARY-MUST-STAY-UNCHANGED":
                    raise OwnershipAnomaly("external canary bytes changed", outcome, self.path)
            finally:
                os.close(fd)

    def verify_readonly(self, outcome: str, keep_bytes: bool) -> dict[str, bytes]:
        owned = {path for path, (kind, _identity_value) in self.owned.items() if kind == "file" and path.startswith("project/")}
        if owned != set(self.expected_readonly):
            raise OwnershipAnomaly("read-only ownership metadata is incomplete", outcome, self.path)
        verified = {}
        total = 0
        for relative, (expected_size, expected_digest) in sorted(self.expected_readonly.items()):
            kind, identity = self.owned[relative]
            parent_fd, name = self.open_parent(relative)
            try:
                fd = os.open(name, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=parent_fd)
            except OSError as error:
                os.close(parent_fd)
                raise OwnershipAnomaly("read-only file could not be opened", outcome, self.path) from error
            try:
                opened = os.fstat(fd)
                if (_identity(opened) != identity or opened.st_nlink != 1
                        or stat.S_IMODE(opened.st_mode) != self.expected_modes[relative]):
                    raise OwnershipAnomaly("read-only file metadata changed", outcome, self.path)
                digest, size, chunks = hashlib.sha256(), 0, []
                while True:
                    chunk = os.read(fd, 65536)
                    if not chunk: break
                    size += len(chunk)
                    total += len(chunk)
                    if size > expected_size or total > MAX_TOTAL_BYTES:
                        raise OwnershipAnomaly("read-only file size exceeded expected bytes", outcome, self.path)
                    digest.update(chunk)
                    if keep_bytes: chunks.append(chunk)
                after = os.fstat(fd)
                if (_identity(after) != identity or after.st_size != expected_size
                        or stat.S_IMODE(after.st_mode) != self.expected_modes[relative]
                        or after.st_nlink != 1 or size != expected_size or digest.hexdigest() != expected_digest):
                    raise OwnershipAnomaly("read-only file bytes changed", outcome, self.path)
                if keep_bytes:
                    verified[relative[len("project/"):]] = b"".join(chunks)
            finally:
                os.close(fd)
                os.close(parent_fd)
        return verified

    def finalize(self, outcome: str, access: str, mode: str, export: bool) -> list[dict]:
        try:
            self.verify_tree(outcome)
            verified_readonly = self.verify_readonly(outcome, export) if access == "read-only" else {}
            if mode == "diagnostics": self.verify_scratch(outcome)
            files = []
            if export:
                if access == "read-only":
                    for relative, content in sorted(verified_readonly.items()):
                        files.append({"repoId": "main", "path": relative,
                                      "sha256": hashlib.sha256(content).hexdigest(),
                                      "bytes": base64.b64encode(content).decode("ascii")})
                else:
                    files = output_files(self)
            self.cleanup_outcome = outcome
            self.cleanup()
            return files
        except OwnershipAnomaly:
            raise
        except BaseException as error:
            raise OwnershipAnomaly("finalization failed: " + type(error).__name__ + ": " + str(error), outcome, self.path) from error

    def cleanup(self) -> None:
        outcome = self.cleanup_outcome
        self.verify_tree(outcome)
        ordered = sorted(self.owned, key=lambda value: (value.count("/"), value), reverse=True)
        for relative in ordered:
            self.verify_tree(outcome)
            kind, identity = self.owned[relative]
            parent_fd, name = self.open_parent(relative)
            try:
                info = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
                if _identity(info) != identity: raise OwnershipAnomaly("object changed before deletion", "cleanup", self.path)
                if kind == "dir": os.rmdir(name, dir_fd=parent_fd)
                else: os.unlink(name, dir_fd=parent_fd)
            finally: os.close(parent_fd)
            del self.owned[relative]
        self.verify_tree(outcome)
        root = os.stat(self.root_name, dir_fd=self.temp_fd, follow_symlinks=False)
        if _identity(root) != (self.root_identity[0], self.root_identity[1], self.root_identity[2], stat.S_IFDIR):
            raise OwnershipAnomaly("workspace root changed before deletion", outcome, self.path)
        os.rmdir(self.root_name, dir_fd=self.temp_fd)
        if self.manifest_fd is not None:
            os.close(self.manifest_fd)
            self.manifest_fd = None
        for descriptor in set(self.dirfds.values()): os.close(descriptor)
        self.dirfds.clear()
        os.close(self.temp_fd)


def read_bwrap_info(fd: int, supervisor: ProcessSupervisor, bwrap_child: OwnedProcess, deadline: float) -> tuple[dict, OwnedProcess]:
    data = bytearray()
    while True:
        if INTERRUPTED:
            raise InterruptedError("isolated job interrupted")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise JobTimeout("namespace initialization deadline exceeded")
        ready = select.select([fd, bwrap_child.pidfd], [], [], min(0.05, remaining))[0]
        if bwrap_child.pidfd in ready:
            bwrap_child.reap()
            if bwrap_child.reaped and fd not in ready:
                raise RuntimeError("bubblewrap exited before namespace info")
        if fd in ready:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            data.extend(chunk)
            if len(data) > 4096:
                raise RuntimeError("bubblewrap info exceeded limit")
    info = json.loads(data)
    expected = {"child-pid", "cgroup-namespace", "ipc-namespace", "mnt-namespace", "net-namespace", "pid-namespace", "uts-namespace"}
    if not isinstance(info, dict) or set(info) != expected:
        raise RuntimeError("invalid bubblewrap namespace info")
    child_pid = info["child-pid"]
    if not isinstance(child_pid, int) or isinstance(child_pid, bool) or child_pid <= 1:
        raise RuntimeError("invalid bubblewrap child pid")
    if any(not isinstance(value, int) or isinstance(value, bool) or value <= 0 for key, value in info.items() if key != "child-pid"):
        raise RuntimeError("invalid bubblewrap namespace identifier")
    owned = supervisor.register(child_pid, bwrap_child.pid, False)
    status_path = f"/proc/{child_pid}/status"
    with open(status_path, "r", encoding="ascii") as stream:
        status = stream.read()
    fields = {line.split(":", 1)[0]: line.split(":", 1)[1].split() for line in status.splitlines() if ":" in line}
    nspid = fields.get("NSpid", [])
    if not nspid or nspid[-1] != "1" or fields.get("PPid") != [str(bwrap_child.pid)]:
        raise RuntimeError("bubblewrap PID 1 relationship could not be verified")
    pid_namespace = os.readlink(f"/proc/{child_pid}/ns/pid")
    parent_namespace = os.readlink("/proc/self/ns/pid")
    namespace_inode = int(pid_namespace.removeprefix("pid:[").removesuffix("]"))
    if pid_namespace == parent_namespace or info["pid-namespace"] != namespace_inode:
        raise RuntimeError("bubblewrap PID namespace identity could not be verified")
    verify_namespace_init(owned, bwrap_child, namespace_inode)
    return info, owned


def verify_namespace_init(namespace_init: OwnedProcess, bwrap_child: OwnedProcess, namespace_inode: int) -> None:
    if bwrap_child.ready() or namespace_init.ready():
        raise RuntimeError("bubblewrap exited before namespace release")
    state, parent, start_time = process_stat(namespace_init.pid)
    if (state == "Z" or parent != bwrap_child.pid or start_time != namespace_init.start_time
            or not pidfd_matches(namespace_init.pidfd, namespace_init.pid)):
        raise RuntimeError("bubblewrap PID 1 relationship changed")
    with open(f"/proc/{namespace_init.pid}/status", "r", encoding="ascii") as stream:
        fields = {line.split(":", 1)[0]: line.split(":", 1)[1].split() for line in stream if ":" in line}
    if fields.get("NSpid", [])[-1:] != ["1"] or fields.get("PPid") != [str(bwrap_child.pid)]:
        raise RuntimeError("bubblewrap PID 1 namespace identity changed")
    if os.readlink(f"/proc/{namespace_init.pid}/ns/pid") != f"pid:[{namespace_inode}]":
        raise RuntimeError("bubblewrap PID namespace changed")


def collect_process(proc: subprocess.Popen, timeout: float, started: float | None = None, supervisor: ProcessSupervisor | None = None, namespace_init: OwnedProcess | None = None):
    assert proc.stdout is not None and proc.stderr is not None
    supervisor = supervisor or ProcessSupervisor()
    direct = next((item for item in supervisor.owned if item.process is proc), None) or supervisor.register_spawned(proc)
    stdout_data = bytearray()
    stderr_data = bytearray()
    streams = {proc.stdout.fileno(): stdout_data, proc.stderr.fileno(): stderr_data}
    deadline = (time.monotonic() if started is None else started) + timeout
    while True:
        if INTERRUPTED:
            if not supervisor.terminate():
                fail("interrupted process tree could not be confirmed stopped")
            raise InterruptedError("isolated job interrupted")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            if not supervisor.terminate():
                fail("timed out process tree could not be confirmed stopped")
            return bytes(stdout_data), bytes(stderr_data), 124
        supervisor.reap_ready()
        if direct.reaped and (namespace_init is None or namespace_init.ready()) and not streams:
            if supervisor.wait_empty(min(deadline, time.monotonic() + 0.02)):
                if INTERRUPTED:
                    raise InterruptedError("isolated job interrupted")
                return bytes(stdout_data), bytes(stderr_data), direct.exit_code
        descriptors = list(streams)
        descriptors.extend(item.pidfd for item in supervisor.owned if not item.reaped and not item.ready())
        if namespace_init is not None and not namespace_init.ready() and namespace_init.pidfd not in descriptors:
            descriptors.append(namespace_init.pidfd)
        if descriptors:
            ready = select.select(descriptors, [], [], min(0.05, remaining))[0]
        else:
            ready = []
            time.sleep(min(0.02, remaining))
        for descriptor in ready:
            if descriptor not in streams:
                continue
            chunk = os.read(descriptor, 65536)
            if not chunk:
                streams.pop(descriptor, None)
                continue
            target = streams[descriptor]
            if len(target) + len(chunk) > MAX_OUTPUT:
                if not supervisor.terminate():
                    fail("output-limited process tree could not be confirmed stopped")
                return bytes(stdout_data[:MAX_OUTPUT]), b"output limit exceeded", 125
            target.extend(chunk)


def fail_closed_hold() -> None:
    while True:
        time.sleep(3600)


def run_bwrap(mode: str, access: str, entries: list[dict], timeout_ms: int, bwrap: str, manifest: dict) -> dict:
    workspace = JobWorkspace()
    supervisor = ProcessSupervisor()
    filter_fd = None
    info_read = info_write = block_read = block_write = -1
    proc = None
    namespace_init = None
    launched = False
    stopped = True
    primary_error = None
    outcome = "setup"
    status = None
    stdout = stderr = b""
    try:
        try:
            for entry in entries:
                safe_write(workspace, entry, access)
            if mode == "diagnostics":
                if access == "project-only": workspace.create_policy_canary()
                external_secret, neighbor_secret = workspace.create_canaries()
                manifest["argv"] = diagnostic_command(access, external_secret, neighbor_secret)
            manifest["seccompSha256"] = None
            filter_fd = make_filter()
            filter_hash = hashlib.sha256(os.read(filter_fd, 1024 * 1024)).hexdigest()
            os.lseek(filter_fd, 0, os.SEEK_SET)
            manifest["seccompSha256"] = filter_hash
            raw_manifest = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("ascii")
            workspace.create_manifest(raw_manifest)
            if "manifest.json" not in workspace.owned:
                fail("manifest ownership registration missing")
            workspace.freeze()
            set_child_subreaper()
            verify_socket_denied(filter_fd)

            info_read, info_write = os.pipe()
            block_read, block_write = os.pipe()
            paths = ("/lib64", "/lib", "/lib/x86_64-linux-gnu", "/bin", "/work", "/work/main", "/tmp")
            argv = [
                bwrap,
                "--info-fd", str(info_write),
                "--block-fd", str(block_read),
                "--seccomp", str(filter_fd),
                "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
                "--new-session", "--die-with-parent", "--clearenv", "--tmpfs", "/",
            ]
            for target in paths:
                argv.extend(["--dir", target])
            for path in RUNTIME_FILES:
                resolved = os.path.realpath(path)
                argv.extend(["--ro-bind", resolved, path])
            argv.extend(["--dev", "/dev", "--size", "16777216", "--tmpfs", "/tmp"])
            argv.extend(["--" + ("ro-bind" if access == "read-only" else "bind"), workspace.project, "/work/main"])
            argv.extend(["--remount-ro", "/", "--chdir", "/work/main", "--setenv", "PATH", "/bin", "--setenv", "LANG", "C", "--setenv", "LC_ALL", "C"])
            if mode == "syntax":
                argv.extend(["--", "/bin/dash", "-n", "/work/main/check.sh"])
            elif mode == "diagnostics":
                argv.extend(["--", *manifest["argv"]])
            else:
                argv.extend(["--", "/bin/dash", "-c", "while :; do :; done"])
            started = time.monotonic()
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                close_fds=True,
                pass_fds=(filter_fd, info_write, block_read),
                start_new_session=True,
                preexec_fn=set_limits,
            )
            launched = True
            stopped = False
            direct = supervisor.register_spawned(proc)
            os.close(info_write)
            info_write = -1
            os.close(block_read)
            block_read = -1
            _info, namespace_init = read_bwrap_info(info_read, supervisor, direct, started + timeout_ms / 1000)
            if INTERRUPTED:
                raise InterruptedError("isolated job interrupted before namespace release")
            if time.monotonic() >= started + timeout_ms / 1000:
                raise JobTimeout("namespace initialization deadline exceeded")
            verify_namespace_init(namespace_init, direct, _info["pid-namespace"])
            if os.write(block_write, b"\x01") != 1:
                fail("bubblewrap namespace release failed")
            os.close(block_write)
            block_write = -1
            stdout, stderr, status = collect_process(proc, timeout_ms / 1000, started, supervisor, namespace_init)
            stopped = True
            outcome = "timeout" if status == 124 else "exit:" + str(status)
        except JobTimeout:
            outcome = "timeout"
            status = 124
        except BaseException as error:
            primary_error = error
            outcome = type(error).__name__ + ": " + str(error)

        if launched and not stopped:
            try:
                stopped = supervisor.terminate()
            except BaseException:
                stopped = False
        if not stopped:
            fail_closed_hold()

        export = primary_error is None and status != 124
        files = workspace.finalize(outcome, access, mode, export)
        if primary_error is not None:
            raise primary_error
        return {"exitCode": status, "stdout": stdout.decode("utf-8", "replace"),
                "stderr": stderr.decode("utf-8", "replace"), "files": files}
    finally:
        for descriptor in (info_read, info_write, block_read, block_write):
            if descriptor >= 0:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
        if filter_fd is not None:
            os.close(filter_fd)
        supervisor.close()


def set_limits() -> None:
    limits = (
        (resource.RLIMIT_CPU, (121, 121)),
        (resource.RLIMIT_AS, (256 * 1024 * 1024, 256 * 1024 * 1024)),
        (resource.RLIMIT_FSIZE, (16 * 1024 * 1024, 16 * 1024 * 1024)),
        (resource.RLIMIT_NOFILE, (32, 32)),
        (resource.RLIMIT_CORE, (0, 0)),
    )
    for kind, values in limits:
        resource.setrlimit(kind, values)


def main() -> int:
    response = None
    try:
        set_parent_death_signal()
        worker_digest = sys.argv[1] if len(sys.argv) == 2 else ""
        if len(worker_digest) != 64 or any(char not in "0123456789abcdef" for char in worker_digest):
            fail("invalid worker digest")
        job = json.loads(read_frame(sys.stdin.buffer))
        mode, access, files, timeout_ms = validate_job(job)
        check_interrupted()
        bwrap = bwrap_runtime()
        manifest = runtime_manifest(worker_digest, bwrap, files, mode, access)
        response = run_bwrap(mode, access, files, timeout_ms, bwrap, manifest)
    except BaseException as error:
        if isinstance(error, OwnershipAnomaly):
            response = {"error": type(error).__name__ + ": " + str(error), "manualReview": True,
                        "originalOutcome": error.original_outcome, "workspace": error.workspace}
        else:
            response = {"error": type(error).__name__ + ": " + str(error)}
    try:
        sys.stdout.buffer.write(frame(response or {"error": "empty result"}))
        sys.stdout.buffer.flush()
        return 0
    except BrokenPipeError:
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
