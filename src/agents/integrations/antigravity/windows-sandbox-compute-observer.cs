// HCS inventory. Only the separately selected identity probe registers one temporary
// Hyper-V service. Its elevated helper does not read files, open a guest socket, or run tasks.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

public static class OmaSandboxComputeObserver
{
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("computecore.dll")]
    static extern IntPtr HcsCreateOperation(IntPtr context, IntPtr callback);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("computecore.dll", CharSet=CharSet.Unicode)]
    static extern int HcsEnumerateComputeSystems(string query, IntPtr operation);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("computecore.dll")]
    static extern int HcsWaitForOperationResult(IntPtr operation, uint timeoutMs, out IntPtr result);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("computecore.dll")]
    static extern void HcsCloseOperation(IntPtr operation);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    const string ServiceRoot = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Virtualization\GuestCommunicationServices";
    const int ReadKey = 0x20019, WriteProbe = ReadKey | 0x0002 | 0x10000;
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int RegCreateKeyExW(SafeRegistryHandle parent,string name,int reserved,string keyClass,int options,
        int access,IntPtr attributes,out SafeRegistryHandle key,out int disposition);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int RegOpenKeyExW(SafeRegistryHandle parent,string name,int options,int access,out SafeRegistryHandle key);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32), DllImport("ntdll.dll")]
    static extern int NtDeleteKey(SafeRegistryHandle key);

    static string ServiceName(string session)
    {
        Guid id;
        if (!Guid.TryParseExact(session,"N",out id) || session != id.ToString("N") || session[12]!='4' ||
            "89ab".IndexOf(session[16])<0) throw new ArgumentException("Invalid identity session");
        return id.ToString("D");
    }

    public static string InspectService(string session)
    {
        string name = ServiceName(session);
        using (var machine=RegistryKey.OpenBaseKey(RegistryHive.LocalMachine,RegistryView.Registry64))
        using (var parent=machine.OpenSubKey(ServiceRoot))
        {
            if (parent==null) return "PARENT_UNAVAILABLE";
            SafeRegistryHandle handle;
            int status=RegOpenKeyExW(parent.Handle,name,0,ReadKey|0x0100,out handle);
            using (handle)
            {
                if (status==2) return "ABSENT";
                if (status!=0) return "UNAVAILABLE";
                using (var key=RegistryKey.FromHandle(handle,RegistryView.Registry64))
                    return key.ValueCount==1 && key.SubKeyCount==0 &&
                        String.Equals(key.GetValue("ElementName") as string,"OMA identity "+session,StringComparison.Ordinal)
                        && key.GetValueKind("ElementName")==RegistryValueKind.String ? "OWNED" : "OTHER";
            }
        }
    }

    static void WithIdentityService(string session,Action observe)
    {
        string name=ServiceName(session);
        using (var machine=RegistryKey.OpenBaseKey(RegistryHive.LocalMachine,RegistryView.Registry64))
        using (var parent=machine.OpenSubKey(ServiceRoot,RegistryKeyPermissionCheck.Default,
                     System.Security.AccessControl.RegistryRights.CreateSubKey))
        {
            if (parent==null) throw new IOException("Identity service parent unavailable");
            SafeRegistryHandle handle;
            int disposition;
            int status=RegCreateKeyExW(parent.Handle,name,0,null,1 /* REG_OPTION_VOLATILE */,WriteProbe|0x0100,
                IntPtr.Zero,out handle,out disposition);
            using (handle)
            {
                if (status!=0) throw new IOException("Identity service registration failed: "+status);
                if (disposition!=1) throw new IOException("Identity service already exists");
                // Keep the handle obtained at exclusive creation until deletion. Never
                // delete by name, recurse, or attempt cleanup of a collision.
                using (var key=RegistryKey.FromHandle(handle,RegistryView.Registry64))
                {
                    try
                    {
                        key.SetValue("ElementName","OMA identity "+session,RegistryValueKind.String);
                        if (InspectService(session)!="OWNED") throw new IOException("Identity service readback failed");
                        observe();
                    }
                    finally
                    {
                        try { key.DeleteValue("ElementName",false); }
                        finally
                        {
                            int deleted=NtDeleteKey(handle);
                            if (deleted!=0) throw new IOException("Identity service cleanup failed: "+deleted.ToString("X8"));
                        }
                    }
                }
            }
            if (InspectService(session)!="ABSENT") throw new IOException("Identity service removal not confirmed");
        }
    }

    // The HCS logical Id is an arbitrary string. RuntimeId is the Hyper-V VM GUID.
    // They are different namespaces even when they have the same printable value.
    sealed class VmIdentity
    {
        public string systemTag { get; set; }
        public string runtimeTag { get; set; }
    }

    static string Digest(string text)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-","").ToLowerInvariant();
    }

    static string Tag(string salt, string value)
    {
        Guid id;
        if (!Guid.TryParse(value, out id) || id == Guid.Empty) return null;
        return Digest(salt+"|"+id.ToString("D"));
    }

    static List<VmIdentity> ParseVirtualMachines(string salt, string document)
    {
        var rows = Json.DeserializeObject(document) as object[];
        if (rows == null) throw new InvalidDataException("Unexpected HCS response");
        var identities = new List<VmIdentity>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in rows)
        {
            var row = item as Dictionary<string,object>;
            object type, logicalId, rawRuntimeId;
            if (row == null || !row.TryGetValue("SystemType", out type) || !(type is string))
                throw new InvalidDataException("Missing HCS system type");
            if (String.Equals((string)type,"Container",StringComparison.OrdinalIgnoreCase)) continue;
            if (!String.Equals((string)type,"VirtualMachine",StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Unexpected HCS system type");
            if (!row.TryGetValue("Id",out logicalId) || String.IsNullOrWhiteSpace(logicalId as string) || !seen.Add((string)logicalId))
                throw new InvalidDataException("Missing or duplicate HCS VM identity");
            string runtimeTag = null;
            if (row.TryGetValue("RuntimeId",out rawRuntimeId) && rawRuntimeId != null)
            {
                Guid runtime;
                if (!(rawRuntimeId is string) || !Guid.TryParse((string)rawRuntimeId,out runtime))
                    throw new InvalidDataException("Unexpected HCS VM runtime identity");
                runtimeTag = Tag(salt, (string)rawRuntimeId);
            }
            identities.Add(new VmIdentity {systemTag=Digest(salt+"|hcs-system|"+((string)logicalId).ToUpperInvariant()),runtimeTag=runtimeTag});
        }
        return identities;
    }

    static List<VmIdentity> Inventory(string salt)
    {
        IntPtr operation = HcsCreateOperation(IntPtr.Zero, IntPtr.Zero), result = IntPtr.Zero;
        if (operation == IntPtr.Zero) throw new InvalidOperationException("Missing HCS enumeration operation");
        try
        {
            Marshal.ThrowExceptionForHR(HcsEnumerateComputeSystems("{\"Types\":[\"VirtualMachine\"]}", operation));
            Marshal.ThrowExceptionForHR(HcsWaitForOperationResult(operation, 3000, out result));
            return ParseVirtualMachines(salt,Marshal.PtrToStringUni(result));
        }
        finally { if (result != IntPtr.Zero) LocalFree(result); HcsCloseOperation(operation); }
    }

    sealed class Baseline
    {
        readonly Dictionary<string,string> systems = new Dictionary<string,string>();
        readonly HashSet<string> runtimes = new HashSet<string>();

        public Baseline(List<VmIdentity> first)
        {
            foreach (var vm in first)
            {
                systems.Add(vm.systemTag,vm.runtimeTag);
                if (vm.runtimeTag != null) runtimes.Add(vm.runtimeTag);
            }
        }

        public List<VmIdentity> Candidates(List<VmIdentity> inventory)
        {
            var candidates = new List<VmIdentity>();
            foreach (var vm in inventory)
            {
                string originalRuntime;
                if (systems.TryGetValue(vm.systemTag, out originalRuntime))
                {
                    if (vm.runtimeTag != originalRuntime)
                        throw new InvalidDataException("Baseline HCS system runtime changed");
                    continue;
                }
                if (vm.runtimeTag != null && runtimes.Contains(vm.runtimeTag))
                    throw new InvalidDataException("Baseline HCS runtime changed systems");
                candidates.Add(vm);
            }
            return candidates;
        }
    }

    public static void Run(string session)
    {
        RunObserver(session,false);
    }

    public static void RunIdentityProbe(string session)
    {
        ServiceName(session);
        RunObserver(session,true);
    }

    static bool Send(NamedPipeClientStream pipe, object row)
    {
        byte[] bytes=Encoding.UTF8.GetBytes(Json.Serialize(row)+"\n");
        if (bytes.Length>32768) throw new InvalidDataException("HCS sample exceeds bound");
        try
        {
            IAsyncResult write=pipe.BeginWrite(bytes,0,bytes.Length,null,null);
            using (var done=write.AsyncWaitHandle)
            {
                if (!done.WaitOne(3000)) { pipe.Dispose(); return false; }
                pipe.EndWrite(write);
            }
            return true;
        }
        catch (IOException) { return false; }
    }

    static void RunObserver(string session,bool identityProbe)
    {
        Guid id;
        if (!Guid.TryParseExact(session,"N",out id) || session != id.ToString("N"))
            throw new ArgumentException("Invalid diagnostic session");
        using (var pipe = new NamedPipeClientStream(".","oma-sandbox-observer-"+session,
            PipeDirection.Out,PipeOptions.Asynchronous,TokenImpersonationLevel.Anonymous))
        {
            pipe.Connect(10000);
            Action observe = delegate {
                Baseline baseline = null;
                var timer = System.Diagnostics.Stopwatch.StartNew();
                for (int index=0; timer.Elapsed.TotalSeconds < 125; index++)
                {
                    try
                    {
                        var inventory = Inventory(session);
                        if (baseline == null) baseline = new Baseline(inventory);
                        var instances = baseline.Candidates(inventory);
                        var tags = new HashSet<string>();
                        foreach (var vm in instances)
                            if (vm.runtimeTag != null) tags.Add(vm.runtimeTag);
                        if (!Send(pipe,new {index=index, utc=DateTime.UtcNow.ToString("o"), available=true,
                            identitySchema="hcs-vm-row-v1",identityRegistered=identityProbe,tags=tags,instances=instances})) return;
                    }
                    catch (Exception e)
                    {
                        Send(pipe,new {index=index, utc=DateTime.UtcNow.ToString("o"), available=false, hresult=e.HResult.ToString("X8")});
                        return;
                    }
                    Thread.Sleep(800);
                }
            };
            if (identityProbe) WithIdentityService(session,observe);
            else observe();
        }
    }
}
