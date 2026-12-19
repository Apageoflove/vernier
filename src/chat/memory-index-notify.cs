// Build with Roslyn csc /deterministic+ /optimize+ /target:exe /platform:anycpu.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;

internal sealed class MemoryIndexNotify {
    private readonly string prefix;
    private readonly FileStream output;
    private readonly HashSet<string> changed = new HashSet<string>();
    private bool reset;
    private MemoryIndexNotify(string session, FileStream ack) { prefix = ".fence-" + session + "-"; output = ack; }

    private void Change(string name) {
        if (!name.ToLowerInvariant().Contains("\\topic\\")) return;
        if (changed.Count >= 1024) { reset = true; changed.Clear(); }
        if (!reset) changed.Add(name.ToLowerInvariant());
    }

    // Write to the caller's already-open fence. The final newline terminates a complete reply.
    private void Reply(string id) {
        var reply = new StringBuilder(id).Append(reset ? " reset" : " ok");
        using (var hash = SHA256.Create()) {
            foreach (string name in changed) {
                byte[] key = hash.ComputeHash(Encoding.UTF8.GetBytes(name));
                reply.Append(' ').Append(Convert.ToBase64String(key));
            }
        }
        byte[] bytes = Encoding.ASCII.GetBytes(reply.Append(' ').Append(id).Append('\n').ToString());
        output.Position = 0;
        output.Write(bytes, 0, bytes.Length);
        output.Flush();
        changed.Clear(); reset = false;
    }

    private void Event(object sender, FileSystemEventArgs e) {
        lock (changed) {
            if (e.Name.StartsWith(prefix, StringComparison.Ordinal)) {
                if (e.ChangeType == WatcherChangeTypes.Renamed) {
                    try { Reply(e.Name.Substring(prefix.Length)); } catch (IOException) { reset = true; }
                }
            } else {
                var rename = e as RenamedEventArgs;
                if (rename != null) Change(rename.OldName);
                Change(e.Name);
            }
        }
    }

    private static int Main(string[] args) {
        if (args.Length != 4) return 2;
        using (var ack = new FileStream(args[3], FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.DeleteOnClose))
        using (var parent = Process.GetProcessById(int.Parse(args[1])))
        using (var watcher = new FileSystemWatcher(args[0], "*.md")) {
            var stream = new MemoryIndexNotify(args[2], ack);
            watcher.IncludeSubdirectories = true;
            watcher.InternalBufferSize = 65536;
            watcher.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName | NotifyFilters.DirectoryName;
            watcher.Created += stream.Event; watcher.Changed += stream.Event;
            watcher.Deleted += stream.Event; watcher.Renamed += stream.Event;
            watcher.Error += (sender, error) => { lock (stream.changed) { stream.reset = true; } };
            watcher.EnableRaisingEvents = true;
            lock (stream.changed) { stream.Reply("ready"); }
            parent.WaitForExit();
        }
        return 0;
    }
}
