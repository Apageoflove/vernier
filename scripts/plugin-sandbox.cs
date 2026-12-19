// Windows-only stdio bridge. The restricted process never runs outside the job, even during cancellation.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

/// <summary>One trusted launcher instance owns one private, time-bounded restricted-token job.</summary>
internal static unsafe class PluginSandbox {
    const string Root = @"E:\agent\codex\tmp\trutina-plugins\";
    const string Program = Root + @"program\";
    const string Work = Root + @"work\";
    const uint ExtendedStartup = 0x80000, Suspended = 4, NoWindow = 0x08000000;
    const uint KillOnClose = 0x2000, ActiveLimit = 8, MemoryLimit = 0x200;
    const int HandleList = 0x20002, JobList = 0x2000d, SecurityCapabilities = 0x20009;
    const string ProfileName = "Trutina.Plugins.Local.v1";
    const int Failure = 125;

    // These layouts target the 64-bit Windows ABI exclusively.
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, width, height, columns, rows, fill, flags;
        public ushort show, reservedSize;
        public IntPtr reservedBytes, input, output, error, attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }
    [StructLayout(LayoutKind.Sequential)] struct SidEntry {
        public IntPtr sid;
        public uint attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes {
        public int length;
        public IntPtr descriptor;
        public int inherit;
    }
    [StructLayout(LayoutKind.Sequential)] struct Capabilities {
        public IntPtr package;
        public SidEntry* entries;
        public uint count, reserved;
    }
    [StructLayout(LayoutKind.Sequential)] struct JobLimits {
        public long processTime, jobTime;
        public uint flags;
        public ulong minWorking, maxWorking;
        public uint maxActive;
        public ulong affinity;
        public uint priority, scheduling;
        public fixed ulong io[6];
        public ulong processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, void* buf, int size, out int used);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("userenv.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernelbase.dll", SetLastError=true, ExactSpelling=true, CharSet=CharSet.Unicode)]
    static extern bool DeriveCapabilitySidsFromName(string name, out IntPtr groups, out int groupCount, out IntPtr caps, out int capCount);
    [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, int version, out IntPtr descriptor, IntPtr length);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr acl, out bool defaulted);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern uint SetNamedSecurityInfoW(string path, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, ref SecurityAttributes security);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int index);
    [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, void* data, int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, void* value, IntPtr size, IntPtr old, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
    static extern bool CreateProcessW(string image, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file, uint* info);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, int size, uint flags);

    /// <summary>Stop on the first missing Windows guarantee and retain its diagnostic code.</summary>
    static void Require(bool ok, string stage) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), stage);
    }

    /// <summary>Open the object itself, not a link target, and pin its name against replacement.</summary>
    static SafeFileHandle Pin(string path, bool directory) {
        var file = CreateFileW(path, directory ? 0x80u : 0x80000000u, directory ? 3u : 1u,
            IntPtr.Zero, 3, 0x02200000, IntPtr.Zero); // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
        Require(!file.IsInvalid, "open");
        uint* info = stackalloc uint[13]; // BY_HANDLE_FILE_INFORMATION
        Require(GetFileInformationByHandle(file, info), "stat");
        var name = new StringBuilder(1024);
        uint length = GetFinalPathNameByHandleW(file, name, name.Capacity, 0);
        if (length == 0 || length >= name.Capacity || (info[0] & 0x400) != 0 ||
            ((info[0] & 16) != 0) != directory || (!directory && info[10] != 1) ||
            !String.Equals(name.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
        return file;
    }

    /// <summary>Hold every directory open until the job ends, rejecting nested task ownership.</summary>
    static void PinTree(string path, string prefix, System.Collections.Generic.List<SafeFileHandle> held) {
        if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || path.Length <= prefix.Length ||
            path != Path.GetFullPath(path) || path.IndexOf(':', 2) != -1) throw new InvalidDataException();
        string parent = prefix == Work ? path : Path.GetDirectoryName(path);
        string current = @"E:\";
        foreach (string segment in parent.Substring(3).Split('\\')) {
            current = Path.Combine(current, segment);
            held.Add(Pin(current, true));
            if (prefix == Work && current.Length >= Work.Length && current.Length < path.Length) {
                var acl = Directory.GetAccessControl(current);
                foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                    if (!rule.IdentityReference.Equals(WindowsIdentity.GetCurrent().User) &&
                        !rule.IdentityReference.Equals(new SecurityIdentifier("S-1-5-18"))) throw new InvalidDataException();
            }
        }
    }

    /// <summary>Release every SID allocated by DeriveCapabilitySidsFromName, then the array itself.</summary>
    static void ReleaseSids(IntPtr array, int count) {
        if (array == IntPtr.Zero) return;
        for (int i = 0; i < count; ++i) LocalFree(Marshal.ReadIntPtr(array, i * IntPtr.Size));
        LocalFree(array);
    }

    /// <summary>Hash canonical paths so a task lease never exposes a directory name.</summary>
    static string TaskKey(string cwd) {
        using (var hash = SHA256.Create()) {
            byte[] bytes = hash.ComputeHash(Encoding.UTF8.GetBytes(cwd.ToUpperInvariant()));
            return BitConverter.ToString(bytes).Replace("-", "");
        }
    }

    /// <summary>Give each invocation a fresh private capability, even when a media task reuses its cwd.</summary>
    static SecurityIdentifier Identity(string cwd) {
        string name = "TrutinaLocalTask" + TaskKey(cwd + "|" + Guid.NewGuid().ToString("N"));
        IntPtr groups, caps;
        int groupCount, capCount;
        Require(DeriveCapabilitySidsFromName(name, out groups, out groupCount, out caps, out capCount), "derive-capability");
        try {
            if (capCount != 1) throw new InvalidDataException();
            var sid = new SecurityIdentifier(Marshal.ReadIntPtr(caps));
            if (!sid.Value.StartsWith("S-1-15-3-1024-", StringComparison.Ordinal)) throw new InvalidDataException();
            return sid;
        } finally {
            ReleaseSids(groups, groupCount);
            ReleaseSids(caps, capCount);
        }
    }

    /// <summary>Only the current host, SYSTEM and this one task may access its private directory.</summary>
    static void GrantTask(string cwd, SecurityIdentifier sid) {
        var user = WindowsIdentity.GetCurrent().User;
        var acl = Directory.GetAccessControl(cwd);
        if (!acl.GetOwner(typeof(SecurityIdentifier)).Equals(user)) throw new InvalidDataException();
        acl.SetAccessRuleProtection(true, false);
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
            acl.RemoveAccessRuleSpecific(rule);
        foreach (var id in new [] { user, new SecurityIdentifier("S-1-5-18"), sid }) {
            acl.AddAccessRule(new FileSystemAccessRule(id, id == sid ? FileSystemRights.Modify : FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        }
        Directory.SetAccessControl(cwd, acl);
        // Lower only this task's mandatory label. All other objects retain their original integrity.
        IntPtr sd, label;
        bool present, defaulted;
        Require(ConvertStringSecurityDescriptorToSecurityDescriptorW("S:(ML;OICI;NW;;;LW)", 1, out sd, IntPtr.Zero), "label-sddl");
        try {
            Require(GetSecurityDescriptorSacl(sd, out present, out label, out defaulted) && present, "label-acl");
            uint status = SetNamedSecurityInfoW(cwd, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, label);
            if (status != 0) throw new Win32Exception((int)status, "task-label");
        } finally { LocalFree(sd); }
    }

    /// <summary>Windows appends its package temp path to LOCALAPPDATA. Pin each level before using the next.</summary>
    static void PrepareTemp(string cwd, System.Collections.Generic.List<SafeFileHandle> held) {
        foreach (var part in new [] { "Packages", ProfileName.ToLowerInvariant(), "AC", "Temp" }) {
            cwd = Path.Combine(cwd, part);
            Directory.CreateDirectory(cwd);
            held.Add(Pin(cwd, true));
        }
    }

    /// <summary>Apply the Windows CRT quoting algorithm, preserving empty arguments and trailing slashes.</summary>
    static void AppendArg(StringBuilder cmd, string arg) {
        if (cmd.Length != 0) cmd.Append(' ');
        cmd.Append('"');
        int slashes = 0;
        foreach (char c in arg) {
            if (c == '\\') { slashes++; continue; }
            cmd.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
            slashes = 0;
        }
        cmd.Append('\\', 2 * slashes).Append('"');
    }

    /// <summary>Allow only inherited pipe endpoints, never consoles, files or ambient handles.</summary>
    static IntPtr Pipe(int index) {
        IntPtr handle = GetStdHandle(index);
        Require(GetFileType(handle) == 3 && SetHandleInformation(handle, 1, 1), "stdio");
        return handle;
    }

    /// <summary>Reject an unexpected package, missing task grant, extra capability or non-low integrity before execution.</summary>
    static void VerifyToken(IntPtr process, IntPtr package, IntPtr task, string name, string cwd) {
        IntPtr token;
        Require(OpenProcessToken(process, 10, out token), "token");
        try {
            int bytes, isContainer;
            byte* buffer = stackalloc byte[2048];
            Require(GetTokenInformation(token, 29, &isContainer, sizeof(int), out bytes) && isContainer == 1, "appcontainer");
            Require(GetTokenInformation(token, 31, buffer, 2048, out bytes)
                && new SecurityIdentifier(*(IntPtr*)buffer).Equals(new SecurityIdentifier(package)), "package-sid");
            Require(GetTokenInformation(token, 30, buffer, 2048, out bytes) && *(uint*)buffer == 1, "capability-count");
            var entry = (SidEntry*)(buffer + IntPtr.Size);
            Require((entry->attributes & 4) != 0 && new SecurityIdentifier(entry->sid).Equals(new SecurityIdentifier(task)), "task-sid");
            Require(GetTokenInformation(token, 25, buffer, 2048, out bytes) &&
                new SecurityIdentifier(*(IntPtr*)buffer).Value == "S-1-16-4096", "child-integrity");
            CheckAccess(token, name, cwd);
        } finally { CloseHandle(token); }
    }

    /// <summary>Construct the child's entire environment without inheriting host secrets or loader switches.</summary>
    static string EnvironmentBlock(string cwd) {
        var block = new StringBuilder();
        foreach (string key in new [] { "APPDATA", "HARNESS_PROTECT_SYSTEM_DRIVE", "HOME", "LOCALAPPDATA",
            "NODE_DISABLE_COMPILE_CACHE", "npm_config_cache", "SystemRoot", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "XDG_CACHE_HOME" }) {
            string value = key == "SystemRoot" ? Path.GetDirectoryName(Environment.SystemDirectory) :
                key == "HARNESS_PROTECT_SYSTEM_DRIVE" || key == "NODE_DISABLE_COMPILE_CACHE" ? "1" : cwd;
            block.Append(key).Append('=').Append(value).Append('\0');
        }
        return block.Append('\0').ToString();
    }

    /// <summary>Create a low-integrity hidden desktop with no switch right and no change to any existing object.</summary>
    static int Run(string[] args, IntPtr sid, IntPtr job, IntPtr package) {
        string name = "Trutina" + Guid.NewGuid().ToString("N");
        var acl = "D:P(A;;0x00020083;;;" + WindowsIdentity.GetCurrent().User.Value +
            ")(A;;0x00020083;;;" + new SecurityIdentifier(sid).Value + ")S:(ML;;NW;;;LW)";
        IntPtr descriptor;
        Require(ConvertStringSecurityDescriptorToSecurityDescriptorW(acl, 1, out descriptor, IntPtr.Zero), "desktop-sddl");
        IntPtr desktop = IntPtr.Zero;
        try {
            var security = new SecurityAttributes { length = sizeof(SecurityAttributes), descriptor = descriptor };
            desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x0002, ref security);
            Require(desktop != IntPtr.Zero, "desktop");
            fixed (char* target = name) return Start(args, sid, job, package, (IntPtr)target);
        } finally {
            if (desktop != IntPtr.Zero) CloseDesktop(desktop);
            LocalFree(descriptor);
        }
    }

    /// <summary>Probe desktop and directory access using the actual task token, without executing plugin code.</summary>
    static void CheckAccess(IntPtr token, string name, string cwd) {
        using (WindowsIdentity.Impersonate(token)) {
            IntPtr test = OpenDesktopW(name, 0, false, 0x83);
            Require(test != IntPtr.Zero, "desktop-access");
            CloseDesktop(test);
            using (var directory = CreateFileW(cwd, 3, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
                Require(!directory.IsInvalid, "task-access");
            using (var library = CreateFileW(Path.Combine(Environment.SystemDirectory, "user32.dll"), 0x80000000,
                7, IntPtr.Zero, 3, 0, IntPtr.Zero)) Require(!library.IsInvalid, "system-library");
            using (var host = CreateFileW(Program + @".host\pins.json", 0x80000000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero))
                Require(host.IsInvalid && Marshal.GetLastWin32Error() == 5, "private-host");
        }
    }

    /// <summary>Assign the suspended process to its job and verify confinement before allowing execution.</summary>
    static int Start(string[] args, IntPtr sid, IntPtr job, IntPtr package, IntPtr desktop) {
        var limits = new JobLimits { flags = KillOnClose | ActiveLimit | MemoryLimit,
            maxActive = 1, jobMemory = 1024UL * 1024 * 1024 };
        Require(SetInformationJobObject(job, 9, &limits, sizeof(JobLimits)), "job");
        uint ui = 0xff; // No desktop changes, clipboard, global atoms, display, external USER handles or shutdown.
        Require(SetInformationJobObject(job, 4, &ui, sizeof(uint)), "ui");
        var startup = new Startup { cb = sizeof(Startup), flags = 0x101, show = 0, desktop = desktop,
            input = Pipe(-10), output = Pipe(-11), error = Pipe(-12) };
        IntPtr* handles = stackalloc IntPtr[3];
        handles[0] = startup.input; handles[1] = startup.output; handles[2] = startup.error;
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
        Require(size.ToInt64() > 0, "size");
        startup.attributes = Marshal.AllocHGlobal(size);
        Require(InitializeProcThreadAttributeList(startup.attributes, 3, 0, ref size), "attributes");
        var grant = new SidEntry { sid = sid, attributes = 4 };
        var capabilities = new Capabilities { package = package, entries = &grant, count = 1 };
        try {
            Require(UpdateProcThreadAttribute(startup.attributes, 0, (IntPtr)SecurityCapabilities, &capabilities,
                (IntPtr)sizeof(Capabilities), IntPtr.Zero, IntPtr.Zero), "security-capabilities");
            Require(UpdateProcThreadAttribute(startup.attributes, (uint)0, (IntPtr)HandleList, handles,
                (IntPtr)(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "handles");
            // Atomic assignment closes the cancellation gap before a manual AssignProcessToJobObject call.
            Require(UpdateProcThreadAttribute(startup.attributes, 0, (IntPtr)JobList, &job,
                (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "job-list");
            var cmd = new StringBuilder();
            AppendArg(cmd, args[0]);
            if (args[0].Equals(Program + "node.exe", StringComparison.OrdinalIgnoreCase)) {
                AppendArg(cmd, "--permission");
                AppendArg(cmd, "--allow-fs-read=" + Program.TrimEnd('\\'));
                AppendArg(cmd, "--allow-fs-read=" + args[1]);
                AppendArg(cmd, "--allow-fs-write=" + args[1]);
            }
            for (int i = 3; i < args.Length; ++i) AppendArg(cmd, args[i]);
            ProcessInfo child;
            fixed (char* env = EnvironmentBlock(args[1])) {
                Require(CreateProcessW(args[0], cmd, IntPtr.Zero, IntPtr.Zero, true, ExtendedStartup | Suspended | NoWindow | 0x400,
                    (IntPtr)env, args[1], ref startup, out child), "create-appcontainer");
            }
            try {
                bool member;
                Require(IsProcessInJob(child.process, job, out member) && member, "membership");
                VerifyToken(child.process, package, sid, Marshal.PtrToStringUni(desktop), args[1]);
                Require(ResumeThread(child.thread) == 1, "resume");
                uint result = WaitForSingleObject(child.process, 120000);
                if (result == 258) return 124;
                Require(result == 0, "wait");
                int code;
                Require(GetExitCodeProcess(child.process, out code), "exit");
                return code;
            } finally {
                CloseHandle(child.thread);
                CloseHandle(child.process);
            }
        } finally {
            DeleteProcThreadAttributeList(startup.attributes);
            Marshal.FreeHGlobal(startup.attributes);
        }
    }

    /// <summary>Validate pinned inputs and always close the sole job handle on native failure or timeout.</summary>
    static int Main(string[] args) {
        var held = new System.Collections.Generic.List<SafeFileHandle>();
        System.Threading.Mutex lease = null;
        IntPtr job = IntPtr.Zero, package = IntPtr.Zero;
        try {
            if (args.Length < 3 || new DriveInfo("E").DriveFormat != "NTFS" ||
                args[0].StartsWith(Program + @".host\", StringComparison.OrdinalIgnoreCase) ||
                !args[0].EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            PinTree(args[0], Program, held);
            PinTree(args[1], Work, held);
            using (var stream = new FileStream(Pin(args[0], false), FileAccess.Read))
            using (var hash = new SHA256Cng()) {
                string actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
                string key = args[0].Substring(Program.Length).ToLowerInvariant();
                string pinned = key == "node.exe" ? "b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3" :
                    key == "ffmpeg.exe" ? "3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec" :
                    key == "ffprobe.exe" ? "f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52" : "";
                if (args[2] != pinned || !String.Equals(actual, pinned, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException();
                // Never rotate another live process's task grant. A hard abort releases the kernel handle too.
                bool fresh;
                lease = new System.Threading.Mutex(false, @"Local\Trutina.Plugins.Local.v1." + TaskKey(args[1]), out fresh);
                if (!fresh) throw new InvalidOperationException();
                Marshal.ThrowExceptionForHR(DeriveAppContainerSidFromAppContainerName(ProfileName, out package));
                var sid = Identity(args[1]);
                var bytes = new byte[sid.BinaryLength];
                sid.GetBinaryForm(bytes, 0);
                GrantTask(args[1], sid);
                PrepareTemp(args[1], held);
                job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
                Require(job != IntPtr.Zero, "newjob");
                fixed (byte* data = bytes) return Run(args, (IntPtr)data, job, package);
            }
        } catch (Win32Exception e) {
            Console.Error.WriteLine("sandbox:{0}:{1}", e.Message, e.NativeErrorCode);
            return Failure;
        } catch (Exception e) {
            Console.Error.WriteLine("sandbox:{0}:{1}", e.GetType().Name, e.HResult);
            return Failure;
        } finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (lease != null) lease.Dispose();
            if (package != IntPtr.Zero) FreeSid(package);
            foreach (var handle in held) handle.Dispose();
        }
    }
}
