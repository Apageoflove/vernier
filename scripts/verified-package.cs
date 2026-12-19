// Exclusive Windows package verifier. Read trusted SHA256, size and relative name triples from stdin.
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

internal static unsafe class VerifiedPackage {
    const uint Dir = 16, InvalidAttributes = 0x400 | 0x40;
    const uint OpenLink = 0x00200000, Backup = 0x02000000;
    static readonly IntPtr Bad = new IntPtr(-1);
    const string K = "kernel32.dll", Cng = @"C:\Windows\System32\bcrypt.dll";
    [StructLayout(LayoutKind.Sequential, Pack=4)]
    struct Info {
        public uint Attr; public long Created, Accessed, Written; public uint Volume, High, Low, Links; public ulong Index;
        public long Size { get { return ((long)High << 32) | Low; } }
    }
    [StructLayout(LayoutKind.Sequential, Pack=4, CharSet=CharSet.Unicode)]
    struct Entry {
        public uint Attr; public long Created, Accessed, Written; public uint High, Low, Tag, Reserved;
        public fixed char Name[260]; public fixed char Short[14];
    }
    [DllImport(K, CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr sa, uint how, uint flags, IntPtr template);
    [DllImport(K, SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr h, out Info info);
    [DllImport(K)] static extern uint GetFileType(IntPtr h);
    [DllImport(K, ExactSpelling=true, SetLastError=true)] static extern uint GetFinalPathNameByHandleW(IntPtr h, char* buf, uint length, uint flags);
    [DllImport(K, SetLastError=true)] static extern bool ReadFile(IntPtr h, byte* buf, int len, out int n, IntPtr ov);
    [DllImport(K)] static extern bool CloseHandle(IntPtr h);
    [DllImport(K, CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern IntPtr FindFirstFileExW(string path, int info, out Entry e, int search, IntPtr filter, uint flags);
    [DllImport(K, ExactSpelling=true, SetLastError=true)] static extern bool FindNextFileW(IntPtr h, out Entry e);
    [DllImport(K)] static extern bool FindClose(IntPtr h);
    [DllImport(Cng, CharSet=CharSet.Unicode)] static extern int BCryptOpenAlgorithmProvider(out IntPtr alg, string name, string impl, uint flags);
    [DllImport(Cng)] static extern int BCryptCreateHash(IntPtr alg, out IntPtr hash, IntPtr obj, int len, IntPtr key, int size, uint flags);
    [DllImport(Cng)] static extern int BCryptHashData(IntPtr hash, byte* bytes, int size, uint flags);
    [DllImport(Cng)] static extern int BCryptFinishHash(IntPtr hash, byte* digest, int size, uint flags);
    [DllImport(Cng)] static extern int BCryptDestroyHash(IntPtr hash);
    [DllImport(Cng)] static extern int BCryptCloseAlgorithmProvider(IntPtr alg, uint flags);

    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeName { public ushort Length, MaxLength; public char* Value; }
    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes {
        public int Length; public IntPtr Parent; public UnicodeName* Name;
        public uint Flags; public IntPtr Security, Qos;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Status { public IntPtr Code, Bytes; }
    [DllImport("ntdll.dll")]
    static extern int NtOpenFile(out IntPtr file, uint access, ref ObjectAttributes attrs, out Status io, uint share, uint flags);
    // Open one component relative to a pinned parent, with no reparsing or write/delete sharing.
    static IntPtr OpenLeaf(Node n) {
        fixed (char* value=n.Leaf) {
            ushort len=checked((ushort)(n.Leaf.Length*2));
            var name=new UnicodeName {Value=value, Length=len, MaxLength=len};
            var attrs=new ObjectAttributes {Length=sizeof(ObjectAttributes), Parent=n.Parent.Handle, Name=&name, Flags=0x1000};
            IntPtr h; Status io;
            int status=NtOpenFile(out h,0x100081,ref attrs,out io,1,0x00200000|0x20|0x40|4);
            if (status!=0) throw new IOException("open "+status.ToString("x")+" "+n.Path);
            return h;
        }
    }

    // Index every expected component, including implicit parent directories.
    sealed class Node {
        public readonly string Path; public string Leaf; public Node Parent;
        public readonly Dictionary<string,Node> Children;
        public readonly long Size;
        public readonly byte[] Digest;
        public IntPtr Handle;
        public Info First;
        public long Written, Created, ObservedSize;
        public int ObservedChildren;
        public bool Seen;
        public Node(string path, long size = -1, byte[] digest = null) {
            Path = path; Size = size; Digest = digest;
            if (digest == null) Children = new Dictionary<string,Node>(StringComparer.Ordinal);
        }
    }
    static readonly List<Node> files = new List<Node>(), parents = new List<Node>();
    static readonly List<List<Node>> levels = new List<List<Node>>();
    static long total;
    // Report missing or altered regular files only after every safety check has passed.
    static int mismatch;
    static IntPtr algorithm;
    static readonly ParallelOptions options = new ParallelOptions();
    // Reject aliases, ADS, ambiguous separators and device names before opening anything.
    static readonly char[] invalid = Path.GetInvalidFileNameChars();
    static void Name(string s) {
        if (s.Length == 0 || s.Length > 255 || s[s.Length-1] == '.' || s[s.Length-1] == ' ' || s.IndexOfAny(invalid) >= 0)
            throw new IOException("unsafe name");
        int i = s.IndexOf('.');
        string p = (i < 0 ? s : s.Substring(0,i)).TrimEnd(' ').ToUpperInvariant();
        if (p == "NUL" || p == "CON" || p == "AUX" || p == "PRN" || p == "CONIN$" || p == "CONOUT$" ||
            (p.Length == 4 && (p.StartsWith("LPT",StringComparison.Ordinal) || p.StartsWith("COM",StringComparison.Ordinal)) &&
             "0123456789\u00b9\u00b2\u00b3".IndexOf(p[3]) >= 0)) throw new IOException("device");
    }
    // Decode only exact lowercase SHA-256 digests.
    static byte[] Digest(string s) {
        if (s.Length != 64) throw new IOException("digest length");
        byte[] bytes = new byte[32];
        for (int i=0;i<64;i++) {
            int v = s[i] >= '0' && s[i] <= '9' ? s[i]-'0' : s[i] >= 'a' && s[i] <= 'f' ? s[i]-'a'+10 : -1;
            if (v < 0) throw new IOException("digest");
            bytes[i/2] = (byte)((bytes[i/2]<<4) | v);
        }
        return bytes;
    }
    // Only an absolute local drive root may be supplied by the caller.
    static Node Root(string root) {
        if (root.Length < 4 || root[0]<'A' || root[0]>'Z' || root[1]!=':' || root[2]!='\\' || root.Length>1024)
            throw new IOException("absolute root");
        string path = @"\\?\" + root.Substring(0,2);
        string[] parts = root.Substring(3).Split('\\');
        for (int i=0;i<parts.Length;i++) {
            Name(parts[i]); path += "\\" + parts[i];
            if (i < parts.Length-1) parents.Add(new Node(path));
        }
        Node n = new Node(path);
        levels.Add(new List<Node> {n});
        return n;
    }
    // Build the expected tree without trusting any candidate-supplied manifest.
    static void Load(Node root) {
        var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false,true), false, 65536);
        var unique = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        string line;
        while ((line=reader.ReadLine()) != null) {
            string[] fields = line.Split('\t');
            long size;
            if (fields.Length != 3 || !long.TryParse(fields[1],System.Globalization.NumberStyles.None,System.Globalization.CultureInfo.InvariantCulture,out size)
                || !unique.Add(fields[2]) || fields[2].Length>2048) throw new IOException("manifest");
            var node = root;
            string[] parts = fields[2].Split('/');
            for (int i=0;i<parts.Length;i++) {
                Node next;
                string part = parts[i];
                if (node.Children == null) throw new IOException("prefix");
                if (!node.Children.TryGetValue(part,out next)) {
                    Name(part);
                    string path = node.Path + "\\" + part;
                    if (i == parts.Length-1) {
                        next = new Node(path,size,Digest(fields[0]));
                        files.Add(next);
                        total = checked(total + size);
                    } else {
                        next = new Node(path);
                        if (levels.Count <= i+1) levels.Add(new List<Node>());
                        levels[i+1].Add(next);
                    }
                    next.Leaf=part; next.Parent=node; node.Children.Add(part,next);
                } else if (i == parts.Length-1) throw new IOException("duplicate");
                node = next;
            }
        }
        if (files.Count==0) throw new IOException("empty inventory");
    }
    // Verify each opened object is a regular disk object with the expected type and link count.
    static Info Inspect(IntPtr h, Node n) {
        Info info;
        bool dir = n.Children != null;
        if (!GetFileInformationByHandle(h,out info) || (info.Attr & InvalidAttributes)!=0 || ((info.Attr & Dir)!=0)!=dir ||
            (!dir && (info.Links!=1 || info.Size!=n.ObservedSize || info.Written!=n.Written || info.Created!=n.Created)))
            throw new IOException("type/size/link/metadata "+n.Path);
        return info;
    }
    // Check canonical DOS name through the locked handle, including all ancestors.
    static void FinalPath(IntPtr h, string path) {
        char* buf = stackalloc char[path.Length+2];
        uint length = GetFinalPathNameByHandleW(h,buf,(uint)path.Length+2,0);
        if (length!=path.Length || !String.Equals(new string(buf,0,(int)length),path,StringComparison.OrdinalIgnoreCase))
            throw new IOException("final path "+Marshal.GetLastWin32Error()+" "+path);
    }
    // Keep the object identity stable during use; refuse drift even for same-length data.
    static void Finish(IntPtr h, Node n, Info first) {
        Info end = Inspect(h,n);
        if (first.Volume!=end.Volume || first.Index!=end.Index || first.Attr!=end.Attr || first.Created!=end.Created ||
            first.Written!=end.Written || first.Size!=end.Size || first.Links!=end.Links)
            throw new IOException("identity "+n.Path);
        FinalPath(h,n.Path);
    }
    // Keep directories pinned while checking descendants; shared ancestors may host unrelated writers.
    static void OpenDirectory(Node n, bool ancestor) {
        var h = CreateFileW(n.Path,0x80,ancestor ? 3u : 1u,IntPtr.Zero,3,Backup|OpenLink,IntPtr.Zero);
        if (h==Bad) throw new IOException("directory "+Marshal.GetLastWin32Error()+" "+n.Path);
        n.Handle = h;
        if (GetFileType(h)!=1) throw new IOException("non-disk");
        n.First = Inspect(h,n);
        FinalPath(h,n.Path);
    }
    // Enumerate actual names and metadata, rejecting every extra directory, even if empty.
    static void ListDirectory(Node dir, bool last) {
        Entry e;
        var find = FindFirstFileExW(dir.Path+@"\*",1,out e,0,IntPtr.Zero,0);
        if (find==Bad) throw new IOException("enumeration "+Marshal.GetLastWin32Error()+" "+dir.Path);
        try {
            int count = 0;
            do {
                string name = new string(e.Name);
                if (name=="." || name=="..") continue;
                Node n;
                if (!dir.Children.TryGetValue(name,out n) || (e.Attr & InvalidAttributes)!=0 ||
                    ((e.Attr & Dir)!=0)!=(n.Children!=null))
                    throw new IOException("unexpected entry "+name);
                if (n.Seen!=last) throw new IOException("duplicate entry");
                n.Seen = !last;
                // NTFS can refresh a stale directory index timestamp on open. Compare directories via their held handles.
                if (n.Children==null) {
                    long length=((long)e.High<<32)|e.Low;
                    if (last && (n.Created!=e.Created || n.Written!=e.Written || n.ObservedSize!=length))
                        throw new IOException("changed entry "+name);
                    if (!last) { n.Created=e.Created; n.Written=e.Written; n.ObservedSize=length; }
                    if (length!=n.Size) Interlocked.Exchange(ref mismatch,1);
                }
                count++;
            } while (FindNextFileW(find,out e));
            if (Marshal.GetLastWin32Error()!=18 || (last && count!=dir.ObservedChildren)) throw new IOException("inventory "+dir.Path);
            if (!last) dir.ObservedChildren=count;
            if (count!=dir.Children.Count) Interlocked.Exchange(ref mismatch,1);
        } finally { FindClose(find); }
    }
    // A worker owns one native SHA256 provider state and read buffer for this pass only.
    static int cursor;
    static void Worker(int worker) {
        IntPtr hash;
        if (BCryptCreateHash(algorithm,out hash,IntPtr.Zero,0,IntPtr.Zero,0,0x20)!=0) throw new IOException("hash init");
        try {
            byte[] data = new byte[262144];
            byte* digest = stackalloc byte[32];
            fixed(byte* buf=data) {
                int index;
                while ((index=Interlocked.Increment(ref cursor)-1)<files.Count) {
                    var n=files[index];
                    if (!n.Seen) continue;
                    var h=OpenLeaf(n);
                    try {
                        if (GetFileType(h)!=1) throw new IOException("non-disk");
                        Info first=Inspect(h,n);
                        long size=0;
                        for (;;) {
                            int got;
                            if (!ReadFile(h,buf,data.Length,out got,IntPtr.Zero)) throw new IOException("read");
                            if (got==0) break;
                            size+=got;
                            if (size>n.ObservedSize || BCryptHashData(hash,buf,got,0)!=0) throw new IOException("update");
                        }
                        if (size!=n.ObservedSize || BCryptFinishHash(hash,digest,32,0)!=0) throw new IOException("short read");
                        for (int i=0;i<32;i++) if (digest[i]!=n.Digest[i]) { Interlocked.Exchange(ref mismatch,1); break; }
                        Finish(h,n,first);
                    } finally { CloseHandle(h); }
                }
            }
        } finally { BCryptDestroyHash(hash); }
    }
    // Recheck directory membership after hashing, even on filesystems with coarse timestamps.
    static void Verify() {
        var all = new List<Node>();
        foreach (var parent in parents) OpenDirectory(parent,true);
        foreach (var level in levels) {
            var present=level.FindAll(n=>n.Parent==null || n.Seen);
            Parallel.ForEach(present,options,n=>{ OpenDirectory(n,false); ListDirectory(n,false); });
            all.AddRange(present);
        }
        files.Sort((a,b)=>b.Size.CompareTo(a.Size));
        if (BCryptOpenAlgorithmProvider(out algorithm,"SHA256",null,0x20)!=0) throw new IOException("SHA256");
        try { Parallel.For(0,options.MaxDegreeOfParallelism,options,Worker); }
        finally { BCryptCloseAlgorithmProvider(algorithm,0); }
        Parallel.ForEach(all,options,n=>{ ListDirectory(n,true); Finish(n.Handle,n,n.First); });
        foreach (var parent in parents) FinalPath(parent.Handle,parent.Path);
        if (mismatch==0) Console.WriteLine("OK {0} {1} {2}",files.Count,all.Count-1,total);
    }
    // A failed inspection must not look like an empty process list.
    static void Instances() {
        var output = new StringBuilder();
        var processes = Process.GetProcessesByName("trutina");
        try {
            foreach (var p in processes) {
                string path = p.MainModule.FileName;
                bool visible = p.MainWindowHandle.ToInt64()!=0;
                if (String.IsNullOrEmpty(path) || p.HasExited) throw new IOException("process changed");
                output.Append(p.Id).Append('\t').Append(visible ? '1':'0').Append('\t')
                      .Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(path))).Append('\n');
            }
            Console.Write("INSTANCES "+processes.Length+"\n"+output+"END\n");
        } finally { foreach (var p in processes) p.Dispose(); }
    }
    // One invocation per independent check. No state or file digest survives the process.
    static int Main(string[] args) {
        try {
            if (args.Length==1 && args[0]=="instances") { Instances(); return 0; }
            if (args.Length!=2) throw new IOException("arguments");
            int threads = int.Parse(args[1]);
            if (threads<1 || threads>48) throw new IOException("threads");
            options.MaxDegreeOfParallelism=threads;
            ThreadPool.SetMinThreads(threads,threads);
            Load(Root(args[0]));
            Verify();
            if (mismatch!=0) { Console.Error.WriteLine("MISMATCH"); return 2; }
            return 0;
        } catch (Exception ex) {
            Console.Error.WriteLine("REJECT "+ex.GetBaseException().Message);
            return 1;
        } finally {
            foreach (var group in levels) foreach (var n in group) if (n.Handle!=IntPtr.Zero) CloseHandle(n.Handle);
            foreach (var n in parents) if (n.Handle!=IntPtr.Zero) CloseHandle(n.Handle);
        }
    }
}
