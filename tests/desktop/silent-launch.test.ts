/** Compile the console-free entrypoint and verify all pinned launch inputs without starting Electron. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const compiler='C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
const launcher=join(process.cwd(),'scripts','silent-launcher.cs');
const references=['/nologo','/codepage:65001','/r:System.Web.Extensions.dll','/r:System.Windows.Forms.dll','/r:System.Drawing.dll'];

/** Run the real C# logic with a synthetic entry point, never SilentLauncher.Main. */
function runProbe(name:string,source:string){
  const root=mkdtempSync(join(tmpdir(),'trutina-'+name+'-'));
  const probe=join(root,name+'.cs'), out=join(root,name+'.exe');
  writeFileSync(probe,source);
  const build=spawnSync(compiler,[...references,'/main:'+name,'/out:'+out,probe,launcher],
    {encoding:'utf8',windowsHide:true,timeout:7000});
  assert.equal(build.status,0,build.stdout+build.stderr);
  const run=spawnSync(out,[],{windowsHide:true,timeout:5000,encoding:'utf8'});
  assert.equal(run.status,0,name+' probe failed at check '+run.status+' '+run.stderr);
  assert.equal(run.stdout+run.stderr,'');
}

test('desktop entrypoint is GUI-only, refuses extra arguments and independently verifies its pins',()=>{
  const destination=join(mkdtempSync(join(tmpdir(),'trutina-gui-')),'Trutina.exe');
  const build=spawnSync(compiler,
    [...references,'/target:winexe','/out:'+destination,launcher],
    {encoding:'utf8',windowsHide:true,timeout:7000});
  assert.equal(build.status,0,build.stdout+build.stderr);
  const bytes=readFileSync(destination);
  assert.equal(bytes.readUInt16LE(bytes.readUInt32LE(60)+24+68),2);
  for(const [args,status] of [[['--verify'],0],[['--verify','--extra'],2],[['--shell'],2]] as const){
    const check=spawnSync(destination,args,{windowsHide:true,timeout:5000});
    assert.equal(check.status,status);
    assert.equal(check.stdout.length+check.stderr.length,0);
  }
});

/** Simulate a long first install and a frozen process without touching the real installation. */
test('a progressing install can exceed four minutes but stale heartbeats cannot extend a stall',()=>{
  runProbe('Deadline',`// Synthetic progress clock. No process or external connection.
internal class Deadline {
  /// <summary>Allow sustained progress but bound replay, unknown phases and total runtime.</summary>
  public static int Main() {
    var deadline=new BuilderDeadline();
    for (long ms=0;ms<=345000;ms+=5000) {
      deadline.Observe(ms,"{\\\"type\\\":\\\"progress\\\",\\\"phase\\\":\\\"copy\\\",\\\"elapsedMs\\\":"+ms+"}");
      if (deadline.Expired(ms+5000)) return 1;
    }
    deadline.Observe(480000,"{\\\"type\\\":\\\"progress\\\",\\\"phase\\\":\\\"copy\\\",\\\"elapsedMs\\\":1}");
    deadline.Observe(490000,"{}"); deadline.Observe(491000,"garbage");
    if (!deadline.Expired(500000)) return 2;
    var rejected=new BuilderDeadline();
    rejected.Observe(149999,"{\\\"type\\\":\\\"progress\\\",\\\"phase\\\":\\\"secret.log\\\",\\\"elapsedMs\\\":12}");
    if (!rejected.Expired(150000)) return 4;
    deadline.Observe(1000000,"{\\\"type\\\":\\\"progress\\\",\\\"phase\\\":\\\"copy\\\",\\\"elapsedMs\\\":1000000}");
    return deadline.Expired(1000001)?0:3;
  }
}`);
});

test('only known progress becomes local text and handoff cannot reopen feedback',()=>{
  runProbe('Progress',String.raw`// No real windows or builders. Exercise the private pipe's boundary.
using System;
internal class Progress {
  /// <summary>Produce the same JSON shape as the CLI, with an extra private field.</summary>
  static string Event(string phase,int ms,string bytes) {
    return "{\"type\":\"progress\",\"phase\":\""+phase+"\",\"elapsedMs\":"+ms+
      ",\"bytes\":"+bytes+",\"path\":\"secret.log\"}";
  }
  /// <summary>Check labels, byte validation, throttling boundaries and terminal phases.</summary>
  public static int Main() {
    var d=new BuilderDeadline();
    if(d.Status(399)!=null || String.IsNullOrEmpty(d.Status(750))) return 1;
    d.Observe(800,Event("copy",800,"4294967296"));
    var text=d.Status(800);
    if(text==null || !text.Contains("复制") || !text.Contains("4096 MiB") || text.Contains("secret") || text.Contains("%")) return 2;
    foreach(var invalid in new[]{Event("secret.log",900,"1"), Event("source",799,"1"),
        Event("copy",900,"\"secret.log\""), Event("copy",900,"-1"), Event("copy",900,"1.5"),
        Event("copy",900,"9007199254740992"),"{\"type\":\"error\",\"error\":\"secret.log\"}",
        "{bad",new string('{',1025),null}) {
      d.Observe(900,invalid);
      if(d.Status(901)!=text) return 3;
    }
    int t=1000;
    foreach(var phase in new[]{"source","base","trust","preflight","recovery-scan","package","seal"}) {
      d.Observe(t,Event(phase,t,"0"));
      var next=d.Status(t++);
      if(String.IsNullOrEmpty(next) || next==text || next.Contains("secret") || next.Contains("%")) return 4;
      text=next;
    }
    foreach(var phase in new[]{"launch","receipt","commit","done"}) {
      var end=new BuilderDeadline();
      end.Observe(700,Event("copy",700,"0"));
      end.Observe(701,Event(phase,700,"0"));
      end.Observe(710,Event("package",710,"0"));
      if(end.Status(710)!=null) return 5;
    }
    return 0;
  }
}`);
});

test('feedback waits on the caller, stays single, and closes on handoff, exit, errors and timeout',()=>{
  runProbe('Feedback',String.raw`// Advance a fake child clock and capture actual display requests without showing any UI.
using System;
using System.Collections.Generic;
using System.IO;
internal class Feedback {
  static readonly string slot=@"Local\TrutinaTest-"+Guid.NewGuid();

  /// <summary>Drive the same timed waits used by the WinExe, including a competing activation.</summary>
  public static int Main() {
    long t=0, shown=0, closed=0;
    int pumps=0, duplicates=0, thread=System.Threading.Thread.CurrentThread.ManagedThreadId;
    var events=new List<string>();
    Action<string> render=text=>{
      events.Add(text);
      if(text==null) closed=t;
      else if(shown==0) shown=t;
    };
    var d=new BuilderDeadline();
    BuilderWait.Run(d,ms=>(t+=ms)>=400,()=>t,slot,render,()=>pumps++);
    if(events.Count!=0 || pumps!=0) return 1;
    t=0;
    BuilderWait.Run(d,ms=>{
      t+=ms;
      if(t>=840 && t<920) d.Observe(t,@"{""type"":""progress"",""phase"":""copy"",""elapsedMs"":840}");
      if(t>=1200) d.Observe(t,@"{""type"":""progress"",""phase"":""launch"",""elapsedMs"":1200}");
      return t>=1600;
    },()=>t,slot,render,()=>{
      if(System.Threading.Thread.CurrentThread.ManagedThreadId!=thread) duplicates++;
      if(++pumps==1) {
        long second=0;
        BuilderWait.Run(new BuilderDeadline(),ms=>(second+=ms)>=900,()=>second,slot,s=>duplicates++,()=>duplicates++);
      }
    });
    if(duplicates!=0 || pumps<10 || shown<400 || shown>750 || closed<1200 || closed>1260) return 2;
    if(events.Count!=3 || !events[1].Contains("复制") || events[2]!=null) return 3;
    events.Clear(); t=0;
    BuilderWait.Run(new BuilderDeadline(),ms=>(t+=ms)>=1000,()=>t,slot,render,()=>{});
    if(events.Count!=2 || events[1]!=null || closed!=t) return 4;
    events.Clear(); t=0;
    try {
      BuilderWait.Run(new BuilderDeadline(),ms=>(t+=ms)>=151000,()=>t,slot,render,()=>{});
      return 5;
    } catch(TimeoutException ex) {
      if(t<150000 || t>150060 || events.Count!=2 || events[1]!=null ||
         SilentLauncher.Warning(ex)!="Timeout. Check the desktop before retrying.") return 6;
    }
    events.Clear(); t=0;
    BuilderWait.Run(new BuilderDeadline(),ms=>(t+=ms)>=1000,()=>t,slot,render,
      ()=>{throw new InvalidOperationException("secret.log");});
    if(events.Count!=2 || events[1]!=null || t<1000) return 7;
    events.Clear(); t=0;
    try {
      BuilderWait.Run(new BuilderDeadline(),ms=>{
        if((t+=ms)>750) throw new IOException("secret.log");
        return false;
      },()=>t,slot,render,()=>{});
      return 8;
    } catch(IOException ex) {
      if(events.Count!=2 || events[1]!=null || SilentLauncher.Warning(ex)!=
         "Verification failed. Save and close any older Trutina window before retrying.") return 9;
    }
    events.Clear(); t=0;
    var quick=new BuilderDeadline();
    quick.Observe(305,@"{""type"":""progress"",""phase"":""receipt"",""elapsedMs"":305}");
    BuilderWait.Run(quick,ms=>(t+=ms)>=1200,()=>t,slot,render,()=>duplicates++);
    if(events.Count!=0 || duplicates!=0) return 10;
    events.Clear(); t=0;
    var burst=new BuilderDeadline();
    BuilderWait.Run(burst,ms=>{
      t+=ms;
      burst.Observe(t,@"{""type"":""progress"",""phase"":""copy"",""bytes"":"+(t*1048576)+@",""elapsedMs"":"+t+"}");
      return t>=1000;
    },()=>t,slot,render,()=>{});
    if(events.Count<3 || events.Count>4 || events[events.Count-1]!=null) return 11;
    if(SilentLauncher.Warning(new InvalidDataException("secret.log"))!="Invalid desktop receipt") return 12;
    // Time already spent verifying pins counts towards the first frame, never towards the child's timeout.
    foreach(long verified in new long[]{245,368,530}) {
      events.Clear(); t=0; shown=0;
      var cold=new BuilderDeadline(verified);
      BuilderWait.Run(cold,ms=>(t+=ms)>=900,()=>t,slot,render,()=>{});
      if(shown==0 || shown+verified<400 || shown+verified>750 || cold.Expired(149999) || !cold.Expired(150000)) return 13;
    }
    return 0;
  }
}`);
});

test('the hidden native skeleton is non-activating, off the taskbar and readable in either theme',()=>{
  runProbe('Appearance',String.raw`// Inspect styles without Show(), a window handle, a real builder or desktop interaction.
using System;
using System.Drawing;
using System.Reflection;
using System.Windows.Forms;
internal class Appearance {
  /// <summary>Detect real text strokes in an offscreen paint, excluding the border and accent.</summary>
  static bool HasText(Bitmap frame,Color background,int x,int y) {
    for(int row=y;row<y+22;row++)
      for(int col=x;col<frame.Width-12;col++)
        if(frame.GetPixel(col,row).ToArgb()!=background.ToArgb()) return true;
    return false;
  }

  /// <summary>Check the actual Form and its Win32 flags before it can be shown.</summary>
  [STAThread]
  public static int Main() {
    foreach(bool dark in new[]{false,true}) {
      using(var view=new StartupWindow(dark)) {
        if(view.Visible || view.ShowInTaskbar || view.TopMost || view.FormBorderStyle!=FormBorderStyle.None) return 1;
        var flags=BindingFlags.Instance|BindingFlags.NonPublic;
        var type=view.GetType();
        if(!(bool)type.GetProperty("ShowWithoutActivation",flags).GetValue(view,null)) return 2;
        var cp=(CreateParams)type.GetProperty("CreateParams",flags).GetValue(view,null);
        if((cp.ExStyle&0x08000080)!=0x08000080 || (cp.ExStyle&0x00040008)!=0) return 3;
        if((view.BackColor.GetBrightness()<0.5)!=dark ||
           Math.Abs(view.ForeColor.GetBrightness()-view.BackColor.GetBrightness())<0.5) return 4;
        var progress=new BuilderDeadline();
        type.GetField("status",flags).SetValue(view,progress.Status(500));
        using(var frame=new Bitmap(view.ClientSize.Width,view.ClientSize.Height))
        using(var g=Graphics.FromImage(frame))
        using(var paint=new PaintEventArgs(g,view.ClientRectangle)) {
          g.Clear(view.BackColor);
          type.GetMethod("OnPaint",flags).Invoke(view,new object[]{paint});
          if(!HasText(frame,view.BackColor,36,23) || !HasText(frame,view.BackColor,22,62)) return 6;
        }
        if(view.IsHandleCreated || view.Text!="Trutina") return 5;
      }
    }
    return 0;
  }
}`);
});
