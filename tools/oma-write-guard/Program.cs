using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

// Experimental, Host-only NTFS transactional backend. Never registered as an AGY tool.
// A failed/unsupported transaction has NO nontransactional fallback.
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
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileTransactedW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template, SafeFileHandle transaction, IntPtr miniVersion, IntPtr extra);
    [DllImport("ktmw32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateTransaction(IntPtr security, IntPtr guid, uint options, uint isolation, uint flags, uint timeout, string description);
    [DllImport("ktmw32.dll", SetLastError = true)]
    private static extern bool CommitTransaction(SafeFileHandle transaction);
    [DllImport("ktmw32.dll", SetLastError = true)]
    private static extern bool RollbackTransaction(SafeFileHandle transaction);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder buffer, uint size, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass, ref byte data, uint size);
    private static void Require(bool condition, string code) { if (!condition) throw new InvalidOperationException(code); }
    private static void Native(bool condition, string code)
    { if (!condition) throw new NativeFailure(code, Marshal.GetLastWin32Error()); }
    private sealed class NativeFailure(string code, int win32) : Exception(code) { public int Win32 { get; } = win32; }
    private static string Hash(byte[] value) => Convert.ToHexString(SHA256.HashData(value)).ToLowerInvariant();
    private static void Keys(JsonElement value, params string[] keys)
    {
        Require(value.ValueKind == JsonValueKind.Object, "INVALID_REQUEST");
        var seen = new HashSet<string>();
        foreach (var p in value.EnumerateObject()) Require(keys.Contains(p.Name) && seen.Add(p.Name), "INVALID_REQUEST");
        Require(seen.Count == keys.Length, "INVALID_REQUEST");
    }
    private static string ReadLine(int limit)
    {
        var text = new StringBuilder(); int c;
        while ((c = Console.In.Read()) != -1 && c != '\n') { Require(text.Length < limit, "REQUEST_TOO_LARGE"); text.Append((char)c); }
        return text.ToString().TrimEnd('\r');
    }
    private static void Verify(SafeFileHandle handle, string expected, bool directory)
    {
        Native(!handle.IsInvalid, "FILE_OPEN_DENIED");
        Native(GetFileInformationByHandle(handle, out var info), "IDENTITY_UNAVAILABLE");
        Require((info.Attributes & 0x400) == 0, "REPARSE_POINT_DENIED");
        Require(((info.Attributes & 0x10) != 0) == directory, "FILE_TYPE_DENIED");
        Require(directory || info.Links == 1, "HARDLINK_DENIED");
        var buffer = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
        Require(length > 0 && length < buffer.Capacity, "FINAL_PATH_UNAVAILABLE");
        string final = buffer.ToString();
        Require(final.StartsWith(@"\\?\", StringComparison.Ordinal) &&
            string.Equals(final[4..].TrimEnd('\\'), expected.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase), "FINAL_PATH_MISMATCH");
    }
    private static string Relative(string relative)
    {
        Require(relative.Length is > 0 and <= 1024 && !Path.IsPathRooted(relative), "PATH_DENIED");
        var parts = relative.Replace('\\', '/').Split('/');
        foreach (string part in parts)
        {
            Require(part.Length > 0 && part != "." && part != ".." && !part.EndsWith('.') && !part.EndsWith(' ')
                && !part.Any(c => c < 32 || ":*?\"<>|~".Contains(c)), "PATH_DENIED");
            Require(!Regex.IsMatch(part, @"^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)", RegexOptions.IgnoreCase), "PATH_DENIED");
            Require(!Regex.IsMatch(part, @"^(\.git|\.ssh|\.aws|\.azure|\.gemini|\.codex|\.agents|\.config|\.gnupg|credentials?|secrets?|\.env)(\.|$)|^\.(npmrc|pypirc)$|\.(pem|key|pfx|p12)$", RegexOptions.IgnoreCase), "PROTECTED_PATH");
        }
        string normalized = string.Join('/', parts);
        Require(!normalized.EndsWith("agents/registry.json", StringComparison.OrdinalIgnoreCase), "PROTECTED_PATH");
        return normalized;
    }
    private static void PinAncestors(string parent, List<SafeFileHandle> handles, HashSet<string> pinned)
    {
        string current = Path.GetPathRoot(parent)!;
        var paths = new List<string> { current };
        foreach (string part in parent[current.Length..].Split('\\', StringSplitOptions.RemoveEmptyEntries)) { current = Path.Combine(current, part); paths.Add(current); }
        foreach (string item in paths) if (pinned.Add(item))
        {
            // Pin directory identity and deny other write/delete opens for this operation.
            var handle = CreateFileW(item, 0x80, 1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            handles.Add(handle); Verify(handle, item, true);
        }
    }
    private static object Execute(JsonElement request)
    {
        Require(OperatingSystem.IsWindows(), "WINDOWS_REQUIRED");
        Keys(request, "version", "root", "changes", "expiresAt");
        Require(request.GetProperty("version").GetInt32() == 1, "INVALID_REQUEST");
        string root = request.GetProperty("root").GetString() ?? "";
        Require(root.Length > 3 && char.IsAsciiLetter(root[0]) && root[1] == ':' && root[2] == '\\', "ROOT_DENIED");
        root = Path.GetFullPath(root).TrimEnd('\\');
        Require(root.Length > 3, "ROOT_DENIED");
        Require(new DriveInfo(Path.GetPathRoot(root)!).DriveFormat == "NTFS", "BACKEND_UNSUPPORTED");
        var expires = request.GetProperty("expiresAt").GetDateTimeOffset();
        double remaining = (expires - DateTimeOffset.UtcNow).TotalMilliseconds;
        Require(remaining > 0 && remaining <= 90000, "CONTRACT_EXPIRED");
        var changes = request.GetProperty("changes");
        Require(changes.ValueKind == JsonValueKind.Array && changes.GetArrayLength() is > 0 and <= 32, "INVALID_CHANGES");
        using var transaction = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 1, 0, 0, (uint)Math.Ceiling(remaining), "OMA isolated write prototype");
        Native(!transaction.IsInvalid, "BACKEND_UNAVAILABLE");
        var handles = new List<SafeFileHandle>(); var streams = new List<FileStream>();
        var pinned = new HashSet<string>(StringComparer.OrdinalIgnoreCase); var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var receipt = new List<object>(); int totalBytes = 0; bool committed = false;
        try
        {
            foreach (var change in changes.EnumerateArray())
            {
                Keys(change, "operation", "path", "expectedHash", "dataBase64");
                string operation = change.GetProperty("operation").GetString() ?? "";
                Require(operation is "write" or "delete", "OPERATION_DENIED");
                string relative = Relative(change.GetProperty("path").GetString() ?? "");
                Require(names.Add(relative), "DUPLICATE_PATH");
                string target = Path.GetFullPath(Path.Combine(root, relative));
                Require(target.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase), "WORKSPACE_ESCAPE");
                string? expected = change.GetProperty("expectedHash").GetString();
                Require(expected == null || Regex.IsMatch(expected, "^[0-9a-f]{64}$"), "INVALID_HASH");
                Require(operation != "delete" || expected != null, "INVALID_DELETE");
                byte[] data = Convert.FromBase64String(change.GetProperty("dataBase64").GetString() ?? "");
                Require(operation != "delete" || data.Length == 0, "INVALID_DELETE");
                totalBytes += data.Length;
                Require(data.Length <= 131072 && totalBytes <= 1048576, "FILE_TOO_LARGE");
                _ = new UTF8Encoding(false, true).GetString(data);
                PinAncestors(Path.GetDirectoryName(target)!, handles, pinned);
                // CREATE_NEW when the Host expects absence; otherwise OPEN_EXISTING, never truncate before CAS.
                var handle = CreateFileTransactedW(target, 0xc0010000, 0, IntPtr.Zero, expected == null ? 1u : 3u,
                    0x00200000, IntPtr.Zero, transaction, IntPtr.Zero, IntPtr.Zero);
                handles.Add(handle); Verify(handle, target, false);
                var stream = new FileStream(handle, FileAccess.ReadWrite); streams.Add(stream);
                Require(stream.Length <= 131072, "FILE_TOO_LARGE");
                byte[] old = new byte[checked((int)stream.Length)]; stream.ReadExactly(old);
                Require(expected == null || Hash(old) == expected, "HASH_CONFLICT");
                if (operation == "write") { stream.Position = 0; stream.Write(data); stream.SetLength(data.Length); stream.Flush(true); }
                else
                {
                    byte delete = 1; Native(SetFileInformationByHandle(handle, 4, ref delete, 1), "DELETE_DENIED");
                    // Finish this file operation inside the active transaction; KTM retains
                    // transaction isolation while deletion is still uncommitted.
                    stream.Dispose();
                }
                receipt.Add(new { path = relative, operation, beforeHash = expected, afterHash = operation == "write" ? Hash(data) : null, bytes = data.Length });
            }
            // No task-controlled tool can commit: the Host owns this private stdin protocol.
            Console.WriteLine(JsonSerializer.Serialize(new { ok = true, state = "PREPARED", backend = "NTFS_TXF_EXPERIMENTAL", changes = receipt }));
            Console.Out.Flush();
            var decisionRead = Task.Run(() => ReadLine(256));
            int waitMs = Math.Max(1, (int)(expires - DateTimeOffset.UtcNow).TotalMilliseconds);
            Require(decisionRead.Wait(waitMs), "CONTRACT_EXPIRED");
            using var decision = JsonDocument.Parse(decisionRead.Result);
            Keys(decision.RootElement, "decision");
            string action = decision.RootElement.GetProperty("decision").GetString() ?? "";
            Require(action is "COMMIT" or "ABORT", "INVALID_DECISION");
            if (action == "ABORT") { Native(RollbackTransaction(transaction), "ROLLBACK_FAILED"); return new { ok = true, state = "ABORTED" }; }
            Require(DateTimeOffset.UtcNow < expires, "CONTRACT_EXPIRED");
            Native(CommitTransaction(transaction), "COMMIT_FAILED"); committed = true;
            return new { ok = true, state = "COMMITTED", backend = "NTFS_TXF_EXPERIMENTAL", handleVerified = true, changes = receipt };
        }
        finally
        {
            if (!committed) RollbackTransaction(transaction);
            for (int i = streams.Count - 1; i >= 0; i--) streams[i].Dispose();
            for (int i = handles.Count - 1; i >= 0; i--) handles[i].Dispose();
        }
    }
    public static int Main()
    {
        try
        {
            using var doc = JsonDocument.Parse(ReadLine(2097152));
            Console.WriteLine(JsonSerializer.Serialize(Execute(doc.RootElement))); return 0;
        }
        catch (Exception e)
        {
            Console.WriteLine(JsonSerializer.Serialize(new { ok = false, state = "REJECTED", code = e is InvalidOperationException or NativeFailure ? e.Message : "WRITE_GUARD_ERROR", win32 = (e as NativeFailure)?.Win32 })); return 2;
        }
    }
}
