using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Security.Cryptography;
using System.Text;

internal static class ProfileAuthority
{
    private const uint ReadControl = 0x00020000;
    private const uint FileReadAttributes = 0x00000080;
    private const uint FileReadData = 0x00000001;
    private const uint GenericWriteAccess = 0x40000000;
    private const uint ShareRead = 0x00000001;
    private const uint ShareWrite = 0x00000002;
    private const uint OpenExisting = 3;
    private const uint CreateNew = 1;
    private const uint BackupSemantics = 0x02000000;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint FileAttributeDirectory = 0x10;
    private const uint FileAttributeReparsePoint = 0x400;
    private const uint FileAttributeNormal = 0x80;
    private const uint SeFileObject = 1;
    private const uint OwnerSecurityInformation = 1;
    private const uint DaclSecurityInformation = 4;
    private const uint Delete = 0x00010000;
    private const uint WriteDac = 0x00040000;
    private const uint WriteOwner = 0x00080000;
    private const uint FileDeleteChild = 0x40;
    private const uint GenericAll = 0x10000000;
    private const uint GenericWrite = 0x40000000;
    private const uint ObjectInherit = 1;
    private const uint ContainerInherit = 2;
    private const uint NoPropagateInherit = 4;
    private const int FileDispositionInfo = 4;
    private const uint MaxOwnedFileBytes = 20 * 1024 * 1024;

    private static readonly Guid ProfileFolder = new Guid("5E6C858F-0E22-4760-9AFE-EA3317B67173");
    private static readonly Guid LocalAppDataFolder = new Guid("F1B32785-6FBA-4FCF-9D55-7B8E7F157091");
    private static readonly string SystemSid = "S-1-5-18";
    private static readonly string AdministratorsSid = "S-1-5-32-544";

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public uint CreationTimeLow, CreationTimeHigh;
        public uint LastAccessTimeLow, LastAccessTimeHigh;
        public uint LastWriteTimeLow, LastWriteTimeHigh;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh, FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh, FileIndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr SecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileDispositionInfoValue
    {
        [MarshalAs(UnmanagedType.Bool)] public bool DeleteFile;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetKnownFolderPath(ref Guid rfid, uint flags, IntPtr token, out IntPtr path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(IntPtr handle, out ByHandleFileInformation info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(IntPtr handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetFileType(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(IntPtr handle, byte[] buffer, uint bytesToRead, out uint bytesRead, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(IntPtr handle, byte[] buffer, uint bytesToWrite, out uint bytesWritten, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(IntPtr handle, int informationClass, ref FileDispositionInfoValue information, uint size);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll")]
    private static extern uint GetSecurityInfo(IntPtr handle, uint objectType, uint securityInformation, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr securityDescriptor);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, uint revision, out IntPtr descriptor, out uint size);
    [DllImport("advapi32.dll")]
    private static extern bool GetSecurityDescriptorOwner(IntPtr securityDescriptor, out IntPtr owner, out bool ownerDefaulted);
    [DllImport("advapi32.dll")]
    private static extern bool GetSecurityDescriptorDacl(IntPtr securityDescriptor, out bool daclPresent, out IntPtr dacl, out bool daclDefaulted);
    [DllImport("advapi32.dll")]
    private static extern uint GetSecurityDescriptorLength(IntPtr securityDescriptor);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private static string Known(Guid id)
    {
#if PROFILE_AUTHORITY_TEST
        if (id == LocalAppDataFolder)
        {
            string fixture = Environment.GetEnvironmentVariable("PROFILE_AUTHORITY_FIXTURE_LOCALAPPDATA");
            if (String.IsNullOrEmpty(fixture) || !Path.IsPathRooted(fixture)) throw new InvalidOperationException("KNOWN_FOLDER_UNAVAILABLE");
            return Path.GetFullPath(fixture);
        }
#endif
        IntPtr value;
        int hr = SHGetKnownFolderPath(ref id, 0, IntPtr.Zero, out value);
        if (hr != 0 || value == IntPtr.Zero) throw new InvalidOperationException("KNOWN_FOLDER_UNAVAILABLE");
        try { return Marshal.PtrToStringUni(value); }
        finally { Marshal.FreeCoTaskMem(value); }
    }

    private static string B64(string value) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(value)); }
    private static string UnB64(string value)
    {
        byte[] bytes = Convert.FromBase64String(value);
        string decoded = new UTF8Encoding(false, true).GetString(bytes);
        if (decoded.IndexOf('\0') >= 0) throw new InvalidOperationException("INVALID_PATH");
        return decoded;
    }

    private static string FinalName(IntPtr handle)
    {
        var buffer = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
        if (length == 0 || length >= buffer.Capacity) throw new InvalidOperationException("PATH_CHECK_FAILED");
        string result = buffer.ToString();
        if (result.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("NONLOCAL_PATH");
        if (result.StartsWith("\\\\?\\", StringComparison.Ordinal)) result = result.Substring(4);
        return Path.GetFullPath(result).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private static bool TrustedSid(string sid, string current)
    {
        return sid == current || sid == SystemSid || sid == AdministratorsSid;
    }

    private static void CheckAcl(IntPtr handle, string current, string mode)
    {
        IntPtr owner, group, dacl, sacl, descriptor;
        uint error = GetSecurityInfo(handle, SeFileObject, OwnerSecurityInformation | DaclSecurityInformation,
            out owner, out group, out dacl, out sacl, out descriptor);
        if (error != 0 || descriptor == IntPtr.Zero) throw new InvalidOperationException("ACL_CHECK_FAILED");
        try
        {
            IntPtr ownerSid;
            bool ownerDefaulted;
            bool present, defaulted;
            if (!GetSecurityDescriptorOwner(descriptor, out ownerSid, out ownerDefaulted) || ownerSid == IntPtr.Zero ||
                !GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted) || !present || dacl == IntPtr.Zero)
                throw new InvalidOperationException("ACL_CHECK_FAILED");
            string ownerValue = new SecurityIdentifier(ownerSid).Value;
            if (mode == "private" && ownerValue != current) throw new InvalidOperationException("PRIVATE_OWNER_DENIED");
            if (mode == "ancestor" && ownerValue != current && ownerValue != SystemSid && ownerValue != AdministratorsSid && ownerValue != "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")
                throw new InvalidOperationException("ANCESTOR_OWNER_DENIED");

            uint size = GetSecurityDescriptorLength(descriptor);
            byte[] raw = new byte[size];
            Marshal.Copy(descriptor, raw, 0, raw.Length);
            var sd = new RawSecurityDescriptor(raw, 0);
            if (sd.DiscretionaryAcl == null) throw new InvalidOperationException("NULL_DACL");
            for (int i = 0; i < sd.DiscretionaryAcl.Count; i++)
            {
                GenericAce ace = sd.DiscretionaryAcl[i];
                CommonAce common = ace as CommonAce;
                if (common == null || common.IsCallback || common.AceQualifier != AceQualifier.AccessAllowed && common.AceQualifier != AceQualifier.AccessDenied)
                    throw new InvalidOperationException("AMBIGUOUS_ACE");
                if (common.AceQualifier == AceQualifier.AccessDenied) continue;
                if (mode == "ancestor" && (common.AceFlags & AceFlags.InheritOnly) != 0) continue;
                string sid = common.SecurityIdentifier.Value;
                uint mask = unchecked((uint)common.AccessMask);
                if (mode == "private")
                {
                    if (!TrustedSid(sid, current)) throw new InvalidOperationException("PRIVATE_GRANT_DENIED");
                    uint inheritance = (uint)common.AceFlags & (ObjectInherit | ContainerInherit);
                    if (inheritance != (ObjectInherit | ContainerInherit) || ((uint)common.AceFlags & NoPropagateInherit) != 0)
                        throw new InvalidOperationException("PRIVATE_INHERITANCE_DENIED");
                }
                else if (!TrustedSid(sid, current))
                {
                    if ((mask & (Delete | WriteDac | WriteOwner | FileDeleteChild)) != 0) throw new InvalidOperationException("ANCESTOR_DELETE_GRANT");
                    if ((mask & (GenericAll | GenericWrite)) != 0) throw new InvalidOperationException("ANCESTOR_GENERIC_GRANT");
                }
            }
        }
        finally { LocalFree(descriptor); }
    }

    private static string Check(string current, string mode, string inputPath, Action<string, string, string> afterVerified = null)
    {
        if (mode != "ancestor" && mode != "private") throw new InvalidOperationException("INVALID_MODE");
        if (!Path.IsPathRooted(inputPath) || inputPath.StartsWith("\\\\", StringComparison.Ordinal)) throw new InvalidOperationException("NONLOCAL_PATH");
        string full = Path.GetFullPath(inputPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string root = Path.GetPathRoot(full);
        if (String.IsNullOrEmpty(root) || root.Length < 3 || root[1] != ':') throw new InvalidOperationException("NONLOCAL_PATH");
        string rest = full.Substring(root.Length);
        var components = new List<string>();
        string currentPath = root;
        components.Add(currentPath);
        foreach (string part in rest.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries))
        {
            if (part.IndexOf(':') >= 0 || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal))
                throw new InvalidOperationException("PATH_COMPONENT_DENIED");
            currentPath = Path.Combine(currentPath, part);
            components.Add(currentPath);
        }
        string finalName = null;
        string volume = null, fileId = null;
        var handles = new List<IntPtr>();
        try
        {
            for (int i = 0; i < components.Count; i++)
            {
                string component = components[i];
                IntPtr handle = CreateFileW(component, ReadControl | FileReadAttributes, ShareRead | ShareWrite, IntPtr.Zero,
                    OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
                if (handle == new IntPtr(-1)) throw new InvalidOperationException("PATH_COMPONENT_DENIED");
                handles.Add(handle);
                ByHandleFileInformation info;
                if (!GetFileInformationByHandle(handle, out info) || (info.FileAttributes & FileAttributeDirectory) == 0 ||
                    (info.FileAttributes & FileAttributeReparsePoint) != 0) throw new InvalidOperationException("PATH_COMPONENT_DENIED");
                string resolved = FinalName(handle);
                if (!String.Equals(Path.GetFullPath(component).TrimEnd('\\'), resolved, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("PATH_COMPONENT_DENIED");
                try { CheckAcl(handle, current, i == components.Count - 1 ? mode : "ancestor"); }
                catch (InvalidOperationException ex) { throw new InvalidOperationException(ex.Message + "_COMPONENT_" + i.ToString()); }
                if (i == components.Count - 1)
                {
                    finalName = resolved;
                    volume = info.VolumeSerialNumber.ToString("X8");
                    fileId = info.FileIndexHigh.ToString("X8") + info.FileIndexLow.ToString("X8");
                }
            }
            if (afterVerified != null) afterVerified(finalName, volume, fileId);
            return "OK1\t" + B64(current) + "\t" + B64(finalName) + "\t" + volume + "\t" + fileId;
        }
        finally { foreach (IntPtr handle in handles) CloseHandle(handle); }
    }

    private static string CreateProbe(string current, string nonce, string expectedVolume, string expectedFileId)
    {
        if (nonce.Length != 32) throw new InvalidOperationException("INVALID_NONCE");
        for (int i = 0; i < nonce.Length; i++) if (!((nonce[i] >= '0' && nonce[i] <= '9') || (nonce[i] >= 'a' && nonce[i] <= 'f'))) throw new InvalidOperationException("INVALID_NONCE");
        if (expectedVolume.Length != 8 || expectedFileId.Length != 16) throw new InvalidOperationException("INVALID_PARENT_ID");
        string parent = Known(LocalAppDataFolder);
        string child = Path.Combine(parent, "PurpleFlow-Probe-" + nonce);
        string childResponse = null;
        Check(current, "ancestor", parent, (canonical, volume, fileId) =>
        {
            if (volume != expectedVolume || fileId != expectedFileId) throw new InvalidOperationException("PARENT_IDENTITY_CHANGED");
            string sddl = "O:" + current + "D:P(A;OICI;FA;;;" + current + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
            IntPtr descriptor; uint size;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, out size)) throw new InvalidOperationException("PROFILE_CREATE_FAILED");
            try
            {
                var attributes = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), SecurityDescriptor = descriptor, InheritHandle = false };
                if (!CreateDirectoryW(child, ref attributes)) throw new InvalidOperationException("PROFILE_CREATE_FAILED");
            }
            finally { LocalFree(descriptor); }
            childResponse = Check(current, "private", child);
        });
        if (childResponse == null) throw new InvalidOperationException("PROFILE_CREATE_FAILED");
        return childResponse;
    }

    private static ulong FileSize(ByHandleFileInformation info)
    {
        return ((ulong)info.FileSizeHigh << 32) | info.FileSizeLow;
    }

    private static string FileId(ByHandleFileInformation info)
    {
        return info.FileIndexHigh.ToString("X8") + info.FileIndexLow.ToString("X8");
    }

    private static bool ValidDigest(string value)
    {
        if (value == null || value.Length != 64) return false;
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
        }
        return true;
    }

    private static IntPtr OpenOwnedFile(string inputPath, uint access, string expectedVolume, string expectedFileId,
        ulong expectedSize, string expectedDigest, out ByHandleFileInformation info)
    {
        if (String.IsNullOrEmpty(inputPath) || !Path.IsPathRooted(inputPath) || inputPath.StartsWith("\\\\", StringComparison.Ordinal))
            throw new InvalidOperationException("FILE_PATH_DENIED");
        string full = Path.GetFullPath(inputPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string root = Path.GetPathRoot(full);
        if (String.IsNullOrEmpty(root) || full.Length <= root.Length || full.Substring(root.Length).IndexOf(':') >= 0)
            throw new InvalidOperationException("FILE_PATH_DENIED");
        IntPtr handle = CreateFileW(full, access | FileReadAttributes, ShareRead, IntPtr.Zero, OpenExisting, OpenReparsePoint, IntPtr.Zero);
        if (handle == new IntPtr(-1)) throw new InvalidOperationException("FILE_OPEN_FAILED");
        try
        {
            if (GetFileType(handle) != 1 || !GetFileInformationByHandle(handle, out info) ||
                (info.FileAttributes & (FileAttributeDirectory | FileAttributeReparsePoint)) != 0 || info.NumberOfLinks != 1)
                throw new InvalidOperationException("FILE_TYPE_DENIED");
            string final = FinalName(handle);
            if (!String.Equals(full, final, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("FILE_PATH_CHANGED");
            string volume = info.VolumeSerialNumber.ToString("X8");
            string fileId = FileId(info);
            ulong size = FileSize(info);
            if (size > MaxOwnedFileBytes) throw new InvalidOperationException("FILE_SIZE_DENIED");
            if (expectedVolume != null && (volume != expectedVolume || fileId != expectedFileId || size != expectedSize))
                throw new InvalidOperationException("FILE_IDENTITY_CHANGED");
            if (expectedDigest != null && !ValidDigest(expectedDigest))
                throw new InvalidOperationException("FILE_DIGEST_INVALID");
            return handle;
        }
        catch
        {
            CloseHandle(handle);
            throw;
        }
    }

    private static byte[] ReadOwnedBytes(IntPtr handle, ulong size)
    {
        byte[] bytes = new byte[(int)size];
        int offset = 0;
        while (offset < bytes.Length)
        {
            uint read;
            uint chunk = (uint)Math.Min(1024 * 1024, bytes.Length - offset);
            byte[] buffer = new byte[(int)chunk];
            if (!ReadFile(handle, buffer, chunk, out read, IntPtr.Zero) || read == 0)
                throw new InvalidOperationException("FILE_READ_FAILED");
            Buffer.BlockCopy(buffer, 0, bytes, offset, (int)read);
            offset += (int)read;
        }
        return bytes;
    }

    private static string ReadOwnedFile(string inputPath, string expectedVolume, string expectedFileId, ulong expectedSize, string expectedDigest)
    {
        ByHandleFileInformation info;
        IntPtr handle = OpenOwnedFile(inputPath, FileReadData, expectedVolume, expectedFileId, expectedSize, expectedDigest, out info);
        try
        {
            byte[] bytes = ReadOwnedBytes(handle, FileSize(info));
            string digest;
            using (var sha = SHA256.Create())
            {
                var hex = new StringBuilder();
                foreach (byte value in sha.ComputeHash(bytes)) hex.Append(value.ToString("x2"));
                digest = hex.ToString();
            }
            if (expectedDigest != null && !String.Equals(digest, expectedDigest, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("FILE_CONTENT_CHANGED");
            return "FILE1\t" + B64(FinalName(handle)) + "\t" + info.VolumeSerialNumber.ToString("X8") + "\t" + FileId(info) + "\t" +
                FileSize(info).ToString() + "\t" + info.NumberOfLinks.ToString() + "\t" + digest + "\t" + Convert.ToBase64String(bytes);
        }
        finally { CloseHandle(handle); }
    }

    private static string DeleteOwnedFile(string inputPath, string volume, string fileId, ulong size, string digest)
    {
        ByHandleFileInformation info;
        IntPtr handle = OpenOwnedFile(inputPath, Delete | FileReadData, volume, fileId, size, digest, out info);
        try
        {
            byte[] bytes = ReadOwnedBytes(handle, FileSize(info));
            using (var sha = SHA256.Create())
            {
                var actual = new StringBuilder();
                foreach (byte value in sha.ComputeHash(bytes)) actual.Append(value.ToString("x2"));
                if (!String.Equals(actual.ToString(), digest, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("FILE_CONTENT_CHANGED");
            }
            var disposition = new FileDispositionInfoValue { DeleteFile = true };
            if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref disposition, (uint)Marshal.SizeOf(typeof(FileDispositionInfoValue))))
                throw new InvalidOperationException("FILE_DELETE_FAILED");
            return "FILE_DELETED1";
        }
        finally { CloseHandle(handle); }
    }

    private static string CreateOwnedFile(string current, string inputPath, byte[] bytes)
    {
        if (bytes.Length > MaxOwnedFileBytes) throw new InvalidOperationException("FILE_SIZE_DENIED");
        if (String.IsNullOrEmpty(inputPath) || !Path.IsPathRooted(inputPath) || inputPath.StartsWith("\\\\", StringComparison.Ordinal))
            throw new InvalidOperationException("FILE_PATH_DENIED");
        string full = Path.GetFullPath(inputPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string root = Path.GetPathRoot(full);
        if (String.IsNullOrEmpty(root) || full.Length <= root.Length || full.Substring(root.Length).IndexOf(':') >= 0)
            throw new InvalidOperationException("FILE_PATH_DENIED");
        string parent = Path.GetDirectoryName(full);
        Check(current, "private", parent);
        IntPtr handle = CreateFileW(full, GenericWriteAccess | FileReadData | FileReadAttributes, ShareRead, IntPtr.Zero,
            CreateNew, OpenReparsePoint | FileAttributeNormal, IntPtr.Zero);
        if (handle == new IntPtr(-1)) throw new InvalidOperationException("FILE_CREATE_FAILED");
        try
        {
            int offset = 0;
            while (offset < bytes.Length)
            {
                uint written;
                uint chunk = (uint)Math.Min(1024 * 1024, bytes.Length - offset);
                byte[] buffer = new byte[(int)chunk];
                Buffer.BlockCopy(bytes, offset, buffer, 0, (int)chunk);
                if (!WriteFile(handle, buffer, chunk, out written, IntPtr.Zero) || written != chunk)
                    throw new InvalidOperationException("FILE_WRITE_FAILED");
                offset += (int)written;
            }
            if (!FlushFileBuffers(handle)) throw new InvalidOperationException("FILE_FLUSH_FAILED");
            ByHandleFileInformation info;
            if (GetFileType(handle) != 1 || !GetFileInformationByHandle(handle, out info) ||
                (info.FileAttributes & (FileAttributeDirectory | FileAttributeReparsePoint)) != 0 || info.NumberOfLinks != 1)
                throw new InvalidOperationException("FILE_TYPE_DENIED");
            if (!String.Equals(full, FinalName(handle), StringComparison.OrdinalIgnoreCase) || FileSize(info) != (ulong)bytes.Length)
                throw new InvalidOperationException("FILE_IDENTITY_CHANGED");
            string digest;
            using (var sha = SHA256.Create())
            {
                var hex = new StringBuilder();
                foreach (byte value in sha.ComputeHash(bytes)) hex.Append(value.ToString("x2"));
                digest = hex.ToString();
            }
            return "FILE_CREATED1\t" + B64(full) + "\t" + info.VolumeSerialNumber.ToString("X8") + "\t" + FileId(info) + "\t" +
                bytes.Length.ToString() + "\t" + info.NumberOfLinks.ToString() + "\t" + digest;
        }
        finally { CloseHandle(handle); }
    }

    private static int Main()
    {
        try
        {
            string line = Console.ReadLine();
            if (line == null || line.Length > 30 * 1024 * 1024 || Console.ReadLine() != null) throw new InvalidOperationException("INVALID_REQUEST");
            string[] fields = line.Split('\t');
            string current = WindowsIdentity.GetCurrent().User.Value;
            if (fields.Length == 1 && fields[0] == "KNOWN1")
            {
                Console.WriteLine("OK1\t" + B64(current) + "\t" + B64(Known(ProfileFolder)) + "\t" + B64(Known(LocalAppDataFolder)));
                return 0;
            }
            if (fields.Length == 3 && fields[0] == "CHECK1")
            {
                Console.WriteLine(Check(current, fields[1], UnB64(fields[2])));
                return 0;
            }
            if (fields.Length == 4 && fields[0] == "CREATEPROBE1")
            {
                Console.WriteLine(CreateProbe(current, fields[1], fields[2], fields[3]));
                return 0;
            }
            if ((fields.Length == 2 || fields.Length == 6) && fields[0] == "READFILE1")
            {
                string volume = null, fileId = null, digest = null;
                ulong size = 0;
                if (fields.Length == 6)
                {
                    volume = fields[2]; fileId = fields[3]; digest = fields[5];
                    if (!UInt64.TryParse(fields[4], out size)) throw new InvalidOperationException("FILE_SIZE_INVALID");
                }
                Console.WriteLine(ReadOwnedFile(UnB64(fields[1]), volume, fileId, size, digest));
                return 0;
            }
            if (fields.Length == 3 && fields[0] == "CREATEFILE1")
            {
                Console.WriteLine(CreateOwnedFile(current, UnB64(fields[1]), Convert.FromBase64String(fields[2])));
                return 0;
            }
            if (fields.Length == 6 && fields[0] == "DELETEFILE1")
            {
                ulong size;
                if (!UInt64.TryParse(fields[4], out size)) throw new InvalidOperationException("FILE_SIZE_INVALID");
                Console.WriteLine(DeleteOwnedFile(UnB64(fields[1]), fields[2], fields[3], size, fields[5]));
                return 0;
            }
            throw new InvalidOperationException("INVALID_REQUEST");
        }
        catch (Exception ex)
        {
            string code = ex.Message;
            if (code.Length > 80 || code.IndexOfAny(new char[] { '\r', '\n', '\t' }) >= 0) code = "INSPECTOR_FAILED";
            Console.Error.WriteLine("ERR\t" + code);
            return 2;
        }
    }
}
