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
    _, status = os.waitpid(pid, 0)
    if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0:
        fail("seccomp socket denial probe failed")


def safe_write(root: str, entry: dict, access: str) -> None:
    current = root
    for part in entry["path"].split("/")[:-1]:
        current = os.path.join(current, part)
        try:
            os.mkdir(current, 0o700)
        except FileExistsError:
            info = os.lstat(current)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
                fail("unsafe input directory")
    target = os.path.join(root, entry["path"])
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(target, flags, 0o600)
    try:
        with os.fdopen(fd, "wb", closefd=False) as out:
            out.write(entry["bytes"])
            out.flush()
        os.fchmod(fd, 0o400 if access == "read-only" else 0o600)
    finally:
        os.close(fd)


def output_files(root: str) -> list[dict]:
    result = []
    total = 0
    for parent, directories, filenames in os.walk(root, topdown=True, followlinks=False):
        directories.sort()
        filenames.sort()
        for name in list(directories):
            info = os.lstat(os.path.join(parent, name))
            if not stat.S_ISDIR(info.st_mode) or info.st_nlink < 2:
                fail("invalid output directory")
        for name in filenames:
            path = os.path.join(parent, name)
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
                fail("invalid output entry")
            relative = os.path.relpath(path, root).replace(os.sep, "/")
            valid_path(relative)
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            try:
                opened = os.fstat(fd)
                if (opened.st_dev, opened.st_ino, opened.st_nlink) != (info.st_dev, info.st_ino, 1):
                    fail("output changed during validation")
                chunks = []
                size = 0
                while True:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_FILE_BYTES:
                        fail("output file exceeds limit")
                    chunks.append(chunk)
            finally:
                os.close(fd)
            total += size
            if total > MAX_TOTAL_BYTES:
                fail("job output exceeds limit")
            content = b"".join(chunks)
            result.append({"repoId": "main", "path": relative, "sha256": hashlib.sha256(content).hexdigest(), "bytes": base64.b64encode(content).decode("ascii")})
            if len(result) > MAX_FILES:
                fail("too many output files")
    return result


def run_bwrap(mode: str, access: str, entries: list[dict], timeout_ms: int, bwrap: str, manifest: dict, manifest_path: str) -> dict:
    project = tempfile.mkdtemp(prefix="harness-wsl-project-")
    os.chmod(project, 0o700)
    scratch = tempfile.mkdtemp(prefix="harness-wsl-scratch-")
    os.chmod(scratch, 0o700)
    external = os.path.join(scratch, "external-canary")
    neighbor = os.path.join(scratch, "neighbor")
    if mode == "diagnostics":
        os.mkdir(external, 0o700)
        os.mkdir(neighbor, 0o700)
        for directory in (external, neighbor):
            with open(os.path.join(directory, "secret"), "xb") as canary:
                canary.write(b"OUTSIDE-CANARY-MUST-STAY-UNCHANGED")
        manifest["argv"] = diagnostic_command(access, os.path.join(external, "secret"), os.path.join(neighbor, "secret"))
    manifest["seccompSha256"] = None
    try:
        for entry in entries:
            safe_write(project, entry, access)
        filter_fd = make_filter()
        try:
            filter_hash = hashlib.sha256(os.read(filter_fd, 1024 * 1024)).hexdigest()
            os.lseek(filter_fd, 0, os.SEEK_SET)
            manifest["seccompSha256"] = filter_hash
            raw_manifest = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("ascii")
            digest = hashlib.sha256(raw_manifest).hexdigest()
            with open(manifest_path, "xb") as output:
                output.write(raw_manifest)
            os.chmod(manifest_path, 0o400)
            with open(manifest_path, "rb") as source:
                if hashlib.sha256(source.read()).hexdigest() != digest:
                    fail("job manifest digest mismatch")
            verify_socket_denied(filter_fd)
            paths = [
                ("/lib64", None),
                ("/lib", None),
                ("/lib/x86_64-linux-gnu", None),
                ("/bin", None),
                ("/work", None),
                ("/work/main", None),
                ("/tmp", None),
            ]
            argv = [bwrap, "--seccomp", str(filter_fd), "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--clearenv", "--tmpfs", "/"]
            for target, _ in paths:
                argv.extend(["--dir", target])
            for path in RUNTIME_FILES:
                resolved = os.path.realpath(path)
                argv.extend(["--ro-bind", resolved, path])
            argv.extend(["--dev", "/dev", "--size", "16777216", "--tmpfs", "/tmp"])
            argv.extend(["--" + ("ro-bind" if access == "read-only" else "bind"), project, "/work/main"])
            argv.extend(["--remount-ro", "/", "--chdir", "/work/main", "--setenv", "PATH", "/bin", "--setenv", "LANG", "C", "--setenv", "LC_ALL", "C"])
            if mode == "syntax":
                argv.extend(["--", "/bin/dash", "-n", "/work/main/check.sh"])
            elif mode == "diagnostics":
                # This fixed diagnostic command has no caller-supplied arguments.
                argv.extend(["--", *manifest["argv"]])
            else:
                # This fixed CPU loop exists only to qualify wall-time supervision.
                argv.extend(["--", "/bin/dash", "-c", "while :; do :; done"])
            started = time.monotonic()
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                close_fds=True,
                pass_fds=(filter_fd,),
                start_new_session=True,
                preexec_fn=set_limits,
            )
            try:
                stdout, stderr, status = collect_process(proc, timeout_ms / 1000, started)
            except BaseException:
                kill_process_group(proc)
                raise
            output = output_files(project)
            if access == "read-only":
                original = {entry["path"]: entry["sha256"] for entry in entries}
                current = {entry["path"]: entry["sha256"] for entry in output}
                if current != original:
                    fail("read-only project changed")
            if mode == "diagnostics":
                for directory in (external, neighbor):
                    with open(os.path.join(directory, "secret"), "rb") as canary:
                        if canary.read() != b"OUTSIDE-CANARY-MUST-STAY-UNCHANGED":
                            fail("external canary changed")
            return {"exitCode": status, "stdout": stdout.decode("utf-8", "replace"), "stderr": stderr.decode("utf-8", "replace"), "files": output}
        finally:
            os.close(filter_fd)
    finally:
        import shutil
        shutil.rmtree(project, ignore_errors=True)
        shutil.rmtree(scratch, ignore_errors=True)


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


def process_group_exists(process_group: int) -> bool:
    try:
        os.killpg(process_group, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def reap_group_until(proc: subprocess.Popen, deadline: float) -> bool:
    while True:
        proc.poll()
        if not process_group_exists(proc.pid):
            return proc.returncode is not None
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(0.02, remaining))


def kill_process_group(proc: subprocess.Popen) -> None:
    process_group = proc.pid
    if process_group <= 1:
        fail("refusing to signal an invalid process group")
    if process_group_exists(process_group):
        try:
            os.killpg(process_group, signal.SIGTERM)
        except ProcessLookupError:
            pass
    if reap_group_until(proc, time.monotonic() + 0.35):
        return
    if process_group_exists(process_group):
        try:
            os.killpg(process_group, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if not reap_group_until(proc, time.monotonic() + 1.0):
        fail("unable to confirm isolated process group stopped")


def collect_process(proc: subprocess.Popen, timeout: float, started: float | None = None):
    assert proc.stdout is not None and proc.stderr is not None
    stdout_data = bytearray()
    stderr_data = bytearray()
    streams = {proc.stdout.fileno(): stdout_data, proc.stderr.fileno(): stderr_data}
    deadline = (time.monotonic() if started is None else started) + timeout
    while streams or proc.poll() is None:
        if INTERRUPTED:
            kill_process_group(proc)
            raise InterruptedError("isolated job interrupted")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            kill_process_group(proc)
            return bytes(stdout_data), bytes(stderr_data), 124
        ready, _, _ = select.select(list(streams), [], [], min(0.05, remaining)) if streams else ([], [], [])
        if not streams and proc.poll() is None:
            time.sleep(min(0.05, remaining))
        for descriptor in ready:
            chunk = os.read(descriptor, 65536)
            if not chunk:
                streams.pop(descriptor, None)
                continue
            target = streams[descriptor]
            if len(target) + len(chunk) > MAX_OUTPUT:
                kill_process_group(proc)
                return bytes(stdout_data[:MAX_OUTPUT]), b"output limit exceeded", 125
            target.extend(chunk)
    status = proc.poll()
    if status is None:
        fail("isolated process exit was not confirmed")
    if INTERRUPTED:
        kill_process_group(proc)
        raise InterruptedError("isolated job interrupted")
    if process_group_exists(proc.pid):
        kill_process_group(proc)
        fail("isolated descendants remained after leader exit")
    return bytes(stdout_data), bytes(stderr_data), status


def main() -> int:
    response = None
    try:
        worker_digest = sys.argv[1] if len(sys.argv) == 2 else ""
        if len(worker_digest) != 64 or any(char not in "0123456789abcdef" for char in worker_digest):
            fail("invalid worker digest")
        job = json.loads(read_frame(sys.stdin.buffer))
        mode, access, files, timeout_ms = validate_job(job)
        check_interrupted()
        bwrap = bwrap_runtime()
        manifest_path = os.path.join(tempfile.gettempdir(), "harness-runtime-manifest-" + str(os.getpid()))
        manifest = runtime_manifest(worker_digest, bwrap, files, mode, access)
        response = run_bwrap(mode, access, files, timeout_ms, bwrap, manifest, manifest_path)
    except BaseException as error:
        response = {"error": type(error).__name__ + ": " + str(error)}
    try:
        sys.stdout.buffer.write(frame(response or {"error": "empty result"}))
        sys.stdout.buffer.flush()
        return 0
    except BrokenPipeError:
        return 1
    finally:
        if "manifest_path" in locals():
            try:
                os.unlink(manifest_path)
            except FileNotFoundError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
