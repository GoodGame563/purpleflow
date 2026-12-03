using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;

internal static class Fixture
{
    private const uint ObjectInherit = 1, ContainerInherit = 2, InheritOnly = 8;
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public IntPtr SecurityDescriptor; public bool InheritHandle; }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetKnownFolderPath(ref Guid rfid, uint flags, IntPtr token, out IntPtr path);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, uint revision, out IntPtr descriptor, out uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("advapi32.dll")]
    private static extern uint GetSecurityInfo(IntPtr handle, uint objectType, uint securityInformation, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr securityDescriptor);
    [DllImport("advapi32.dll")] private static extern uint GetSecurityDescriptorLength(IntPtr securityDescriptor);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr LocalFree(IntPtr memory);
    private static readonly Guid LocalAppData = new Guid("F1B32785-6FBA-4FCF-9D55-7B8E7F157091");

    private static string NewDirectory(string path, string sddl)
    {
        IntPtr descriptor; uint size;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, out size)) throw new InvalidOperationException("SDDL_FAILED");
        try
        {
            var attributes = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), SecurityDescriptor = descriptor, InheritHandle = false };
            if (!CreateDirectoryW(path, ref attributes)) throw new InvalidOperationException("CREATE_FAILED");
            return path;
        }
        finally { LocalFree(descriptor); }
    }

    private static string PathOf(IntPtr known)
    {
        string value = Marshal.PtrToStringUni(known);
        if (String.IsNullOrEmpty(value)) throw new InvalidOperationException("KNOWN_FOLDER_FAILED");
        return value;
    }

    private static string HashDacl(string path)
    {
        IntPtr handle = CreateFileW(path, 0x00020000, 3, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
        if (handle == new IntPtr(-1)) throw new InvalidOperationException("DACL_OPEN_FAILED");
        try
        {
            IntPtr owner, group, dacl, sacl, descriptor;
            uint error = GetSecurityInfo(handle, 1, 1 | 4, out owner, out group, out dacl, out sacl, out descriptor);
            if (error != 0 || descriptor == IntPtr.Zero) throw new InvalidOperationException("DACL_READ_FAILED");
            try
            {
                uint length = GetSecurityDescriptorLength(descriptor);
                byte[] bytes = new byte[length];
                Marshal.Copy(descriptor, bytes, 0, bytes.Length);
                using (var sha = SHA256.Create())
                {
                    var result = new StringBuilder();
                    foreach (byte value in sha.ComputeHash(bytes)) result.Append(value.ToString("x2"));
                    return result.ToString();
                }
            }
            finally { LocalFree(descriptor); }
        }
        finally { CloseHandle(handle); }
    }

    private static int Main()
    {
        IntPtr folder = IntPtr.Zero;
        try
        {
            if (Environment.GetCommandLineArgs().Length == 3 && Environment.GetCommandLineArgs()[1] == "HASH1")
            {
                string path = new UTF8Encoding(false, true).GetString(Convert.FromBase64String(Environment.GetCommandLineArgs()[2]));
                Console.WriteLine("OK1\tHASH\t" + HashDacl(path));
                return 0;
            }
            Guid localAppData = LocalAppData;
            int hr = SHGetKnownFolderPath(ref localAppData, 0, IntPtr.Zero, out folder);
            if (hr != 0 || folder == IntPtr.Zero) throw new InvalidOperationException("KNOWN_FOLDER_FAILED");
            string root = PathOf(folder);
            string current = WindowsIdentity.GetCurrent().User.Value;
            string safe = "D:P(A;OICI;FA;;;" + current + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
            string nonce = "harness-profile-fixture-" + Guid.NewGuid().ToString("N");
            string basePath = NewDirectory(System.IO.Path.Combine(root, nonce), safe);
            string positive = NewDirectory(System.IO.Path.Combine(basePath, "positive"), safe);
            string unsafeParent = NewDirectory(System.IO.Path.Combine(basePath, "unsafe"),
                "D:P(A;OICI;0x40;;;WD)(A;OICI;FA;;;" + current + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
            string unsafeChild = NewDirectory(System.IO.Path.Combine(unsafeParent, "child"), safe);
            string inheritParent = NewDirectory(System.IO.Path.Combine(basePath, "inherit"),
                "D:P(A;OICIIO;0x1;;;WD)(A;OICI;FA;;;" + current + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
            string inheritChild = System.IO.Path.Combine(inheritParent, "child");
            var childAttributes = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), SecurityDescriptor = IntPtr.Zero, InheritHandle = false };
            if (!CreateDirectoryW(inheritChild, ref childAttributes)) throw new InvalidOperationException("CREATE_FAILED");
            string syntheticLocalAppData = NewDirectory(System.IO.Path.Combine(basePath, "synthetic-local"),
                "D:P(A;OICI;0x1;;;WD)(A;OICI;FA;;;" + current + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
            string sentinel = NewDirectory(System.IO.Path.Combine(syntheticLocalAppData, "sentinel"), safe);
            System.IO.File.WriteAllText(System.IO.Path.Combine(sentinel, "config.toml"), "SYNTHETIC_PARENT_CONFIG_SENTINEL");
            Console.WriteLine("OK1\t" + Convert.ToBase64String(Encoding.UTF8.GetBytes(basePath)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(positive)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(unsafeParent)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(unsafeChild)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(inheritParent)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(inheritChild)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(syntheticLocalAppData)) + "\t" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(sentinel)));
            return 0;
        }
        catch (Exception ex) { Console.Error.WriteLine("ERR\t" + (ex.Message.Length < 64 ? ex.Message : "FIXTURE_FAILED")); return 2; }
        finally { if (folder != IntPtr.Zero) Marshal.FreeCoTaskMem(folder); }
    }
}
