// Immutable desktop entry. The reviewed native scanner supplies relative opens, strict names and SHA-256.
using System;
using System.IO;
using System.Text;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Windows.Forms;
using System.Collections.Generic;

internal static unsafe partial class VerifiedPackage {
    static List<Node> batch;
    internal static readonly TaskCompletionSource<bool> Shell=new TaskCompletionSource<bool>();
    /// <summary>Admit only the shell first. The two sets partition the same signed inventory.</summary>
    static void ScanInOrder() {
        string prefix=levels[0][0].Path+@"\resources\backend\";
        batch=files.FindAll(n=>!n.Path.StartsWith(prefix,StringComparison.Ordinal));
        var remaining=files.FindAll(n=>n.Path.StartsWith(prefix,StringComparison.Ordinal));
        if(batch.Count==0||remaining.Count==0||remaining.Count+batch.Count!=files.Count||mismatch!=0)
            throw new InvalidDataException("partition");
        cursor=0;
        Parallel.For(0,options.MaxDegreeOfParallelism,options,Worker);
        if(mismatch!=0)throw new InvalidDataException("shell");
        SnapshotLauncher.Mark("shell");Shell.TrySetResult(true);
        batch=remaining;cursor=0;
        Parallel.For(0,options.MaxDegreeOfParallelism,options,Worker);
    }
    /// <summary>Walk and hash exactly once. Retain exclusive-against-write handles until approval.</summary>
    internal static void Admit(string path,Stream inventory) {
        options.MaxDegreeOfParallelism=8;
        ThreadPool.SetMinThreads(8,8);
        Load(Root(path),inventory);
        SnapshotLauncher.Mark("inventory");
        Verify();
        if(mismatch!=0) throw new InvalidDataException("content");
        SnapshotLauncher.Mark("verified");
    }
    /// <summary>Check membership just before approval, without a second content pass.</summary>
    internal static void CheckNames() {
        foreach(var level in levels)foreach(var n in level)n.Seen=false;
        foreach(var n in files)n.Seen=false;
        foreach(var level in levels)Parallel.ForEach(level,options,n=>{ ListDirectory(n,false);Finish(n.Handle,n,n.First); });
        if(mismatch!=0)throw new InvalidDataException("inventory changed");
    }
    /// <summary>Close only handles allocated by this invocation.</summary>
    internal static void Release() {
        Parallel.ForEach(files,options,n=>{if(n.Handle!=IntPtr.Zero)CloseHandle(n.Handle);});
        foreach(var level in levels)foreach(var n in level)if(n.Handle!=IntPtr.Zero)CloseHandle(n.Handle);
        foreach(var n in parents)if(n.Handle!=IntPtr.Zero)CloseHandle(n.Handle);
    }
}

internal static class SnapshotLauncher {
    const string Root=@"F:\harness\trutina-launcher";
    const string Temporary=@"E:\agent\codex\tmp\trutina-desktop\temp";
    static readonly Stopwatch timer=Stopwatch.StartNew();
    static readonly List<string> events=new List<string>();
    static readonly UTF8Encoding utf8=new UTF8Encoding(false,true);
    static string build,moduleSeal;
    /// <summary>Write only fixed event names and monotonic elapsed times.</summary>
    internal static void Mark(string name){lock(events)events.Add(name+"="+timer.ElapsedMilliseconds);}
    /// <summary>Read only fixed resources from this GUI executable.</summary>
    static Stream Bytes(string name){return Assembly.GetExecutingAssembly().GetManifestResourceStream(name);}
    /// <summary>Read a bounded, build-time literal.</summary>
    static string Read(string name){using(var input=new StreamReader(Bytes(name),utf8)){return input.ReadToEnd();}}
    /// <summary>Refuse redirection even when a trusted directory is replaced after installation.</summary>
    static void Plain(string path) {
        for(string p=path;!String.IsNullOrEmpty(p);p=Path.GetDirectoryName(p))
            if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)throw new IOException("link");
    }
    /// <summary>Match the exact bytes on a single open handle with a hard size cap.</summary>
    static FileStream Match(string file,string expected,bool hash){
        Plain(file);
        var s=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read);
        try{
            if(s.Length>(hash?16777216:4096))throw new IOException("long");
            if(hash){
                using(var h=SHA256.Create())if(!String.Equals(BitConverter.ToString(h.ComputeHash(s)).Replace("-",""),expected,StringComparison.OrdinalIgnoreCase))throw new InvalidDataException("seal");
            } else {
                byte[] b=utf8.GetBytes(expected);
                if(s.Length!=b.Length)throw new InvalidDataException("size");
                foreach(var expectedByte in b)if(s.ReadByte()!=expectedByte)throw new InvalidDataException("receipt");
            }
            return s;
        } catch {s.Dispose();throw;}
    }
    /// <summary>Reject mixed builds and orphaned children before spawning or accepting a challenge.</summary>
    static bool Instances(string exe,int pid){
        var list=Process.GetProcessesByName("trutina");
        bool owner=false;
        try{
            foreach(var p in list){
                if(!String.Equals(p.MainModule.FileName,exe,StringComparison.OrdinalIgnoreCase)||p.HasExited)throw new IOException("instance");
                if(p.Id==pid&&p.MainWindowHandle!=IntPtr.Zero)owner=true;
                if(pid==0&&p.MainWindowHandle!=IntPtr.Zero)owner=true;
            }
            if(list.Length>0&&!owner&&pid==0)throw new IOException("orphan");
            return owner;
        } finally {foreach(var p in list)p.Dispose();}
    }
    /// <summary>Named artifacts use an unpredictable launch-specific challenge with create-new semantics.</summary>
    static void Once(string file,string message) {
        byte[] data=utf8.GetBytes(message);
        using(var s=new FileStream(file,FileMode.CreateNew,FileAccess.Write,FileShare.Read)){
            s.Write(data,0,data.Length);s.Flush(true);
        }
    }
    /// <summary>Disallow inherited command-line switches, credentials, DLL paths and runtime overrides.</summary>
    static ProcessStartInfo StartInfo(string exe,string nonce,string receipt){
        var info=new ProcessStartInfo(exe);
        info.UseShellExecute=false;info.CreateNoWindow=true;
        info.EnvironmentVariables.Clear();
        foreach(string row in Read("env").Split('\n')){
            int pos=row.IndexOf('=');
            info.EnvironmentVariables[row.Substring(0,pos)]=row.Substring(pos+1);
        }
        Plain(Temporary);
        string cwd=Path.Combine(Temporary,"work-"+Guid.NewGuid().ToString("N"));
        string pd=Path.Combine(Temporary,"program-data-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);Directory.CreateDirectory(pd);Plain(cwd);Plain(pd);
        info.WorkingDirectory=cwd;
        var env=info.EnvironmentVariables;
        env["ProgramData"]=env["ALLUSERSPROFILE"]=pd;
        env["TRUTINA_BUILD_ID"]=build;env["TRUTINA_BOOT_NONCE"]=nonce;env["TRUTINA_BOOT_RECEIPT"]=receipt;
        env["TRUTINA_MODULE_SEAL"]=moduleSeal;
        env["TRUTINA_RELAY_POLICY"]=Read("policy");
        if(Environment.GetEnvironmentVariable("HARNESS_TRUTINA_OFFLINE")=="1"){
            env["HARNESS_TRUTINA_OFFLINE"]="1";
            if(Environment.GetEnvironmentVariable("TRUTINA_INPUT_TIMING")=="1")env["TRUTINA_INPUT_TIMING"]="1";
        }
        if(env["TEMP"]!=Temporary||env["HARNESS_PROTECT_SYSTEM_DRIVE"]!="1")throw new IOException("environment");
        return info;
    }
    /// <summary>The shell will not open the user's store until the nonce and all three components match.</summary>
    static void Launch(string root,string expected,Task scan){
        var exe=Path.Combine(root,"trutina.exe");var nonce=Guid.NewGuid().ToString("N");
        var folder=Path.Combine(Root,"receipts");Plain(folder);
        var receipt=Path.Combine(folder,nonce+".json");
        if(File.Exists(receipt)||File.Exists(receipt+".ready")||File.Exists(receipt+".checked"))throw new IOException("stale");
        bool focus=Instances(exe,0);
        if(focus)scan.GetAwaiter().GetResult();
        var info=StartInfo(exe,nonce,receipt);
        var key=new byte[32];
        using(var rng=RandomNumberGenerator.Create())rng.GetBytes(key);
        string unlock=BitConverter.ToString(key).Replace("-","").ToLowerInvariant();
        using(var hash=SHA256.Create())info.EnvironmentVariables["TRUTINA_SCAN_SEAL"]=
            BitConverter.ToString(hash.ComputeHash(utf8.GetBytes(unlock))).Replace("-","").ToLowerInvariant();
        Mark("spawn");
        using(var app=Process.Start(info)){
            if(focus){
                if(!app.WaitForExit(15000)||app.ExitCode!=0||File.Exists(receipt)||!Instances(exe,0))throw new IOException("activation");
                Mark("activated");return;
            }
            bool ready=false;
            try{
                scan.GetAwaiter().GetResult();
                if(app.HasExited)throw new IOException("shell exit");
                Plain(folder);Once(receipt+".checked",unlock);Mark("permit");
                var wait=Stopwatch.StartNew();
                while(!File.Exists(receipt)||new FileInfo(receipt).Length==0){
                    if(app.HasExited||wait.ElapsedMilliseconds>60000)throw new IOException("deadline");
                    Thread.Sleep(10);
                }
                Mark("probe");
                using(var pin=Match(receipt,expected.Replace(new string('0',32),nonce),false)){
                    VerifiedPackage.CheckNames();
                    if(!Instances(exe,app.Id)||app.HasExited)throw new IOException("owner");
                    var identity="{\"buildId\":\""+build+"\",\"nonce\":\""+nonce+"\"}";
                    Plain(folder);
                    Once(receipt+".ready",identity);
                    ready=true;
                    Mark("ack");
                }
            }finally{if(!ready&&!app.HasExited)app.Kill();}
        }
    }
    /// <summary>Show a non-activating trusted surface while the scanner runs on a worker thread.</summary>
    static void Wait(Task scan){
        using(var win=new StartupWindow(false)){
            if(!scan.Wait(80)){
                win.Show();Application.DoEvents();Mark("feedback");
                while(!scan.Wait(20))Application.DoEvents();
            }
        }
        scan.GetAwaiter().GetResult();
    }
    /// <summary>Never select a different generation on disk failure. Verification mode is non-interactive.</summary>
    [STAThread]
    static int Main(string[] args){
        bool verify=args.Length==1&&args[0]=="--verify";
        if(!verify&&args.Length!=0)return 64;
        bool acquired;
        using(var gate=new Mutex(true,@"Local\Trutina.ImmutableLaunch",out acquired)){
            if(!acquired)return 65;
            try{
                Mark("start");
                string[] seal=Read("seal").Split('\n');build=seal[0];moduleSeal=seal[3];
                string path=Path.Combine(Root,"generations",build);
                using(var modules=Match(Path.Combine(Root,"modules",build+".deflate"),moduleSeal,true))
                using(var manifest=Match(Path.Combine(Root,"manifests",build+".json"),seal[1],true)){
                    Mark("seal");
                    if(verify)VerifiedPackage.Admit(path,Bytes("inventory"));
                    else {
                        var scan=Task.Run(()=>VerifiedPackage.Admit(path,Bytes("inventory")));
                        try {
                            Wait(seal[4]=="barrier" ? Task.WhenAny(VerifiedPackage.Shell.Task,scan) : scan);
                            if(!VerifiedPackage.Shell.Task.IsCompleted || scan.IsFaulted)scan.GetAwaiter().GetResult();
                            Launch(path,seal[2],scan);
                        } finally {scan.GetAwaiter().GetResult();}

                    }
                }
                return 0;
            }catch(Exception e){
                Mark("failed-"+e.GetBaseException().GetType().Name);
                if(!verify)MessageBox.Show("未通过完整性或启动身份检查，未授权新会话。请关闭旧版本或恢复同一构建。","Trutina",MessageBoxButtons.OK,MessageBoxIcon.Warning);
                return 66;
            }finally{
                VerifiedPackage.Release();Mark("released");
                try{Plain(Temporary);Once(Path.Combine(Temporary,"snapshot-"+Process.GetCurrentProcess().Id+"-"+Guid.NewGuid().ToString("N")+".txt"),build+"\n"+String.Join("\n",events));}catch(IOException){}
                gate.ReleaseMutex();
            }
        }
    }
}
