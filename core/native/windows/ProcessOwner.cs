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

    internal sealed class JsonStructureValidator
    {
        readonly string text;
        readonly JavaScriptSerializer serializer;
        int index;

        internal JsonStructureValidator(string value, JavaScriptSerializer json)
        {
            text = value ?? "";
            serializer = json;
        }

        internal void Validate()
        {
            Value(1);
            White();
            if (index != text.Length) Fail();
        }

        void White() { while (index < text.Length && (text[index] == ' ' || text[index] == '\t' || text[index] == '\r' || text[index] == '\n')) index++; }
        void Fail() { throw new InvalidDataException("BAD_START"); }
        bool Take(char c) { if (index < text.Length && text[index] == c) { index++; return true; } return false; }

        void Value(int depth)
        {
            White();
            if (index >= text.Length) Fail();
            char c = text[index];
            if (c == '{' || c == '[')
            {
                if (depth > 2) Fail();
                if (c == '{') Object(depth);
                else Array(depth);
            }
            else if (c == '"') StringToken();
            else if (c == 't') Literal("true");
            else if (c == 'f') Literal("false");
            else if (c == 'n') Literal("null");
            else if (c == '-' || (c >= '0' && c <= '9')) Number();
            else Fail();
        }

        void Object(int depth)
        {
            index++;
            White();
            var keys = new HashSet<string>(StringComparer.Ordinal);
            if (Take('}')) return;
            while (true)
            {
                White();
                if (index >= text.Length || text[index] != '"') Fail();
                string key = serializer.Deserialize<string>(StringToken());
                if (!keys.Add(key)) Fail();
                White();
                if (!Take(':')) Fail();
                Value(depth + 1);
                White();
                if (Take('}')) return;
                if (!Take(',')) Fail();
            }
        }

        void Array(int depth)
        {
            index++;
            White();
            if (Take(']')) return;
            while (true)
            {
                Value(depth + 1);
                White();
                if (Take(']')) return;
                if (!Take(',')) Fail();
            }
        }

        string StringToken()
        {
            int start = index;
            if (!Take('"')) Fail();
            while (index < text.Length)
            {
                char c = text[index++];
                if (c == '"') return text.Substring(start, index - start);
                if (c < 0x20) Fail();
                if (c == '\\')
                {
                    if (index >= text.Length) Fail();
                    char escaped = text[index++];
                    if (escaped == 'u')
                    {
                        for (int n = 0; n < 4; n++)
                        {
                            if (index >= text.Length) Fail();
                            char hex = text[index++];
                            if (!((hex >= '0' && hex <= '9') || (hex >= 'A' && hex <= 'F') || (hex >= 'a' && hex <= 'f'))) Fail();
                        }
                    }
                    else if (escaped != '"' && escaped != '\\' && escaped != '/' && escaped != 'b' && escaped != 'f' && escaped != 'n' && escaped != 'r' && escaped != 't') Fail();
                }
            }
            Fail();
            return null;
        }

        void Number()
        {
            Take('-');
            if (Take('0'))
            {
                if (index < text.Length && text[index] >= '0' && text[index] <= '9') Fail();
            }
            else
            {
                if (index >= text.Length || text[index] < '1' || text[index] > '9') Fail();
                while (index < text.Length && text[index] >= '0' && text[index] <= '9') index++;
            }
            if (Take('.'))
            {
                if (index >= text.Length || text[index] < '0' || text[index] > '9') Fail();
                while (index < text.Length && text[index] >= '0' && text[index] <= '9') index++;
            }
            if (Take('e') || Take('E'))
            {
                if (!Take('+')) Take('-');
                if (index >= text.Length || text[index] < '0' || text[index] > '9') Fail();
                while (index < text.Length && text[index] >= '0' && text[index] <= '9') index++;
            }
        }

        void Literal(string value)
        {
            if (index + value.Length > text.Length || String.CompareOrdinal(text, index, value, 0, value.Length) != 0) Fail();
            index += value.Length;
        }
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
        internal const int JobObjectBasicProcessIdList = 3;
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
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool QueryInformationJobObject(SafeKernelHandle job, int infoClass, IntPtr info, uint infoLength, out uint returnedLength);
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
        static readonly object StopLock = new object();
        static string limitStream;
        static volatile bool limitReached;
        static volatile bool stopRequested;
        static string stopReason;
        static string stopRequestReason;
        static string terminalLimitStream;
        static bool stopApplicationClosed;
        static bool terminal;

        static void RequestStop(string reason)
        {
            lock (StopLock)
            {
                if (terminal || stopApplicationClosed) return;
                if (stopRequestReason == null) stopRequestReason = reason;
                stopRequested = true;
            }
        }

        static void RecordLimit(byte kind)
        {
            lock (StopLock)
            {
                if (terminal) return;
                if (!limitReached)
                {
                    limitStream = kind == STDOUT ? "stdout" : "stderr";
                    limitReached = true;
                }
                if (stopReason == null) stopReason = "LIMIT";
                stopRequested = true;
            }
        }

        static string RequestedStopReason()
        {
            lock (StopLock)
            {
                if (terminal || stopApplicationClosed) return null;
                return stopReason ?? stopRequestReason;
            }
        }

        static void RecordAppliedStop(string reason)
        {
            lock (StopLock)
            {
                if (!terminal && !stopApplicationClosed && stopReason == null) stopReason = reason;
            }
        }

        static void CloseStopApplication()
        {
            lock (StopLock) stopApplicationClosed = true;
        }

        static string TerminalReason()
        {
            lock (StopLock)
            {
                terminalLimitStream = limitStream;
                terminal = true;
                return stopReason;
            }
        }
        static string activeRequestId;
        static string receiptRoot, profileId, ownerId;
        static bool receiptPublished;
        static readonly HashSet<string> SafeErrors = new HashSet<string>(StringComparer.Ordinal)
        {
            "CREATE_JOB_FAILED", "SET_JOB_LIMITS_FAILED", "FRAME_TOO_LARGE", "BAD_STOP_FRAME", "CONTROL_EOF",
            "START_REQUIRED", "BAD_START", "BAD_EXECUTABLE", "BAD_CWD", "BAD_ARGV", "BAD_LIMITS", "BAD_ENV",
            "CREATE_PIPE_FAILED", "PIPE_NONINHERIT_FAILED", "ATTR_SIZE_QUERY_FAILED", "ATTR_LIST_INIT_FAILED",
            "JOB_LIST_ATTRIBUTE_FAILED", "HANDLE_LIST_ATTRIBUTE_FAILED", "CREATE_PROCESS_FAILED", "VERIFY_JOB_FAILED",
            "PROCESS_NOT_IN_JOB", "RESUME_FAILED", "WAIT_PROCESS_FAILED", "PROCESS_EXIT_UNVERIFIED", "GET_EXIT_CODE_FAILED",
            "OUTPUT_DRAIN_TIMEOUT", "JOB_NOT_EMPTY", "TERMINATE_JOB_FAILED", "QUERY_JOB_FAILED", "INPUT_REQUIRED",
            "BAD_CONTROL_FRAME", "CONTROL_ERROR", "BAD_RECEIPT_ARGS", "RECEIPT_FAILED", "OWNER_INTERNAL"
        };

        static int Main(string[] args)
        {
            try
            {
                if (args.Length != 0)
                {
                    if (args.Length != 4 || args[0] != "--receipt-v1") throw new InvalidDataException("BAD_RECEIPT_ARGS");
                    if (!IsFullyQualifiedLocalPath(args[1])) throw new InvalidDataException("BAD_RECEIPT_ARGS");
                    receiptRoot = Path.GetFullPath(args[1]); profileId = args[2]; ownerId = args[3];
                    if (!Directory.Exists(receiptRoot) ||
                        (File.GetAttributes(receiptRoot) & FileAttributes.ReparsePoint) != 0 ||
                        !IsUuid(profileId) || !IsUuid(ownerId)) throw new InvalidDataException("BAD_RECEIPT_ARGS");
                }
                Execute(); return 0;
            }
            catch (Exception ex)
            {
                var finalReason = TerminalReason();
                SendDone(new DoneMessage { requestId = activeRequestId, localStop = "unverified", stopReason = finalReason, errorCode = SafeError(ex) });
                return 2;
            }
        }

        static bool IsUuid(string value)
        {
            Guid parsed;
            return Guid.TryParseExact(value, "D", out parsed) && parsed != Guid.Empty && parsed.ToString("D") == value;
        }

        static void PublishReceipt()
        {
            if (receiptRoot == null || receiptPublished) return;
            if (!IsUuid(activeRequestId)) throw new InvalidDataException("BAD_RECEIPT_ARGS");
            string finalPath = Path.Combine(receiptRoot, activeRequestId + ".json");
            string tempPath = Path.Combine(receiptRoot, "." + activeRequestId + "." + Guid.NewGuid().ToString("N") + ".tmp");
            byte[] bytes = new UTF8Encoding(false, true).GetBytes("{\"version\":1,\"profileId\":\"" + profileId + "\",\"attemptId\":\"" + activeRequestId + "\",\"ownerId\":\"" + ownerId + "\",\"localStop\":\"verified\"}");
            if (bytes.Length > 4096) throw new InvalidDataException("RECEIPT_FAILED");
            try
            {
                using (var stream = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                { stream.Write(bytes, 0, bytes.Length); stream.Flush(true); }
                File.Move(tempPath, finalPath);
                receiptPublished = true;
            }
            catch
            {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
                throw new InvalidDataException("RECEIPT_FAILED");
            }
        }

        static string SafeError(Exception ex)
        {
            var message = ex.Message ?? "OWNER_INTERNAL";
            var colon = message.IndexOf(':');
            var code = colon < 0 ? message : message.Substring(0, colon);
            return SafeErrors.Contains(code) ? code : "OWNER_INTERNAL";
        }
        static byte[] ReadFrame(Stream stream, int maximum, params byte[] allowedKinds)
        {
            int kind = stream.ReadByte(); if (kind < 0) return null;
            byte[] len = ReadExact(stream, 4); uint size = BitConverter.ToUInt32(len, 0);
            if (allowedKinds == null || !allowedKinds.Contains((byte)kind)) throw new InvalidDataException("BAD_CONTROL_FRAME");
            if (size > maximum) throw new InvalidDataException("FRAME_TOO_LARGE");
            if (kind == STOP && size != 0) throw new InvalidDataException("BAD_STOP_FRAME");
            if (kind == START && size == 0) throw new InvalidDataException("BAD_START");
            byte[] payload = ReadExact(stream, (int)size);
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
        static void SendDone(DoneMessage done)
        {
            try
            {
                string json;
                if (receiptRoot != null)
                {
                    var fields = new Dictionary<string, object> {
                        { "requestId", done.requestId }, { "code", done.code }, { "exitCode", done.exitCode },
                        { "localStop", done.localStop }, { "stopReason", done.stopReason }, { "errorCode", done.errorCode }
                    };
                    if (done.stopReason == "LIMIT") fields.Add("limitStream", terminalLimitStream ?? limitStream);
                    json = Json.Serialize(fields);
                }
                else json = Json.Serialize(done);
                var bytes = new UTF8Encoding(false, true).GetBytes(json);
                if (bytes.Length > 4096) bytes = new UTF8Encoding(false, true).GetBytes(Json.Serialize(new DoneMessage { requestId = null, localStop = "unverified", errorCode = "OWNER_INTERNAL" }));
                Send(DONE, bytes);
            }
            catch { }
        }

        static void Execute()
        {
            using (var job = Native.CreateJobObjectW(IntPtr.Zero, null))
            {
                if (job.IsInvalid) throw Native.Win32("CREATE_JOB_FAILED");
                var limits = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                limits.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                IntPtr limitsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(limits));
                try { Marshal.StructureToPtr(limits, limitsPtr, false); if (!Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, limitsPtr, (uint)Marshal.SizeOf(limits))) throw Native.Win32("SET_JOB_LIMITS_FAILED"); }
                finally { Marshal.FreeHGlobal(limitsPtr); }
                Send(READY, new byte[] { 1 });
                var startFrame = ReadFrame(ControlIn, MAX_FRAME, START);
                if (startFrame == null || startFrame[0] != START) throw new InvalidDataException("START_REQUIRED");
                var request = ParseStart(new UTF8Encoding(false, true).GetString(Payload(startFrame)));
                Validate(request);
                if (receiptRoot != null && !IsUuid(request.requestId)) throw new InvalidDataException("BAD_START");
                activeRequestId = request.requestId;
                RunChild(job, request);
            }
        }

        static StartRequest ParseStart(string json)
        {
            new JsonStructureValidator(json, Json).Validate();
            var data = Json.DeserializeObject(json) as Dictionary<string, object>;
            if (data == null) throw new InvalidDataException("BAD_START");
            var expected = new HashSet<string>(new[] { "protocol", "requestId", "executable", "cwd", "argv", "env", "timeoutMs", "maxBytes" }, StringComparer.Ordinal);
            if (data.Count != expected.Count || data.Keys.Any(key => !expected.Contains(key))) throw new InvalidDataException("BAD_START");
            var request = new StartRequest();
            request.protocol = RequireInt32(data["protocol"], "BAD_START");
            request.requestId = data["requestId"] as string;
            request.executable = data["executable"] as string;
            request.cwd = data["cwd"] as string;
            request.timeoutMs = RequireInt32(data["timeoutMs"], "BAD_LIMITS");
            request.maxBytes = RequireInt32(data["maxBytes"], "BAD_LIMITS");
            var argv = data["argv"] as object[];
            if (argv != null) request.argv = argv.Select(x => x as string).ToArray();
            var rawEnv = data["env"] as Dictionary<string, object>;
            if (rawEnv != null)
            {
                request.env = new Dictionary<string, string>(StringComparer.Ordinal);
                foreach (var item in rawEnv)
                {
                    if (!(item.Value is string)) throw new InvalidDataException("BAD_ENV");
                    request.env.Add(item.Key, (string)item.Value);
                }
            }
            return request;
        }

        static int RequireInt32(object value, string errorCode)
        {
            if (value is int) return (int)value;
            if (value is long && (long)value >= Int32.MinValue && (long)value <= Int32.MaxValue) return (int)(long)value;
            throw new InvalidDataException(errorCode);
        }

        static bool IsFullyQualifiedLocalPath(string value)
        {
            return !String.IsNullOrEmpty(value) && value.IndexOf('\0') < 0 && value.Length >= 3 &&
                ((value[0] >= 'A' && value[0] <= 'Z') || (value[0] >= 'a' && value[0] <= 'z')) && value[1] == ':' &&
                (value[2] == '\\' || value[2] == '/');
        }

        static void Validate(StartRequest r)
        {
            Guid requestId;
            if (r == null || r.protocol != 1 || !Guid.TryParseExact(r.requestId, "D", out requestId) || requestId == Guid.Empty || requestId.ToString("D") != r.requestId) throw new InvalidDataException("BAD_START");
            if (!IsFullyQualifiedLocalPath(r.executable) || !File.Exists(r.executable)) throw new InvalidDataException("BAD_EXECUTABLE");
            if (!IsFullyQualifiedLocalPath(r.cwd) || !Directory.Exists(r.cwd)) throw new InvalidDataException("BAD_CWD");
            if (r.argv == null || r.argv.Length > 256 || r.argv.Any(x => x == null || x.IndexOf('\0') >= 0)) throw new InvalidDataException("BAD_ARGV");
            if (r.timeoutMs < 1 || r.timeoutMs > 24 * 60 * 60 * 1000 || r.maxBytes < 1 || r.maxBytes > MAX_FRAME) throw new InvalidDataException("BAD_LIMITS");
            if (r.env == null || !r.env.ContainsKey("SystemRoot") || String.IsNullOrEmpty(r.env["SystemRoot"])) throw new InvalidDataException("BAD_ENV");
            var allowedNames = receiptRoot == null
                ? new[] { "SystemRoot", "TEMP", "TMP", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE" }
                : new[] { "SystemRoot", "TEMP", "TMP", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE", "PATH", "PYTHONPATH", "PYTHONHOME" };
            var allowedEnv = new HashSet<string>(allowedNames, StringComparer.Ordinal);
            foreach (var item in r.env)
                if (!allowedEnv.Contains(item.Key) || item.Key.IndexOf('=') >= 0 || item.Key.IndexOf('\0') >= 0 || item.Value == null || item.Value.IndexOf('\0') >= 0)
                    throw new InvalidDataException("BAD_ENV");
        }

        static void RunChild(SafeKernelHandle job, StartRequest request)
        {
            SafeKernelHandle childStdin = null, parentStdin = null, parentStdout = null, childStdout = null, parentStderr = null, childStderr = null;
            IntPtr attributeList = IntPtr.Zero; UIntPtr attrSize = UIntPtr.Zero; IntPtr jobList = IntPtr.Zero; IntPtr handleList = IntPtr.Zero;
            SafeKernelHandle process = null, thread = null;
            uint rootProcessId = 0;
            bool attrsInitialized = false; bool started = false; bool verified = false; bool parentExited = false; int? exitCode = null;
            var elapsed = Stopwatch.StartNew();
            try
            {
                var sa = new Native.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)), bInheritHandle = true };
                if (!Native.CreatePipe(out childStdin, out parentStdin, ref sa, 0) || !Native.CreatePipe(out parentStdout, out childStdout, ref sa, 0) || !Native.CreatePipe(out parentStderr, out childStderr, ref sa, 0)) throw Native.Win32("CREATE_PIPE_FAILED");
                foreach (var h in new[] { parentStdin, parentStdout, parentStderr }) if (!Native.SetHandleInformation(h, Native.HANDLE_FLAG_INHERIT, 0)) throw Native.Win32("PIPE_NONINHERIT_FAILED");

                if (Native.InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attrSize) || Marshal.GetLastWin32Error() != 122) throw new InvalidOperationException("ATTR_SIZE_QUERY_FAILED");
                int attrBytes = checked((int)attrSize.ToUInt64());
                attributeList = Marshal.AllocHGlobal(attrBytes);
                if (!Native.InitializeProcThreadAttributeList(attributeList, 2, 0, ref attrSize)) throw Native.Win32("ATTR_LIST_INIT_FAILED");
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
                var cmd = new StringBuilder(Quote(request.executable) + " " + String.Join(" ", request.argv.Select(Quote)));
                var envBlock = BuildEnvironment(request.env);
                Native.PROCESS_INFORMATION pi;
                if (!Native.CreateProcessW(request.executable, cmd, IntPtr.Zero, IntPtr.Zero, true, Native.CREATE_SUSPENDED | Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_UNICODE_ENVIRONMENT | Native.CREATE_NO_WINDOW, envBlock, request.cwd, ref info, out pi)) throw Native.Win32("CREATE_PROCESS_FAILED");
                process = new SafeKernelHandle(pi.hProcess); thread = new SafeKernelHandle(pi.hThread);
                rootProcessId = pi.dwProcessId;
                childStdin.Dispose(); childStdin = null; childStdout.Dispose(); childStdout = null; childStderr.Dispose(); childStderr = null;
                bool inJob;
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
                var stdoutTask = Pump(stdoutStream, STDOUT, request.maxBytes);
                var stderrTask = Pump(stderrStream, STDERR, request.maxBytes);
                Task.Run(() => ReadControls(stdinStream, request));

                while (true)
                {
                    int active = Active(job);
                    if (active == 0) { CloseStopApplication(); break; }
                    if (elapsed.ElapsedMilliseconds >= request.timeoutMs) RequestStop("TIMEOUT");
                    var requestedReason = stopRequested ? RequestedStopReason() : null;
                    if (requestedReason != null)
                    {
                        if (requestedReason == "STOP" && Native.WaitForSingleObject(process, 0) == Native.WAIT_OBJECT_0 && !HasOtherActiveProcess(job, rootProcessId))
                        {
                            CloseStopApplication();
                            break;
                        }
                        if (!Native.TerminateJobObject(job, 0xE0000001)) throw Native.Win32("TERMINATE_JOB_FAILED");
                        RecordAppliedStop(requestedReason);
                        break;
                    }
                    Thread.Sleep(10);
                }
                var cleanup = Stopwatch.StartNew();
                while (Active(job) != 0 && cleanup.Elapsed < TimeSpan.FromSeconds(5)) Thread.Sleep(10);
                verified = Active(job) == 0;
                if (!verified) throw new InvalidOperationException("JOB_NOT_EMPTY");
                CloseStopApplication();
                var remainingWait = TimeSpan.FromSeconds(5) - cleanup.Elapsed;
                uint waitMilliseconds = remainingWait <= TimeSpan.Zero ? 0u : (uint)Math.Ceiling(remainingWait.TotalMilliseconds);
                uint processWait = Native.WaitForSingleObject(process, waitMilliseconds);
                if (processWait == Native.WAIT_FAILED) throw Native.Win32("WAIT_PROCESS_FAILED");
                if (processWait != Native.WAIT_OBJECT_0) throw new InvalidOperationException("PROCESS_EXIT_UNVERIFIED");
                parentExited = true;
                uint code; if (!Native.GetExitCodeProcess(process, out code)) throw Native.Win32("GET_EXIT_CODE_FAILED"); exitCode = unchecked((int)code);
                PublishReceipt();
                if (parentStdin != null) parentStdin.Dispose(); parentStdin = null;
                int drainRemaining = Math.Max(0, 5000 - (int)cleanup.ElapsedMilliseconds);
                if (!Task.WaitAll(new[] { stdoutTask, stderrTask }, drainRemaining)) throw new InvalidOperationException("OUTPUT_DRAIN_TIMEOUT");
                var finalReason = TerminalReason();
                SendDone(new DoneMessage { requestId = request.requestId, exitCode = exitCode, code = finalReason == null ? exitCode : null, localStop = verified ? "verified" : "unverified", stopReason = finalReason });
            }
            catch
            {
                if (started && Active(job) > 0) Native.TerminateJobObject(job, 0xE0000001);
                var cleanup = Stopwatch.StartNew(); while (Active(job) > 0 && cleanup.Elapsed < TimeSpan.FromSeconds(5)) Thread.Sleep(10);
                verified = Active(job) == 0;
                if (verified && !parentExited && process != null)
                {
                    uint wait = Native.WaitForSingleObject(process, (uint)Math.Max(0, 5000 - (int)cleanup.ElapsedMilliseconds));
                    parentExited = wait == Native.WAIT_OBJECT_0;
                }
                if (verified && parentExited) PublishReceipt();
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
                var frame = ReadFrame(ControlIn, MAX_FRAME, INPUT, STOP);
                if (frame == null) { RequestStop("EOF"); return; }
                if (frame[0] == STOP) { RequestStop("STOP"); return; }
                if (frame[0] != INPUT) throw new InvalidDataException("INPUT_REQUIRED");
                var bytes = Payload(frame);
                Task.Run(() =>
                {
                    try { childInput.Write(bytes, 0, bytes.Length); childInput.Flush(); }
                    catch { RequestStop("CONTROL_ERROR"); }
                    finally { try { childInput.Dispose(); } catch { } }
                });
                while (true)
                {
                    frame = ReadFrame(ControlIn, MAX_FRAME, STOP);
                    if (frame == null) { RequestStop("EOF"); return; }
                    if (frame[0] != STOP) throw new InvalidDataException("BAD_CONTROL_FRAME");
                    RequestStop("STOP"); return;
                }
            }
            catch { RequestStop("CONTROL_ERROR"); }
            finally { try { childInput.Dispose(); } catch { } }
        }
        static async Task Pump(Stream input, byte kind, int maxBytes)
        {
            byte[] buffer = new byte[65536]; int n;
            while ((n = await input.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
            {
                int next = kind == STDOUT ? Interlocked.Add(ref stdoutBytes, n) : Interlocked.Add(ref stderrBytes, n);
                if (next > maxBytes)
                {
                    int allowed = Math.Max(0, maxBytes - (next - n));
                    RecordLimit(kind);
                    if (allowed > 0) Send(kind, buffer.Take(allowed).ToArray());
                    continue;
                }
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
        static bool HasOtherActiveProcess(SafeKernelHandle job, uint rootProcessId)
        {
            const int HEADER_SIZE = 8;
            const int QUERY_SIZE = 64 * 1024;
            IntPtr buffer = Marshal.AllocHGlobal(QUERY_SIZE);
            try
            {
                uint returned;
                if (!Native.QueryInformationJobObject(job, Native.JobObjectBasicProcessIdList, buffer, QUERY_SIZE, out returned)) throw Native.Win32("QUERY_JOB_FAILED");
                uint capacity = (QUERY_SIZE - HEADER_SIZE) / (uint)UIntPtr.Size;
                uint assigned = unchecked((uint)Marshal.ReadInt32(buffer));
                uint count = unchecked((uint)Marshal.ReadInt32(buffer, sizeof(uint)));
                if (count > capacity) throw new InvalidOperationException("QUERY_JOB_FAILED");
                if (assigned > count) return true;
                for (uint index = 0; index < count; index++)
                {
                    ulong processId = UIntPtr.Size == 8
                        ? unchecked((ulong)Marshal.ReadInt64(buffer, HEADER_SIZE + (int)(index * (uint)UIntPtr.Size)))
                        : unchecked((uint)Marshal.ReadInt32(buffer, HEADER_SIZE + (int)(index * (uint)UIntPtr.Size)));
                    if (processId != rootProcessId) return true;
                }
                return false;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        static byte[] BuildEnvironment(Dictionary<string, string> values)
        {
            var result = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var envNames = receiptRoot == null
                ? new[] { "SystemRoot", "TEMP", "TMP", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE" }
                : new[] { "SystemRoot", "TEMP", "TMP", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE", "PATH", "PYTHONPATH", "PYTHONHOME" };
            foreach (var key in envNames)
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
