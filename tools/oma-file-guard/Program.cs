using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

// Host-owned helper: no commands, credentials, directory traversal or write API.
// Pin every ancestor without FILE_SHARE_DELETE, then verify the opened file itself.
internal static class Program
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder buffer, uint size, uint flags);
    private static void Require(bool condition, string code) { if (!condition) throw new InvalidOperationException(code); }
    private static string CanonicalHandle(SafeFileHandle handle)
    {
        var buffer = new StringBuilder(32768);
        uint size = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
        Require(size > 0 && size < buffer.Capacity, "FINAL_PATH_UNAVAILABLE");
        string value = buffer.ToString();
        Require(value.StartsWith(@"\\?\", StringComparison.Ordinal), "FINAL_PATH_UNSUPPORTED");
        return value[4..].TrimEnd('\\');
    }
    private static SafeFileHandle OpenChecked(string file, bool directory)
    {
        // OPEN_REPARSE_POINT prevents following the final component. Ancestors remain pinned.
        var handle = CreateFileW(file, directory ? 0x80u : 0x80000000u, directory ? 3u : 1u,
            IntPtr.Zero, 3, 0x00200000u | (directory ? 0x02000000u : 0u), IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new InvalidOperationException("FILE_OPEN_DENIED"); }
        try
        {
            Require(GetFileInformationByHandle(handle, out var info), "FILE_IDENTITY_UNAVAILABLE");
            Require((info.Attributes & 0x400) == 0, "REPARSE_POINT_DENIED");
            Require(((info.Attributes & 0x10) != 0) == directory, "FILE_TYPE_DENIED");
            Require(directory || info.Links == 1, "HARDLINK_DENIED");
            Require(string.Equals(CanonicalHandle(handle), Path.GetFullPath(file).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase), "FINAL_PATH_MISMATCH");
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }
    private static object Read(JsonElement request)
    {
        Require(OperatingSystem.IsWindows(), "WINDOWS_REQUIRED");
        Require(request.GetProperty("operation").GetString() == "read", "OPERATION_DENIED");
        string root = request.GetProperty("root").GetString() ?? "";
        string relative = request.GetProperty("path").GetString() ?? "";
        int maxBytes = request.GetProperty("maxBytes").GetInt32();
        Require(maxBytes > 0 && maxBytes <= 1048576, "INVALID_LIMIT");
        Require(root.Length > 3 && char.IsAsciiLetter(root[0]) && root[1] == ':' && root[2] == '\\', "ROOT_DENIED");
        root = Path.GetFullPath(root).TrimEnd('\\');
        Require(!string.IsNullOrWhiteSpace(relative) && relative.Length <= 1024 && !Path.IsPathRooted(relative), "PATH_DENIED");
        var parts = relative.Replace('\\', '/').Split('/');
        foreach (string part in parts)
        {
            Require(part.Length > 0 && part != "." && part != ".." && !part.EndsWith('.') && !part.EndsWith(' '), "PATH_DENIED");
            Require(!part.Any(c => c < 32 || ":*?\"<>|~".Contains(c)), "PATH_DENIED");
        }
        string target = Path.GetFullPath(Path.Combine(root, Path.Combine(parts)));
        Require(target.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase), "WORKSPACE_ESCAPE");
        var locks = new List<SafeFileHandle>();
        try
        {
            string parent = Path.GetDirectoryName(target)!;
            string current = Path.GetPathRoot(parent)!;
            locks.Add(OpenChecked(current, true));
            foreach (string part in parent[current.Length..].Split('\\', StringSplitOptions.RemoveEmptyEntries))
            {
                current = Path.Combine(current, part);
                locks.Add(OpenChecked(current, true));
            }
            using var handle = OpenChecked(target, false);
            using var stream = new FileStream(handle, FileAccess.Read);
            Require(stream.Length <= maxBytes, "FILE_TOO_LARGE");
            byte[] data = new byte[checked((int)stream.Length)];
            stream.ReadExactly(data);
            return new { ok = true, dataBase64 = Convert.ToBase64String(data), sha256 = Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant(), bytes = data.Length, handleVerified = true };
        }
        finally { for (int i = locks.Count - 1; i >= 0; i--) locks[i].Dispose(); }
    }
    public static int Main()
    {
        try
        {
            // Bounded stdin; a caller cannot make the trusted helper allocate arbitrary input.
            var input = new StringBuilder();
            int value;
            while ((value = Console.In.Read()) != -1) { Require(input.Length < 8192, "REQUEST_TOO_LARGE"); input.Append((char)value); }
            using var doc = JsonDocument.Parse(input.ToString());
            Console.WriteLine(JsonSerializer.Serialize(Read(doc.RootElement)));
            return 0;
        }
        catch (Exception e)
        {
            string code = e is InvalidOperationException ? e.Message : "FILE_GUARD_ERROR";
            Console.WriteLine(JsonSerializer.Serialize(new { ok = false, code }));
            return 2;
        }
    }
}
