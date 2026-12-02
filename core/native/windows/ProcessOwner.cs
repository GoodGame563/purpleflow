using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using System.Web.Script.Serialization;

namespace PurpleFlow.ProcessOwner
{
    internal sealed class StartRequest
    {
        public int protocol { get; set; }
        public string requestId { get; set; }
        public string executable { get; set; }
        public string cwd { get; set; }
        public string[] argv { get; set; }
        public Dictionary<string, string> env { get; set; }
        public int timeoutMs { get; set; }
        public int maxBytes { get; set; }
    }

    internal sealed class DoneMessage
    {
        public string requestId { get; set; }
        public int? code { get; set; }
        public int? exitCode { get; set; }
        public string localStop { get; set; }
        public string stopReason { get; set; }
        public string errorCode { get; set; }
    }

    internal sealed class SafeKernelHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public SafeKernelHandle() : base(true) { }
        public SafeKernelHandle(IntPtr handle, bool ownsHandle = true) : base(ownsHandle) { SetHandle(handle); }
        protected override bool ReleaseHandle() { return Native.CloseHandle(handle); }
    }

    internal static class Native
    {
        internal const uint CREATE_SUSPENDED = 0x00000004;
        internal const uint CREATE_NO_WINDOW = 0x08000000;
        internal const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        internal const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        internal const uint STARTF_USESTDHANDLES = 0x00000100;
        internal const uint HANDLE_FLAG_INHERIT = 0x00000001;
        internal const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        internal const int JobObjectExtendedLimitInformation = 9;
        internal const int JobObjectBasicAccountingInformation = 1;
        internal const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
        internal const int PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000D;
        internal const uint WAIT_OBJECT_0 = 0;
        internal const uint WAIT_FAILED = 0xffffffff;

        [StructLayout(LayoutKind.Sequential)] internal struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct IO_COUNTERS
        { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
        [StructLayout(LayoutKind.Sequential)] internal struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] internal struct STARTUPINFO
        {
            public uint cb; public string lpReserved, lpDesktop, lpTitle; public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public ushort wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct STARTUPINFOEX
        { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
        [StructLayout(LayoutKind.Sequential)] internal struct PROCESS_INFORMATION
        { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }
        [StructLayout(LayoutKind.Sequential)] internal struct SECURITY_ATTRIBUTES
        { public int nLength; public IntPtr lpSecurityDescriptor; [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle; }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] internal static extern SafeKernelHandle CreateJobObjectW(IntPtr attrs, string name);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetInformationJobObject(SafeKernelHandle job, int infoClass, IntPtr info, uint infoLength);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool QueryInformationJobObject(SafeKernelHandle job, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, uint infoLength, IntPtr returnedLength);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool TerminateJobObject(SafeKernelHandle job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool IsProcessInJob(SafeKernelHandle process, SafeKernelHandle job, out bool result);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint ResumeThread(SafeKernelHandle thread);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint WaitForSingleObject(SafeKernelHandle handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetExitCodeProcess(SafeKernelHandle process, out uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetHandleInformation(SafeKernelHandle handle, uint mask, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CreatePipe(out SafeKernelHandle readPipe, out SafeKernelHandle writePipe, ref SECURITY_ATTRIBUTES attrs, uint size);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref UIntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CreateProcessW(string applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, byte[] environment, string currentDirectory, ref STARTUPINFOEX startupInfo, out PROCESS_INFORMATION processInformation);
        internal static Exception Win32(string code) { return new InvalidOperationException(code + ":" + Marshal.GetLastWin32Error().ToString()); }
    }

    internal static class Program
    {
        const byte START = 1, INPUT = 2, STOP = 3, READY = 4, STDOUT = 5, STDERR = 6, DONE = 7;
        const int MAX_FRAME = 1024 * 1024;
        static readonly Stream ControlIn = Console.OpenStandardInput();
        static readonly Stream ControlOut = Console.OpenStandardOutput();
        static readonly object OutputLock = new object();
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MAX_FRAME };
        static int stdoutBytes;
        static int stderrBytes;
        static volatile bool limitReached;
        static volatile bool stopRequested;
        static string stopReason;
        static string stage = "BOOT";
        static string activeRequestId;

        static int Main()
        {
            try { Execute(); return 0; }
            catch (Exception ex)
            {
                SendDone(new DoneMessage { requestId = activeRequestId, localStop = "unverified", errorCode = SafeError(ex) });
                return 2;
            }
        }

        static string SafeError(Exception ex)
        {
            // Error messages intentionally contain only internal operation codes, never command or environment values.
            var message = ex.Message ?? "OWNER_INTERNAL";
            var colon = message.IndexOf(':');
            var code = colon < 0 ? message : message.Substring(0, colon);
            if (code.Length > 0 && code.Length <= 80 && code.All(c => (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_')) return code;
            return "OWNER_INTERNAL_" + stage + "_" + ex.GetType().Name;
        }
        static byte[] ReadFrame(Stream stream, int maximum)
        {
            int kind = stream.ReadByte(); if (kind < 0) return null;
            byte[] len = ReadExact(stream, 4); uint size = BitConverter.ToUInt32(len, 0);
            if (size > maximum) throw new InvalidDataException("FRAME_TOO_LARGE");
            byte[] payload = ReadExact(stream, (int)size);
            if (kind == STOP && size != 0) throw new InvalidDataException("BAD_STOP_FRAME");
            return new byte[] { (byte)kind }.Concat(payload).ToArray();
        }
        static byte[] ReadExact(Stream stream, int size)
        {
            byte[] result = new byte[size]; int offset = 0;
            while (offset < size) { int n = stream.Read(result, offset, size - offset); if (n == 0) throw new EndOfStreamException("CONTROL_EOF"); offset += n; }
            return result;
        }
        static byte[] Payload(byte[] frame) { return frame.Skip(1).ToArray(); }
        static void Send(byte kind, byte[] bytes)
        {
            lock (OutputLock)
            {
                ControlOut.WriteByte(kind); ControlOut.Write(BitConverter.GetBytes((uint)bytes.Length), 0, 4); if (bytes.Length > 0) ControlOut.Write(bytes, 0, bytes.Length); ControlOut.Flush();
            }
        }
        static void SendDone(DoneMessage done) { try { Send(DONE, new UTF8Encoding(false, true).GetBytes(Json.Serialize(done))); } catch { } }

        static void Execute()
        {
            stage = "CREATE_JOB";
            using (var job = Native.CreateJobObjectW(IntPtr.Zero, null))
            {
                if (job.IsInvalid) throw Native.Win32("CREATE_JOB_FAILED");
                var limits = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                limits.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                IntPtr limitsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(limits));
                try { Marshal.StructureToPtr(limits, limitsPtr, false); if (!Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, limitsPtr, (uint)Marshal.SizeOf(limits))) throw Native.Win32("SET_JOB_LIMITS_FAILED"); }
                finally { Marshal.FreeHGlobal(limitsPtr); }
                stage = "WAIT_START"; Send(READY, new byte[] { 1 });
                var startFrame = ReadFrame(ControlIn, MAX_FRAME);
                if (startFrame == null || startFrame[0] != START) throw new InvalidDataException("START_REQUIRED");
                stage = "PARSE_START";
                var request = ParseStart(new UTF8Encoding(false, true).GetString(Payload(startFrame)));
                activeRequestId = request == null ? null : request.requestId;
                Validate(request);
                RunChild(job, request);
            }
        }

        static StartRequest ParseStart(string json)
        {
            var data = Json.DeserializeObject(json) as Dictionary<string, object>;
            if (data == null) throw new InvalidDataException("BAD_START");
            var request = new StartRequest();
            object value;
            if (data.TryGetValue("protocol", out value)) request.protocol = Convert.ToInt32(value);
            if (data.TryGetValue("requestId", out value)) request.requestId = value as string;
            if (data.TryGetValue("executable", out value)) request.executable = value as string;
            if (data.TryGetValue("cwd", out value)) request.cwd = value as string;
            if (data.TryGetValue("timeoutMs", out value)) request.timeoutMs = Convert.ToInt32(value);
            if (data.TryGetValue("maxBytes", out value)) request.maxBytes = Convert.ToInt32(value);
            object[] argv;
            if (data.TryGetValue("argv", out value))
            {
                argv = value as object[];
                if (argv != null) request.argv = argv.Select(x => x as string).ToArray();
            }
            var rawEnv = data.ContainsKey("env") ? data["env"] as Dictionary<string, object> : null;
            if (rawEnv != null) request.env = rawEnv.ToDictionary(x => x.Key, x => x.Value as string);
            return request;
        }

        static void Validate(StartRequest r)
        {
            if (r == null || r.protocol != 1 || String.IsNullOrWhiteSpace(r.requestId) || r.requestId.Length > 80) throw new InvalidDataException("BAD_START");
            if (String.IsNullOrWhiteSpace(r.executable) || !Path.IsPathRooted(r.executable) || !File.Exists(r.executable)) throw new InvalidDataException("BAD_EXECUTABLE");
            if (String.IsNullOrWhiteSpace(r.cwd) || !Path.IsPathRooted(r.cwd) || !Directory.Exists(r.cwd)) throw new InvalidDataException("BAD_CWD");
            if (r.argv == null || r.argv.Length > 256 || r.argv.Any(x => x == null || x.IndexOf('\0') >= 0)) throw new InvalidDataException("BAD_ARGV");
            if (r.timeoutMs < 1 || r.timeoutMs > 24 * 60 * 60 * 1000 || r.maxBytes < 1 || r.maxBytes > MAX_FRAME) throw new InvalidDataException("BAD_LIMITS");
            var env = r.env ?? new Dictionary<string, string>();
            foreach (var item in env) if (item.Key.IndexOf('=') >= 0 || item.Key.IndexOf('\0') >= 0 || item.Value == null || item.Value.IndexOf('\0') >= 0) throw new InvalidDataException("BAD_ENV");
        }

        static void RunChild(SafeKernelHandle job, StartRequest request)
        {
            SafeKernelHandle childStdin = null, parentStdin = null, parentStdout = null, childStdout = null, parentStderr = null, childStderr = null;
            IntPtr attributeList = IntPtr.Zero; UIntPtr attrSize = UIntPtr.Zero; IntPtr jobList = IntPtr.Zero; IntPtr handleList = IntPtr.Zero;
            SafeKernelHandle process = null, thread = null;
            bool attrsInitialized = false; bool started = false; bool verified = false; int? exitCode = null;
            var elapsed = Stopwatch.StartNew();
            try
            {
                stage = "CREATE_PIPES";
                var sa = new Native.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)), bInheritHandle = true };
                if (!Native.CreatePipe(out childStdin, out parentStdin, ref sa, 0) || !Native.CreatePipe(out parentStdout, out childStdout, ref sa, 0) || !Native.CreatePipe(out parentStderr, out childStderr, ref sa, 0)) throw Native.Win32("CREATE_PIPE_FAILED");
                foreach (var h in new[] { parentStdin, parentStdout, parentStderr }) if (!Native.SetHandleInformation(h, Native.HANDLE_FLAG_INHERIT, 0)) throw Native.Win32("PIPE_NONINHERIT_FAILED");

                stage = "INIT_ATTRIBUTES";
                stage = "ATTR_SIZE_QUERY";
                if (Native.InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attrSize) || Marshal.GetLastWin32Error() != 122) throw new InvalidOperationException("ATTR_SIZE_QUERY_FAILED");
                stage = "ATTR_SIZE_READ"; int attrBytes = checked((int)attrSize.ToUInt64());
                attributeList = Marshal.AllocHGlobal(attrBytes);
                stage = "ATTR_LIST_BUILD"; if (!Native.InitializeProcThreadAttributeList(attributeList, 2, 0, ref attrSize)) throw Native.Win32("ATTR_LIST_INIT_FAILED");
                attrsInitialized = true;
                jobList = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobList, job.DangerousGetHandle());
                if (!Native.UpdateProcThreadAttribute(attributeList, 0, new IntPtr(Native.PROC_THREAD_ATTRIBUTE_JOB_LIST), jobList, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw Native.Win32("JOB_LIST_ATTRIBUTE_FAILED");
                handleList = Marshal.AllocHGlobal(IntPtr.Size * 3);
                Marshal.WriteIntPtr(handleList, 0, childStdin.DangerousGetHandle()); Marshal.WriteIntPtr(handleList, IntPtr.Size, childStdout.DangerousGetHandle()); Marshal.WriteIntPtr(handleList, IntPtr.Size * 2, childStderr.DangerousGetHandle());
                if (!Native.UpdateProcThreadAttribute(attributeList, 0, new IntPtr(Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST), handleList, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) throw Native.Win32("HANDLE_LIST_ATTRIBUTE_FAILED");

                var info = new Native.STARTUPINFOEX();
                info.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
                info.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
                info.StartupInfo.hStdInput = childStdin.DangerousGetHandle(); info.StartupInfo.hStdOutput = childStdout.DangerousGetHandle(); info.StartupInfo.hStdError = childStderr.DangerousGetHandle(); info.lpAttributeList = attributeList;
                stage = "CREATE_PROCESS"; var cmd = new StringBuilder(Quote(request.executable) + " " + String.Join(" ", request.argv.Select(Quote)));
                var envBlock = BuildEnvironment(request.env);
                Native.PROCESS_INFORMATION pi;
                if (!Native.CreateProcessW(request.executable, cmd, IntPtr.Zero, IntPtr.Zero, true, Native.CREATE_SUSPENDED | Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_UNICODE_ENVIRONMENT | Native.CREATE_NO_WINDOW, envBlock, request.cwd, ref info, out pi)) throw Native.Win32("CREATE_PROCESS_FAILED");
                process = new SafeKernelHandle(pi.hProcess); thread = new SafeKernelHandle(pi.hThread);
                childStdin.Dispose(); childStdin = null; childStdout.Dispose(); childStdout = null; childStderr.Dispose(); childStderr = null;
                stage = "VERIFY_JOB"; bool inJob;
                if (!Native.IsProcessInJob(process, job, out inJob)) throw Native.Win32("VERIFY_JOB_FAILED");
                if (!inJob) throw new InvalidOperationException("PROCESS_NOT_IN_JOB");
                if (Native.ResumeThread(thread) == UInt32.MaxValue) throw Native.Win32("RESUME_FAILED");
                started = true;

                var stdinFile = new SafeFileHandle(parentStdin.DangerousGetHandle(), true); parentStdin.SetHandleAsInvalid(); parentStdin.Dispose(); parentStdin = null;
                var stdoutFile = new SafeFileHandle(parentStdout.DangerousGetHandle(), true); parentStdout.SetHandleAsInvalid(); parentStdout.Dispose(); parentStdout = null;
                var stderrFile = new SafeFileHandle(parentStderr.DangerousGetHandle(), true); parentStderr.SetHandleAsInvalid(); parentStderr.Dispose(); parentStderr = null;
                var stdinStream = new FileStream(stdinFile, FileAccess.Write, 4096, false);
                var stdoutStream = new FileStream(stdoutFile, FileAccess.Read, 65536, false);
                var stderrStream = new FileStream(stderrFile, FileAccess.Read, 65536, false);
                stage = "PUMP"; var stdoutTask = Pump(stdoutStream, STDOUT, request.maxBytes);
                var stderrTask = Pump(stderrStream, STDERR, request.maxBytes);
                Task.Run(() => ReadControls(stdinStream, request));

                while (elapsed.ElapsedMilliseconds < request.timeoutMs && !limitReached && !stopRequested)
                {
                    int active = Active(job);
                    if (active == 0) break;
                    Thread.Sleep(10);
                }
                if (elapsed.ElapsedMilliseconds >= request.timeoutMs && stopReason == null) { stopReason = "TIMEOUT"; stopRequested = true; }
                if (limitReached && stopReason == null) stopReason = "LIMIT";
                if (stopRequested && Active(job) > 0)
                {
                    if (!Native.TerminateJobObject(job, 0xE0000001)) throw Native.Win32("TERMINATE_JOB_FAILED");
                }
                var cleanup = Stopwatch.StartNew();
                while (Active(job) != 0 && cleanup.Elapsed < TimeSpan.FromSeconds(5)) Thread.Sleep(10);
                verified = Active(job) == 0;
                if (!verified) throw new InvalidOperationException("JOB_NOT_EMPTY");
                uint processWait = Native.WaitForSingleObject(process, 0);
                if (processWait == Native.WAIT_FAILED) throw Native.Win32("WAIT_PROCESS_FAILED");
                if (processWait != Native.WAIT_OBJECT_0) throw new InvalidOperationException("PROCESS_EXIT_UNVERIFIED");
                uint code; if (!Native.GetExitCodeProcess(process, out code)) throw Native.Win32("GET_EXIT_CODE_FAILED"); exitCode = unchecked((int)code);
                if (parentStdin != null) parentStdin.Dispose(); parentStdin = null;
                if (!Task.WaitAll(new[] { stdoutTask, stderrTask }, 5000)) throw new InvalidOperationException("OUTPUT_DRAIN_TIMEOUT");
                if (stopReason == null && limitReached) stopReason = "LIMIT";
                if (stopReason == null && elapsed.ElapsedMilliseconds >= request.timeoutMs) stopReason = "TIMEOUT";
                SendDone(new DoneMessage { requestId = request.requestId, exitCode = exitCode, code = stopReason == null ? exitCode : null, localStop = verified ? "verified" : "unverified", stopReason = stopReason });
            }
            catch
            {
                if (started && Active(job) > 0) Native.TerminateJobObject(job, 0xE0000001);
                var cleanup = Stopwatch.StartNew(); while (Active(job) > 0 && cleanup.Elapsed < TimeSpan.FromSeconds(5)) Thread.Sleep(10);
                verified = Active(job) == 0;
                throw;
            }
            finally
            {
                if (childStdin != null) childStdin.Dispose(); if (parentStdin != null) parentStdin.Dispose(); if (parentStdout != null) parentStdout.Dispose(); if (childStdout != null) childStdout.Dispose(); if (parentStderr != null) parentStderr.Dispose(); if (childStderr != null) childStderr.Dispose();
                if (process != null) process.Dispose(); if (thread != null) thread.Dispose();
                if (attrsInitialized) Native.DeleteProcThreadAttributeList(attributeList);
                if (attributeList != IntPtr.Zero) Marshal.FreeHGlobal(attributeList);
                if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
                if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
            }
        }

        static void ReadControls(Stream childInput, StartRequest request)
        {
            try
            {
                var frame = ReadFrame(ControlIn, MAX_FRAME);
                if (frame == null) { stopReason = "EOF"; stopRequested = true; return; }
                if (frame[0] == STOP) { stopReason = "STOP"; stopRequested = true; return; }
                if (frame[0] != INPUT) throw new InvalidDataException("INPUT_REQUIRED");
                var bytes = Payload(frame);
                Task.Run(() =>
                {
                    try { childInput.Write(bytes, 0, bytes.Length); childInput.Flush(); }
                    catch { if (stopReason == null) stopReason = "CONTROL_ERROR"; stopRequested = true; }
                    finally { try { childInput.Dispose(); } catch { } }
                });
                while (true)
                {
                    frame = ReadFrame(ControlIn, MAX_FRAME);
                    if (frame == null) { stopReason = "EOF"; stopRequested = true; return; }
                    if (frame[0] != STOP) throw new InvalidDataException("BAD_CONTROL_FRAME");
                    stopReason = "STOP"; stopRequested = true; return;
                }
            }
            catch { stopReason = "CONTROL_ERROR"; stopRequested = true; }
            finally { try { childInput.Dispose(); } catch { } }
        }
        static async Task Pump(Stream input, byte kind, int maxBytes)
        {
            byte[] buffer = new byte[65536]; int n;
            while ((n = await input.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
            {
                int next = kind == STDOUT ? Interlocked.Add(ref stdoutBytes, n) : Interlocked.Add(ref stderrBytes, n);
                if (next > maxBytes) { limitReached = true; stopRequested = true; stopReason = "LIMIT"; continue; }
                Send(kind, buffer.Take(n).ToArray());
            }
            input.Dispose();
        }
        static int Active(SafeKernelHandle job)
        {
            Native.JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
            if (!Native.QueryInformationJobObject(job, Native.JobObjectBasicAccountingInformation, out info, (uint)Marshal.SizeOf(typeof(Native.JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) throw Native.Win32("QUERY_JOB_FAILED");
            return (int)info.ActiveProcesses;
        }
        static byte[] BuildEnvironment(Dictionary<string, string> values)
        {
            var result = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var key in new[] { "SystemRoot", "TEMP", "TMP", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE" })
            {
                string value; if (values != null && values.TryGetValue(key, out value)) result[key] = value;
            }
            var block = String.Join("\0", result.Select(x => x.Key + "=" + x.Value)) + "\0\0";
            return Encoding.Unicode.GetBytes(block);
        }
        static string Quote(string arg)
        {
            if (arg == null) throw new InvalidDataException("BAD_ARGV");
            if (arg.Length > 0 && !arg.Any(c => Char.IsWhiteSpace(c) || c == '"')) return arg;
            var b = new StringBuilder("\""); int slashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { b.Append('\\', slashes * 2 + 1).Append('"'); slashes = 0; continue; }
                b.Append('\\', slashes).Append(c); slashes = 0;
            }
            b.Append('\\', slashes * 2).Append('"'); return b.ToString();
        }
    }
}
