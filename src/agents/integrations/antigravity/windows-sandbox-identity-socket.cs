// Local Hyper-V identity probe. Guest sends exactly one 32-character challenge
// to its parent. The host never sends data and obtains VM identity from Winsock.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

public sealed class OmaSandboxIdentityResult
{
    public string Status { get; internal set; }
    public string RuntimeTag { get; internal set; }
    public string Session { get; internal set; }
    public string ChallengeSha256 { get; internal set; }
    public string ReceivedUtc { get; internal set; }
}

internal static class OmaHvSocket
{
    internal const int Family = 34, WouldBlock = 10035;
    internal static readonly Guid Children = new Guid("90db8b89-0d35-4f79-8ce9-49ea0ac8b7cd"),
        Parent = new Guid("a42e7cda-d03f-480c-9cc2-a4de20abb878"),
        Loopback = new Guid("e0e16197-dd56-4a10-9195-5ee7a155a838"),
        Broadcast = new Guid("ffffffff-ffff-ffff-ffff-ffffffffffff");
    internal static readonly IntPtr Invalid = new IntPtr(-1);
    [StructLayout(LayoutKind.Sequential)] internal struct Address {
        internal ushort family, reserved;
        internal Guid vmId, service;
        internal Address(Guid vm,Guid app) { family = Family; reserved=0; vmId=vm; service=app; }
    }
    [StructLayout(LayoutKind.Sequential)] internal struct Set {
        internal uint count;
        [MarshalAs(UnmanagedType.ByValArray,SizeConst=64)] internal IntPtr[] handles;
        internal Set(IntPtr handle) {count=1;handles=new IntPtr[64];handles[0]=handle;}
    }
    [StructLayout(LayoutKind.Sequential)] internal struct Timeval { internal int seconds, micros; }
    [DllImport("ws2_32.dll")] internal static extern int WSAStartup(ushort version,[Out]byte[] data);
    [DllImport("ws2_32.dll")] internal static extern int WSACleanup();
    [DllImport("ws2_32.dll")] internal static extern int WSAGetLastError();
    [DllImport("ws2_32.dll")] static extern IntPtr socket(int af,int type,int protocol);
    [DllImport("ws2_32.dll")] static extern int ioctlsocket(IntPtr fd,uint command,ref uint mode);
    [DllImport("ws2_32.dll")] internal static extern int bind(IntPtr fd,ref Address address,int size);
    [DllImport("ws2_32.dll")] internal static extern int listen(IntPtr fd,int backlog);
    [DllImport("ws2_32.dll")] internal static extern IntPtr accept(IntPtr fd,out Address peer,ref int size);
    [DllImport("ws2_32.dll")] internal static extern int getpeername(IntPtr fd,out Address peer,ref int size);
    [DllImport("ws2_32.dll")] internal static extern int connect(IntPtr fd,ref Address address,int size);
    [DllImport("ws2_32.dll")] internal static extern int select(int nfds,IntPtr read,ref Set write,ref Set error,ref Timeval timeout);
    [DllImport("ws2_32.dll")] internal static extern int getsockopt(IntPtr fd,int level,int opt,out int value,ref int size);
    [DllImport("ws2_32.dll")] internal static extern int recv(IntPtr fd,[Out]byte[] body,int size,int flags);
    [DllImport("ws2_32.dll")] internal static extern int send(IntPtr fd,byte[] body,int size,int flags);
    [DllImport("ws2_32.dll")] internal static extern int closesocket(IntPtr fd);
    internal static bool Hex(string value) {
        if(value==null || value.Length!=32)return false;
        foreach(char c in value)if(!(c>='0' && c<='9' || c>='a' && c<='f'))return false;
        return true;
    }
    internal static bool Vm(Guid id) {return id!=Guid.Empty && id!=Parent && id!=Children && id!=Broadcast && id!=Loopback;}
    internal static Guid Service(string session) {
        Guid id;
        if(!Hex(session) || !Guid.TryParseExact(session,"N",out id) || !Vm(id))throw new ArgumentException("INVALID_SESSION");
        return id;
    }
    internal static string Hash(string text) {
        using(var hash=SHA256.Create())return BitConverter.ToString(hash.ComputeHash(Encoding.ASCII.GetBytes(text))).Replace("-","").ToLowerInvariant();
    }
    internal static string Error(string at) {return at+"_"+WSAGetLastError();}
    internal static void NonBlocking(IntPtr fd) {
        uint on=1;
        if(ioctlsocket(fd,0x8004667eU,ref on)!=0)throw new InvalidOperationException(Error("NONBLOCKING_FAILED"));
    }
    internal static IntPtr Open() {
        IntPtr fd=socket(Family,1,1); // AF_HYPERV, SOCK_STREAM, HV_PROTOCOL_RAW
        if(fd==Invalid)throw new InvalidOperationException(Error("SOCKET_FAILED"));
        try {NonBlocking(fd);return fd;} catch {closesocket(fd);throw;}
    }
    internal static readonly int AddressSize=Marshal.SizeOf(typeof(Address));
}

internal sealed class OmaIdentityFrame
{
    private readonly StringBuilder value=new StringBuilder(32);
    internal bool Append(byte[] buffer,int count) {
        if(count<=0 || count>buffer.Length || value.Length+count>32)return false;
        for(int i=0;i<count;i++){
            byte c=buffer[i];
            if(!(c>=48 && c<=57 || c>=97 && c<=102))return false;
            value.Append((char)c);
        }
        return true;
    }
    internal string DigestAtEof() {return value.Length==32 ? OmaHvSocket.Hash(value.ToString()) : null;}
}

public sealed class OmaSandboxIdentityListener : IDisposable
{
    private readonly string session;
    private IntPtr listener=OmaHvSocket.Invalid;
    private Thread worker;
    private volatile bool stop;
    private string status="NO_GUEST_CONNECTION", received, runtimeTag, receivedUtc;
    private int finished;
    private OmaSandboxIdentityListener(string name) {session=name;}

    public static OmaSandboxIdentityListener Start(string session) {
        Guid service=OmaHvSocket.Service(session);
        var self=new OmaSandboxIdentityListener(session);
        if(OmaHvSocket.WSAStartup(0x0202,new byte[512])!=0)throw new InvalidOperationException("WINSOCK_UNAVAILABLE");
        try {
            self.listener=OmaHvSocket.Open();
            var endpoint=new OmaHvSocket.Address(OmaHvSocket.Children,service);
            if(OmaHvSocket.bind(self.listener,ref endpoint,OmaHvSocket.AddressSize)!=0)throw new InvalidOperationException(OmaHvSocket.Error("BIND_FAILED"));
            if(OmaHvSocket.listen(self.listener,1)!=0)throw new InvalidOperationException(OmaHvSocket.Error("LISTEN_FAILED"));
            self.worker=new Thread(self.Observe);self.worker.IsBackground=true;self.worker.Start();
            return self;
        } catch {
            if(self.listener!=OmaHvSocket.Invalid)OmaHvSocket.closesocket(self.listener);
            OmaHvSocket.WSACleanup();throw;
        }
    }
    private void Observe() {
        IntPtr socket=OmaHvSocket.Invalid;
        try {
            var timer=Stopwatch.StartNew();
            while(!stop && timer.ElapsedMilliseconds<125000){
                int size=OmaHvSocket.AddressSize; OmaHvSocket.Address peer;
                socket=OmaHvSocket.accept(listener,out peer,ref size);
                if(socket!=OmaHvSocket.Invalid){
                    if(size!=OmaHvSocket.AddressSize || peer.family!=OmaHvSocket.Family || !OmaHvSocket.Vm(peer.vmId)){
                        status="INVALID_KERNEL_PEER";return;
                    }
                    // accept() already supplies a kernel peer address. When the
                    // provider also implements getpeername(), the two must agree.
                    OmaHvSocket.Address second;int n=OmaHvSocket.AddressSize;
                    int rc=OmaHvSocket.getpeername(socket,out second,ref n);
                    if(rc==0 && (n!=size || second.family!=peer.family || second.vmId!=peer.vmId)) {status="INCONSISTENT_KERNEL_PEER";return;}
                    if(rc!=0 && OmaHvSocket.WSAGetLastError()!=10045) {status="PEER_QUERY_FAILED";return;}
                    OmaHvSocket.NonBlocking(socket);
                    ReadChallenge(socket,peer.vmId);
                    return;
                }
                int error=OmaHvSocket.WSAGetLastError();
                if(error!=OmaHvSocket.WouldBlock){status="ACCEPT_FAILED_"+error;return;}
                Thread.Sleep(25);
            }
        } catch {status="SOCKET_OBSERVATION_FAILED";}
        finally{
            if(socket!=OmaHvSocket.Invalid)OmaHvSocket.closesocket(socket);
            OmaHvSocket.closesocket(listener);OmaHvSocket.WSACleanup();
        }
    }
    private void ReadChallenge(IntPtr socket,Guid peer) {
        var timer=Stopwatch.StartNew();
        byte[] buffer=new byte[33];var frame=new OmaIdentityFrame();
        status="FRAME_TIMEOUT";
        while(!stop && timer.ElapsedMilliseconds<3000){
            int n=OmaHvSocket.recv(socket,buffer,buffer.Length,0);
            if(n<0){
                if(OmaHvSocket.WSAGetLastError()!=OmaHvSocket.WouldBlock){status="FRAME_READ_FAILED";return;}
                Thread.Sleep(10);continue;
            }
            if(n==0){
                received=frame.DigestAtEof();
                if(received==null){status="INVALID_CHALLENGE_FRAME";return;}
                receivedUtc=DateTime.UtcNow.ToString("o");
                runtimeTag=OmaHvSocket.Hash(session+"|"+peer.ToString("D"));
                status="FRAME_RECEIVED";return;
            }
            if(!frame.Append(buffer,n)){status="INVALID_CHALLENGE_FRAME";return;}
        }
    }
    public OmaSandboxIdentityResult Finish(string expectedChallenge) {
        if(Interlocked.Exchange(ref finished,1)!=0)return new OmaSandboxIdentityResult{Status="ALREADY_FINISHED"};
        if(!OmaHvSocket.Hex(expectedChallenge))return new OmaSandboxIdentityResult{Status="INVALID_EXPECTED_CHALLENGE"};
        if(!worker.Join(1500))return new OmaSandboxIdentityResult{Status="NO_COMPLETED_FRAME"};
        if(status!="FRAME_RECEIVED")return new OmaSandboxIdentityResult{Status=status};
        if(received!=OmaHvSocket.Hash(expectedChallenge))return new OmaSandboxIdentityResult{Status="CHALLENGE_MISMATCH"};
        return new OmaSandboxIdentityResult{Status="MATCH",Session=session,RuntimeTag=runtimeTag,ChallengeSha256=received,ReceivedUtc=receivedUtc};
    }
    public void Dispose() { stop=true; if(worker!=null)worker.Join(1500); }
}

public static class OmaSandboxIdentityGuest
{
    public static string SendChallenge(string session,string challenge) {
        return SendToPartition(OmaHvSocket.Parent,OmaHvSocket.Service(session),challenge);
    }
    // The production guest always calls its parent. The other endpoint is
    // a same-partition transport control, with no guest identity authority.
    internal static string SendToPartition(Guid partition,Guid service,string challenge) {
        if(partition!=OmaHvSocket.Parent && partition!=OmaHvSocket.Loopback)return "INVALID_PARTITION";
        if(!OmaHvSocket.Vm(service))return "INVALID_SERVICE";
        if(!OmaHvSocket.Hex(challenge))return "INVALID_CHALLENGE";
        if(OmaHvSocket.WSAStartup(0x0202,new byte[512])!=0)return "WINSOCK_UNAVAILABLE";
        IntPtr fd=OmaHvSocket.Invalid;
        try {
            fd=OmaHvSocket.Open();
            var target=new OmaHvSocket.Address(partition,service);
            var timer=Stopwatch.StartNew();
            if(OmaHvSocket.connect(fd,ref target,OmaHvSocket.AddressSize)!=0){
                int error=OmaHvSocket.WSAGetLastError();
                if(error!=OmaHvSocket.WouldBlock && error!=10036)return "CONNECT_FAILED_"+error;
                var writable=new OmaHvSocket.Set(fd);
                var errors=new OmaHvSocket.Set(fd); var timeout=new OmaHvSocket.Timeval{seconds=3,micros=0};
                int ready=OmaHvSocket.select(0,IntPtr.Zero,ref writable,ref errors,ref timeout);
                if(ready==0)return "CONNECT_TIMEOUT";
                if(ready<0)return OmaHvSocket.Error("CONNECT_WAIT_FAILED");
                int size=4,pending;
                if(OmaHvSocket.getsockopt(fd,0xffff,0x1007,out pending,ref size)!=0)return OmaHvSocket.Error("CONNECT_RESULT_FAILED");
                if(pending!=0 || writable.count!=1 || errors.count!=0)return "CONNECT_FAILED_"+pending;
            }
            byte[] token=Encoding.ASCII.GetBytes(challenge);
            int sent=0;
            while(sent<token.Length && timer.ElapsedMilliseconds<4000){
                byte[] rest=new byte[token.Length-sent]; Buffer.BlockCopy(token,sent,rest,0,rest.Length);
                int n=OmaHvSocket.send(fd,rest,rest.Length,0);
                if(n>0){sent+=n;continue;}
                if(n==0 || OmaHvSocket.WSAGetLastError()!=OmaHvSocket.WouldBlock)return "SEND_FAILED";
                Thread.Sleep(10);
            }
            return sent==32 ? "CHALLENGE_SENT" : "SEND_TIMEOUT";
        } catch {return "IDENTITY_SOCKET_UNAVAILABLE";}
        finally {if(fd!=OmaHvSocket.Invalid)OmaHvSocket.closesocket(fd);OmaHvSocket.WSACleanup();}
    }
}
