# Windows Job Object owns the children created by this supervisor, including App Server.
# Its non-inheritable handle stays open until this PowerShell process exits.
function Initialize-BridgeProcessNative {
    if ('BridgeProcessJob' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class BridgeProcessJob {
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public int Pid, Tid;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string executable, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
        string directory, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr source, IntPtr handle,
        IntPtr target, out IntPtr duplicate, uint access, bool inherit, uint options);
    static IntPtr ownedJob;
    public static bool Contains(int pid) {
        using (var process = Process.GetProcessById(pid)) {
            if (!IsProcessInJob(process.Handle, ownedJob, out var result)) throw new Win32Exception();
            return result;
        }
    }
    public static string CurrentJob() {
        if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out var result)) return "unknown";
        return result ? "present" : "none";
    }
    static bool TryStart(string executable, string encodedCommand, string directory, bool breakaway, out ProcessInfo info) {
        const uint CREATE_NO_WINDOW = 0x08000000, CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
        var startup = new StartupInfo { Size = Marshal.SizeOf<StartupInfo>() };
        var command = new StringBuilder("\"" + executable + "\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encodedCommand);
        // CREATE_NO_WINDOW and no inherited handles. In particular, no caller's
        // console or npm/stdout pipes are kept open by the managed process.
        uint flags = breakaway ? CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB : CREATE_NO_WINDOW;
        return CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, false, flags,
                             IntPtr.Zero, directory, ref startup, out info);
    }
    public static Process Start(string executable, string encodedCommand, string directory) {
        // Only the background worker requests breakaway. Windows decides how far
        // up a nested Job chain it may go. Never retry a successful creation.
        const int ERROR_ACCESS_DENIED = 5;
        bool breakaway = CurrentJob() == "present";
        if (!TryStart(executable, encodedCommand, directory, breakaway, out var info)) {
            int error = Marshal.GetLastWin32Error();
            if (!breakaway || error != ERROR_ACCESS_DENIED) throw new Win32Exception(error);
            if (!TryStart(executable, encodedCommand, directory, false, out info)) throw new Win32Exception();
        }
        try {
            var process = Process.GetProcessById(info.Pid);
            try { _ = process.Handle; return process; }
            catch { process.Dispose(); throw; }
        } finally {
            CloseHandle(info.Thread);
            CloseHandle(info.Process);
        }
    }
    public static void Enter() {
        var job = Create();
        if (!AssignProcessToJobObject(job, GetCurrentProcess())) {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(error);
        }
        ownedJob = job;
    }
    public static void Attach(int pid, long birth) {
        using (var parent = Process.GetProcessById(pid)) {
            var target = parent.Handle;
            if (parent.StartTime.ToUniversalTime().Ticks != birth) throw new InvalidOperationException();
            var job = Create();
            try {
                if (!DuplicateHandle(GetCurrentProcess(), job, target, out var duplicate, 0, false, 2)) throw new Win32Exception();
                if (!AssignProcessToJobObject(job, target)) {
                    int error = Marshal.GetLastWin32Error();
                    if (DuplicateHandle(target, duplicate, GetCurrentProcess(), out var copy, 0, false, 3)) CloseHandle(copy);
                    throw new Win32Exception(error);
                }
            } finally { CloseHandle(job); }
        }
    }
    static IntPtr Create() {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, zero initialized, LimitFlags at byte 16.
        int size = IntPtr.Size == 8 ? 144 : 112;
        IntPtr info = Marshal.AllocHGlobal(size);
        try {
            for (int i = 0; i < size; i++) Marshal.WriteByte(info, i, 0);
            Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, info, (uint)size)) {
                int error = Marshal.GetLastWin32Error();
                CloseHandle(job);
                throw new Win32Exception(error);
            }
            return job;
        } finally { Marshal.FreeHGlobal(info); }
    }
}
'@
}

function Enter-BridgeJob {
    Initialize-BridgeProcessNative
    [BridgeProcessJob]::Enter()
}
