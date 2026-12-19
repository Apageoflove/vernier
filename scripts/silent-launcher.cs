// Windows GUI entrypoint. Verify the original sealed recipe as data and launch the trusted Node builder directly.
using System;
using System.IO;
using System.Diagnostics;
using System.Drawing;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Security.Cryptography;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Windows.Forms;

/// <summary>Accept only increasing elapsed times from the pinned builder's private error pipe.</summary>
internal sealed class BuilderDeadline {
    long last;
    long reported=-1;
    // Only local literals may cross from the pipe to the UI. Null marks an irreversible handoff.
    static readonly Dictionary<string,string> phases=new Dictionary<string,string>(StringComparer.Ordinal) {
        {"start","正在准备启动"}, {"source","正在检查本地文件"}, {"base","正在检查运行环境"},
        {"trust","正在核对启动组件"}, {"preflight","正在检查已有文件"}, {"recovery-scan","正在检查恢复内容"},
        {"copy","正在复制文件"}, {"package","正在校验应用文件"}, {"seal","正在完成准备"},
        {"launch",null}, {"receipt",null}, {"commit",null}, {"done",null}
    };
    string status=phases["start"];
    readonly long showAfter;

    /// <summary>Count pin verification toward the first frame without shortening the child's deadlines.</summary>
    internal BuilderDeadline(long preparedMs=0) { showAfter=Math.Max(0,400-preparedMs); }

    /// <summary>Ignore diagnostics and replays. No child payload is logged or evaluated.</summary>
    internal void Observe(long now, string line) {
        if (String.IsNullOrEmpty(line) || line.Length>1024 || line[0]!='{') return;
        try {
            var item=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(line);
            object type, ms, phase, bytes;
            string label;
            if (item==null || !item.TryGetValue("type",out type) || (type as string)!="progress" ||
                !item.TryGetValue("phase",out phase) || String.IsNullOrEmpty(phase as string) ||
                !phases.TryGetValue((string)phase,out label) ||
                !item.TryGetValue("elapsedMs",out ms) || !(ms is int) || (int)ms<0) return;
            if (item.TryGetValue("bytes",out bytes)) {
                if (!(bytes is int || bytes is long)) return;
                long count=Convert.ToInt64(bytes);
                if (count<0 || count>9007199254740991L) return;
                // The CLI reports bytes per stage, never a total for the whole launch.
                if (label!=null && count>=1048576)
                    label+="  ·  "+(count/1048576).ToString(System.Globalization.CultureInfo.InvariantCulture)+" MiB";
            }
            lock(this) {
                // Math.round can put launch in the same millisecond as the last scan.
                if ((int)ms<reported || ((int)ms==reported && label!=null)) return;
                if ((int)ms>reported) { last=now; reported=(int)ms; }
                if (status!=null) status=label;
            }
        } catch (ArgumentException) {} catch (InvalidOperationException) {} catch (FormatException) {} catch (OverflowException) {}
    }

    /// <summary>Suppress quick activations and return only the sanitized status on the UI thread.</summary>
    internal string Status(long now) { lock(this) return now<showAfter ? null : status; }

    /// <summary>Allow the first durable copy to progress while bounding a stalled or runaway builder.</summary>
    internal bool Expired(long now) { lock(this) return now-last>=150000 || now>=900000; }
}

/// <summary>Drive feedback on the waiting STA only. Display failures never decide whether a build is valid.</summary>
internal static class BuilderWait {
    /// <summary>Use existence, not mutex ownership, so a second activation never queues behind another launch.</summary>
    static Mutex Reserve(string name) {
        try {
            bool first;
            var slot=new Mutex(false,name,out first);
            if (first) return slot;
            slot.Dispose();
        } catch (UnauthorizedAccessException) {} catch (WaitHandleCannotBeOpenedException) {} catch (IOException) {}
        return null;
    }

    /// <summary>Release feedback even after a partial show, preserving the original verification outcome.</summary>
    static void Dismiss(Action<string> render) {
        try { render(null); } catch (Exception) {}
    }

    /// <summary>Coalesce short phases, keep messages moving and dismiss immediately at handoff or exit.</summary>
    internal static void Run(BuilderDeadline deadline,Func<int,bool> wait,Func<long> clock,
                             string name,Action<string> render,Action pump) {
        using (var slot=Reserve(name)) {
            bool enabled=slot!=null;
            long changed=0;
            string visible=null;
            try {
                while (!wait(32)) {
                    long now=clock();
                    if (deadline.Expired(now)) throw new TimeoutException();
                    if (!enabled) continue;
                    string next=deadline.Status(now);
                    if (next==null && visible==null) continue;
                    if (next!=null) {
                        try {
                            if (visible==null || (visible!=next && now-changed>=200)) {
                                visible=next;
                                changed=now;
                                render(next);
                            }
                            pump();
                            continue;
                        } catch (Exception) { /* A failed display must not interrupt the pinned builder. */ }
                    }
                    Dismiss(render);
                    visible=null;
                    enabled=false;
                }
            } finally {
                if (visible!=null) Dismiss(render);
            }
        }
    }
}

/// <summary>Paint a small, non-interactive status card entirely with system fonts and local colors.</summary>
internal sealed class StartupWindow : Form {
    string status;
    Color accent,muted;

    /// <summary>Create no controls that can take keyboard focus or expose an extra taskbar button.</summary>
    internal StartupWindow(bool dark) {
        Text="Trutina";
        ShowInTaskbar=false;
        ShowIcon=false;
        FormBorderStyle=FormBorderStyle.None;
        StartPosition=FormStartPosition.CenterScreen;
        DoubleBuffered=true;
        ClientSize=new Size(360,136);
        Palette(dark);
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    /// <summary>Keep the window inactive even on a click and out of the Alt+Tab list.</summary>
    protected override CreateParams CreateParams {
        get {
            var cp=base.CreateParams;
            cp.ExStyle|=0x08000000|0x00000080; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
            return cp;
        }
    }

    /// <summary>Ask Windows for its app background without accessing personalization settings or the registry.</summary>
    static bool Dark() {
        try {
            // Resolve WinRT lazily so the Framework compiler needs no Windows SDK metadata references.
            var type=Type.GetType("Windows.UI.ViewManagement.UISettings, Windows.UI.ViewManagement, ContentType=WindowsRuntime");
            if (type!=null && !SystemInformation.HighContrast) {
                var method=type.GetMethod("GetColorValue");
                var background=Enum.Parse(method.GetParameters()[0].ParameterType,"Background");
                var color=method.Invoke(Activator.CreateInstance(type),new[]{background});
                return (byte)color.GetType().GetProperty("G").GetValue(color,null)<128;
            }
        } catch (Exception) { /* Older systems may not expose the WinRT color API. */ }
        return SystemColors.Window.GetBrightness()<0.5f;
    }

    /// <summary>Keep both palettes high contrast, with a quiet blue accent and neutral skeleton lines.</summary>
    void Palette(bool dark) {
        BackColor=dark ? Color.FromArgb(28,33,42) : Color.FromArgb(249,251,254);
        ForeColor=dark ? Color.FromArgb(232,238,247) : Color.FromArgb(35,48,68);
        accent=dark ? Color.FromArgb(132,179,241) : Color.FromArgb(54,105,174);
        muted=dark ? Color.FromArgb(55,65,82) : Color.FromArgb(223,231,242);
    }

    /// <summary>Refresh only for system theme and settings notifications, without a persistent event subscription.</summary>
    protected override void WndProc(ref Message m) {
        base.WndProc(ref m);
        if (m.Msg==0x031A || m.Msg==0x001A) Palette(Dark());
    }

    /// <summary>Draw a static skeleton, never a fabricated completion bar.</summary>
    protected override void OnPaint(PaintEventArgs e) {
        var g=e.Graphics;
        using (var frame=new Pen(muted))
        using (var blue=new SolidBrush(accent))
        using (var line=new SolidBrush(muted))
        using (var ink=new SolidBrush(ForeColor))
        using (var title=new Font(Font.FontFamily,22,FontStyle.Bold,GraphicsUnit.Pixel))
        using (var detail=new Font(Font.FontFamily,14,FontStyle.Regular,GraphicsUnit.Pixel)) {
            g.DrawRectangle(frame,0,0,ClientSize.Width-1,ClientSize.Height-1);
            g.FillRectangle(blue,24,26,4,21);
            g.DrawString(Text,title,ink,36,21);
            g.DrawString(status,detail,ink,22,62);
            g.FillRectangle(line,24,101,140,5);
            g.FillRectangle(line,174,101,72,5);
        }
    }

    /// <summary>Create the native window lazily and dispose it synchronously on the same STA.</summary>
    internal static void Wait(Process child,Stopwatch clock,BuilderDeadline deadline) {
        StartupWindow window=null;
        BuilderWait.Run(deadline,child.WaitForExit,()=>clock.ElapsedMilliseconds,@"Local\Trutina.LaunchFeedback",
            text=>{
                if (text==null) {
                    if (window!=null) window.Dispose();
                } else if (window==null) {
                    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException,true);
                    window=new StartupWindow(Dark());
                    // A quick activation can finish during the first load of WinForms.
                    window.status=deadline.Status(clock.ElapsedMilliseconds);
                    if (window.status!=null && !child.HasExited) window.Show();
                } else {
                    window.status=text;
                    window.Invalidate();
                }
            },Application.DoEvents);
    }
}

/// <summary>Keep every recipe handle locked through selector confirmation, without cmd or PowerShell.</summary>
internal static class SilentLauncher {
    const string Root = @"F:\harness\trutina-launcher";
    const string Trust = "501c03a255cea13e5b0cc11e1331b24084505d066136b4d80377ce0b9faf9314";
    const string Recipe = "3A2EF111B037099C0106A82053A9129E2039216CC4C52774C8A0A05737DF8F48";
    const string Node = @"E:\LLMLocal\mcp\runtime\node\node.exe";
    const string Verifier = "b9a00670a25b5340bc24342f458e7397b0d3879129d6d3e14c105dc0f98ab977";
    static readonly List<FileStream> pins = new List<FileStream>();
    const string Rejected="Verification failed. Save and close any older Trutina window before retrying.";

    /// <summary>Never forward parser diagnostics, child text or filesystem details to a dialog.</summary>
    internal static string Warning(Exception error) {
        if (error is TimeoutException) return "Timeout. Check the desktop before retrying.";
        if (error is InvalidDataException) return "Invalid desktop receipt";
        return Rejected;
    }

    /// <summary>Reject directory junctions and file redirects before opening trusted inputs.</summary>
    static void Plain(string path) {
        for (string p=path; !String.IsNullOrEmpty(p); p=Path.GetDirectoryName(p))
            if ((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0) throw new IOException("Unexpected link");
    }

    /// <summary>Hash the same bytes kept open under a no-write, no-delete share.</summary>
    static FileStream Pin(string path,string expected) {
        Plain(path);
        var stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read,131072,FileOptions.SequentialScan);
        pins.Add(stream);
        using (var sha=SHA256.Create()) {
            if (!String.Equals(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-",""),expected,StringComparison.OrdinalIgnoreCase))
                throw new IOException("Mismatch: "+Path.GetFileName(path));
        }
        stream.Position=0;
        return stream;
    }

    /// <summary>Parse only pinned literal paths and environment keys. Never evaluate command text.</summary>
    static ProcessStartInfo Prepare() {
        string builder=Path.Combine(Root,"builders",Trust);
        string verifier=Path.Combine(Root,"verifiers",Verifier);
        string scripts=@"F:\harness\continuation-worktree\scripts";
        Plain(builder); Plain(scripts); Plain(verifier);
        if (Directory.GetFileSystemEntries(builder).Length!=4 || Directory.GetFileSystemEntries(verifier).Length!=1 ||
            Directory.GetFiles(scripts,"local-build*.mjs").Length!=4) throw new IOException("Unexpected recipe contents");
        var stream=Pin(Path.Combine(Root,"launch.cmd"),Recipe);
        string source=new StreamReader(stream,Encoding.UTF8,true,4096,true).ReadToEnd();
        var checks=Regex.Matches(source,@"CheckPin '([^']+)' '([a-f0-9]{64})'");
        if (checks.Count!=13) throw new IOException("Incomplete recipe");
        foreach (Match pair in checks) Pin(pair.Groups[1].Value,pair.Groups[2].Value);
        var start=new ProcessStartInfo(Node,"--disable-warning=ExperimentalWarning local-build.mjs verified-boot "+Trust);
        start.WorkingDirectory=builder;
        start.UseShellExecute=false;
        start.CreateNoWindow=true;
        start.RedirectStandardOutput=true;
        start.RedirectStandardError=true;
        start.EnvironmentVariables.Clear();
        foreach (Match item in Regex.Matches(source,"(?m)^set \"([A-Za-z0-9_]+)=([^\"\\r\\n]+)\"\\r?$"))
            start.EnvironmentVariables[item.Groups[1].Value]=item.Groups[2].Value;
        if(start.EnvironmentVariables["HARNESS_PROTECT_SYSTEM_DRIVE"]!="1" ||
           start.EnvironmentVariables["TEMP"]!=@"E:\agent\codex\tmp\trutina-desktop\temp") throw new IOException("Scratch root mismatch");
        // Only the restrictive flag may cross the clean environment boundary.
        if (Environment.GetEnvironmentVariable("HARNESS_TRUTINA_OFFLINE")=="1")
            start.EnvironmentVariables["HARNESS_TRUTINA_OFFLINE"]="1";
        return start;
    }

    /// <summary>Require a verified boot reply. Error messages are short and contain no child payloads.</summary>
    [STAThread]
    static int Main(string[] args) {
        bool verify=args.Length==1 && args[0]=="--verify";
        if(args.Length!=0 && !verify) return 2;
        try {
            var startup=Stopwatch.StartNew();
            var start=Prepare();
            if (verify) return 0;
            using(var child=Process.Start(start)) {
                var output=child.StandardOutput.ReadToEndAsync();
                var clock=Stopwatch.StartNew();
                var deadline=new BuilderDeadline(startup.ElapsedMilliseconds);
                child.ErrorDataReceived+=(sender,item)=>deadline.Observe(clock.ElapsedMilliseconds,item.Data);
                child.BeginErrorReadLine();
                StartupWindow.Wait(child,clock,deadline);
                child.WaitForExit();
                if(child.ExitCode!=0) throw new IOException(Rejected);
                var reply=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(output.Result);
                var action=reply["action"] as string;
                if (!(reply["buildId"] is string) || !Regex.IsMatch((string)reply["buildId"],@"^[a-f0-9]{64}\z") ||
                    !(reply["pid"] is int || reply["pid"] is long) || Convert.ToInt64(reply["pid"])<=0 ||
                    !(action=="activation-requested" || (action=="ready" && (reply["trustId"] as string)==Trust)))
                    throw new InvalidDataException("Invalid desktop receipt");
            }
            return 0;
        } catch (Exception ex) {
            if(!verify) MessageBox.Show(Warning(ex),"Trutina",MessageBoxButtons.OK,MessageBoxIcon.Warning);
            return 1;
        } finally {
            foreach(var file in pins) file.Dispose();
        }
    }
}
