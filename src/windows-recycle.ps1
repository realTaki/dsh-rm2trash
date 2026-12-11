# Windows PowerShell 5.1, launched with -NoProfile -NonInteractive -STA.
# The candidate path is data only; it is never interpolated into code or commands.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    if ($PSVersionTable.PSEdition -ne 'Desktop' -or
        $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or $args.Count -ne 0) {
        throw 'Unsupported interpreter or arguments.'
    }
    $encoded = [Environment]::GetEnvironmentVariable('DSH_RM2TRASH_PATH', 'Process')
    [Environment]::SetEnvironmentVariable('DSH_RM2TRASH_PATH', $null, 'Process')
    if (-not $encoded -or $encoded.Length -gt 696) { throw 'Invalid input.' }
    $bytes = [Convert]::FromBase64String($encoded)
    if ([Convert]::ToBase64String($bytes) -cne $encoded) { throw 'Invalid input.' }
    $utf16 = [System.Text.UnicodeEncoding]::new($false, $false, $true)
    $path = $utf16.GetString($bytes)

    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
namespace DshRm2Trash {
    // Win32 COM ABI: enum/flags/HRESULT are 32 bits, BOOL is 32 bits, and
    // unused interface arguments are pointer-sized. Keep the SDK vtable order.
    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IShellItem {
        [PreserveSig] int BindToHandler(IntPtr bc, ref Guid handler, ref Guid iid, out IntPtr result);
        [PreserveSig] int GetParent(out IntPtr parent);
        [PreserveSig] int GetDisplayName(uint kind, out IntPtr name);
        [PreserveSig] int GetAttributes(uint mask, out uint attributes);
        [PreserveSig] int Compare(IShellItem other, uint hint, out int order);
    }

    [ComImport, Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IFileOperationProgressSink {
        [PreserveSig] int StartOperations();
        [PreserveSig] int FinishOperations(int hr);
        [PreserveSig] int PreRenameItem(uint f, IntPtr i, IntPtr name);
        [PreserveSig] int PostRenameItem(uint f, IntPtr i, IntPtr name, int hr, IntPtr created);
        [PreserveSig] int PreMoveItem(uint f, IntPtr i, IntPtr dest, IntPtr name);
        [PreserveSig] int PostMoveItem(uint f, IntPtr i, IntPtr dest, IntPtr name, int hr, IntPtr created);
        [PreserveSig] int PreCopyItem(uint f, IntPtr i, IntPtr dest, IntPtr name);
        [PreserveSig] int PostCopyItem(uint f, IntPtr i, IntPtr dest, IntPtr name, int hr, IntPtr created);
        [PreserveSig] int PreDeleteItem(uint f, IShellItem item);
        [PreserveSig] int PostDeleteItem(uint f, IntPtr i, int hr, IntPtr created);
        [PreserveSig] int PreNewItem(uint f, IntPtr dest, IntPtr name);
        [PreserveSig] int PostNewItem(uint f, IntPtr dest, IntPtr name, IntPtr template, uint attrs, int hr, IntPtr created);
        [PreserveSig] int UpdateProgress(uint total, uint done);
        [PreserveSig] int ResetTimer();
        [PreserveSig] int PauseTimer();
        [PreserveSig] int ResumeTimer();
    }

    [ComImport, Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IFileOperation {
        [PreserveSig] int Advise(IntPtr sink, out uint cookie);
        [PreserveSig] int Unadvise(uint cookie);
        [PreserveSig] int SetOperationFlags(uint flags);
        [PreserveSig] int SetProgressMessage(IntPtr message);
        [PreserveSig] int SetProgressDialog(IntPtr dialog);
        [PreserveSig] int SetProperties(IntPtr properties);
        [PreserveSig] int SetOwnerWindow(IntPtr window);
        [PreserveSig] int ApplyPropertiesToItem(IntPtr item);
        [PreserveSig] int ApplyPropertiesToItems(IntPtr items);
        [PreserveSig] int RenameItem(IntPtr item, IntPtr name, IntPtr sink);
        [PreserveSig] int RenameItems(IntPtr items, IntPtr name);
        [PreserveSig] int MoveItem(IntPtr item, IntPtr dest, IntPtr name, IntPtr sink);
        [PreserveSig] int MoveItems(IntPtr items, IntPtr dest);
        [PreserveSig] int CopyItem(IntPtr item, IntPtr dest, IntPtr name, IntPtr sink);
        [PreserveSig] int CopyItems(IntPtr items, IntPtr dest);
        [PreserveSig] int DeleteItem([MarshalAs(UnmanagedType.Interface)] IShellItem item,
            [MarshalAs(UnmanagedType.Interface)] IFileOperationProgressSink sink);
        [PreserveSig] int DeleteItems(IntPtr items);
        [PreserveSig] int NewItem(IntPtr dest, uint attributes, IntPtr name, IntPtr template, IntPtr sink);
        [PreserveSig] int PerformOperations();
        [PreserveSig] int GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool aborted);
    }

    public static class Recycle {
        private const int Abort = unchecked((int)0x80004004);
        private const uint Directory = 0x10, Device = 0x40, Reparse = 0x400, ReadOnly = 0x1;
        private const uint OfflineOrRecall = 0x1000 | 0x40000 | 0x400000;
        private const uint RecycleIfPossible = 0x80; // TSF_DELETE_RECYCLE_IF_POSSIBLE
        private const uint FileSystemPath = 0x80058000; // SIGDN_FILESYSPATH

        [StructLayout(LayoutKind.Sequential)]
        internal struct FileInfoNative {
            internal uint Attributes;
            internal System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            internal uint Serial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")] private static extern uint GetCurrentProcessId();
        [DllImport("kernel32.dll")] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
        [DllImport("kernel32.dll")] private static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("kernel32.dll")] private static extern SafeFileHandle OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("advapi32.dll")] private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeFileHandle token);
        [DllImport("advapi32.dll")] private static extern bool GetTokenInformation(SafeFileHandle token, int kind, out int value, int length, out int returned);
        [DllImport("user32.dll")] private static extern IntPtr GetShellWindow();
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFileAttributesW(string path);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetDriveTypeW(string root);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern bool GetVolumePathNameW(string path, StringBuilder volume, uint capacity);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern bool GetVolumeInformationW(string root, IntPtr name, uint nameCapacity, out uint serial,
            out uint maximumComponentLength, out uint flags, StringBuilder fileSystem, uint fileSystemCapacity);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
            uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll")] private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoNative info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint capacity, uint flags);
        [DllImport("ole32.dll")] private static extern int CoInitializeEx(IntPtr reserved, uint flags);
        [DllImport("ole32.dll")] private static extern void CoUninitialize();
        [DllImport("ole32.dll")] private static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint context,
            ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IFileOperation operation);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern int SHCreateItemFromParsingName(string path, IntPtr bind, ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out IShellItem item);

        private static void Require(bool value) {
            if (!value) throw new InvalidOperationException("Native recycle was refused or unconfirmed.");
        }

        private static bool SamePath(string a, string b) {
            // Refuse aliases and casing changes: NTFS directories can opt into
            // case-sensitive lookup. The drive letter is normalized in Run.
            return String.Equals(a, b, StringComparison.Ordinal);
        }

        private static void CheckDesktopAccount() {
            Require(Environment.UserInteractive && Thread.CurrentThread.GetApartmentState() == ApartmentState.STA);
            uint session, shellSession, shellPid;
            Require(ProcessIdToSessionId(GetCurrentProcessId(), out session) && session != 0 &&
                session == WTSGetActiveConsoleSessionId());
            IntPtr shell = GetShellWindow();
            Require(shell != IntPtr.Zero);
            Require(GetWindowThreadProcessId(shell, out shellPid) != 0 && shellPid != 0);
            Require(ProcessIdToSessionId(shellPid, out shellSession) && shellSession == session);
            const uint TokenQuery = 0x8, ProcessQueryLimited = 0x1000;
            const int TokenElevation = 20;
            SafeFileHandle selfToken;
            Require(OpenProcessToken(GetCurrentProcess(), TokenQuery, out selfToken));
            using (selfToken)
            using (SafeFileHandle shellProcess = OpenProcess(ProcessQueryLimited, false, shellPid)) {
                Require(!shellProcess.IsInvalid);
                SafeFileHandle shellToken;
                Require(OpenProcessToken(shellProcess.DangerousGetHandle(), TokenQuery, out shellToken));
                using (shellToken)
                using (WindowsIdentity self = new WindowsIdentity(selfToken.DangerousGetHandle()))
                using (WindowsIdentity desktop = new WindowsIdentity(shellToken.DangerousGetHandle())) {
                    int elevated, returned;
                    Require(GetTokenInformation(selfToken, TokenElevation, out elevated, sizeof(int), out returned) &&
                        returned == sizeof(int) && elevated == 0);
                    Require(self.User != null && desktop.User != null && self.User.Equals(desktop.User) &&
                        !self.IsSystem && !self.IsAnonymous);
                }
            }
            uint stillShellPid;
            Require(GetShellWindow() == shell && GetWindowThreadProcessId(shell, out stillShellPid) != 0 && stillShellPid == shellPid);
        }

        private static uint ReadAttributes(string path) {
            uint result = GetFileAttributesW(path);
            Require(result != UInt32.MaxValue && (result & (Device | Reparse | OfflineOrRecall)) == 0);
            return result;
        }

        private static void CheckPathAndVolume(string path) {
            Require(path != null && path.Length >= 4 && path.Length < 260 &&
                ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) &&
                path[1] == ':' && path[2] == '\\');
            string root = path.Substring(0, 3);
            string cursor = root;
            string[] components = path.Substring(3).Split('\\');
            for (int i = 0; i < components.Length; i++) {
                string part = components[i];
                Require(part.Length > 0 && !part.EndsWith(" ", StringComparison.Ordinal) &&
                    !part.EndsWith(".", StringComparison.Ordinal) && part.IndexOfAny(new char[] { '/', ':', '*', '?', '<', '>', '|', '"' }) < 0);
                foreach (char c in part) Require(c >= ' ');
                string baseName = part.Split('.')[0].TrimEnd(' ').ToUpperInvariant();
                Require(baseName != "CON" && baseName != "PRN" && baseName != "AUX" && baseName != "NUL" &&
                    baseName != "CONIN$" && baseName != "CONOUT$" && baseName != "$RECYCLE" &&
                    !(baseName.Length == 4 && (baseName.StartsWith("COM", StringComparison.Ordinal) ||
                    baseName.StartsWith("LPT", StringComparison.Ordinal)) && "0123456789\u00b9\u00b2\u00b3".IndexOf(baseName[3]) >= 0));
            }
            // Check the drive type before probing path components. In particular,
            // a mapped network drive is not a local path merely because it has a letter.
            Require(GetDriveTypeW(root) == 3); // DRIVE_FIXED
            for (int i = 0; i < components.Length; i++) {
                if (i != 0) cursor += "\\";
                cursor += components[i];
                uint attrs = ReadAttributes(cursor);
                Require(((attrs & Directory) != 0) == (i != components.Length - 1));
                if (i == components.Length - 1) Require((attrs & ReadOnly) == 0);
            }
            StringBuilder volume = new StringBuilder(260), fileSystem = new StringBuilder(32);
            uint serial, maximumComponentLength, flags;
            Require(GetVolumePathNameW(path, volume, (uint)volume.Capacity) && SamePath(root, volume.ToString()) &&
                GetVolumeInformationW(root, IntPtr.Zero, 0, out serial, out maximumComponentLength,
                    out flags, fileSystem, (uint)fileSystem.Capacity) &&
                (flags & 0x00080000) == 0 && SamePath(fileSystem.ToString(), "NTFS")); // FILE_READ_ONLY_VOLUME
        }

        private static SafeFileHandle OpenCandidate(string path) {
            // FILE_READ_ATTRIBUTES, share read/write/delete, OPEN_EXISTING,
            // FILE_FLAG_OPEN_REPARSE_POINT. Hold the initial handle through COM.
            return CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        }

        private static FileInfoNative Snapshot(SafeFileHandle file, string path) {
            Require(!file.IsInvalid);
            FileInfoNative info;
            Require(GetFileInformationByHandle(file, out info) && info.Links == 1 &&
                (info.Attributes & (Directory | Device | Reparse | ReadOnly | OfflineOrRecall)) == 0);
            StringBuilder finalPath = new StringBuilder(1024);
            uint length = GetFinalPathNameByHandleW(file, finalPath, (uint)finalPath.Capacity, 0);
            Require(length > 0 && length < finalPath.Capacity && SamePath(finalPath.ToString(), "\\\\?\\" + path));
            return info;
        }

        private static bool SameFile(FileInfoNative a, FileInfoNative b) {
            return a.Serial == b.Serial && a.IndexHigh == b.IndexHigh && a.IndexLow == b.IndexLow &&
                a.SizeHigh == b.SizeHigh && a.SizeLow == b.SizeLow &&
                a.Written.dwHighDateTime == b.Written.dwHighDateTime && a.Written.dwLowDateTime == b.Written.dwLowDateTime;
        }

        [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
        public sealed class Guard : IFileOperationProgressSink {
            private readonly string source;
            private readonly FileInfoNative before;
            private bool allowed, confirmed, refused;
            internal bool Confirmed { get { return confirmed && !refused; } }

            internal Guard(string sourcePath, FileInfoNative snapshot) { source = sourcePath; before = snapshot; }
            private int Refuse() { refused = true; return Abort; }
            public int StartOperations() { return 0; }
            public int FinishOperations(int hr) { return hr == 0 ? 0 : Refuse(); }
            public int PreRenameItem(uint f, IntPtr i, IntPtr n) { return Refuse(); }
            public int PostRenameItem(uint f, IntPtr i, IntPtr n, int hr, IntPtr c) { return Refuse(); }
            public int PreMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n) { return Refuse(); }
            public int PostMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n, int hr, IntPtr c) { return Refuse(); }
            public int PreCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n) { return Refuse(); }
            public int PostCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n, int hr, IntPtr c) { return Refuse(); }
            public int PreNewItem(uint f, IntPtr d, IntPtr n) { return Refuse(); }
            public int PostNewItem(uint f, IntPtr d, IntPtr n, IntPtr t, uint a, int hr, IntPtr c) { return Refuse(); }
            public int UpdateProgress(uint t, uint d) { return 0; }
            public int ResetTimer() { return 0; }
            public int PauseTimer() { return 0; }
            public int ResumeTimer() { return 0; }

            public int PreDeleteItem(uint flags, IShellItem item) {
                if (refused || allowed || (flags & RecycleIfPossible) == 0 || item == null) return Refuse();
                IntPtr name = IntPtr.Zero;
                try {
                    if (item.GetDisplayName(FileSystemPath, out name) != 0 || name == IntPtr.Zero ||
                        !SamePath(source, Marshal.PtrToStringUni(name))) return Refuse();
                    CheckDesktopAccount();
                    CheckPathAndVolume(source);
                    using (SafeFileHandle file = OpenCandidate(source)) {
                        if (!SameFile(before, Snapshot(file, source))) return Refuse();
                    }
                    allowed = true;
                    return 0;
                } catch { return Refuse(); }
                finally { if (name != IntPtr.Zero) Marshal.FreeCoTaskMem(name); }
            }

            public int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr created) {
                // The SDK documents created == NULL when fully deleted. This is
                // confirmation only; prevention is the PreDeleteItem gate above.
                if (refused || !allowed || confirmed || hr != 0 || created == IntPtr.Zero) return Refuse();
                confirmed = true;
                return 0;
            }
        }

        public static void Run(string path) {
            CheckDesktopAccount();
            Require(!String.IsNullOrEmpty(path));
            if (path[0] >= 'a' && path[0] <= 'z') path = Char.ToUpperInvariant(path[0]) + path.Substring(1);
            CheckPathAndVolume(path);
            int initialized = CoInitializeEx(IntPtr.Zero, 2 | 4); // APARTMENTTHREADED | DISABLE_OLE1DDE
            Require(initialized == 0 || initialized == 1); // S_OK / S_FALSE both need balancing
            try { RecycleCandidate(path); }
            finally { CoUninitialize(); }
        }

        private static void RecycleCandidate(string path) {
            using (SafeFileHandle source = OpenCandidate(path)) {
                Guard sink = new Guard(path, Snapshot(source, path));
                Guid clsid = new Guid("3ad05575-8857-4850-9277-11b85bdb8e09"), iid = typeof(IFileOperation).GUID;
                IFileOperation operation = null;
                IShellItem item = null;
                try {
                    Require(CoCreateInstance(ref clsid, IntPtr.Zero, 1, ref iid, out operation) == 0 && operation != null);
                    // FOF_SILENT | FOF_NOERRORUI | FOF_NORECURSION | FOF_NO_CONNECTED_ELEMENTS |
                    // FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE. No auto-yes or elevation flags.
                    Require(operation.SetOperationFlags(0x0004 | 0x0400 | 0x1000 | 0x2000 | 0x00080000 | 0x00100000) == 0);
                    iid = typeof(IShellItem).GUID;
                    Require(SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item) == 0 && item != null);
                    Require(operation.DeleteItem(item, sink) == 0);
                    Require(operation.PerformOperations() == 0);
                    bool aborted;
                    Require(operation.GetAnyOperationsAborted(out aborted) == 0 && !aborted && sink.Confirmed);
                } finally {
                    GC.KeepAlive(sink);
                    if (operation != null) Marshal.ReleaseComObject(operation);
                    if (item != null) Marshal.ReleaseComObject(item);
                }
            }
        }
    }
}
'@
    [DshRm2Trash.Recycle]::Run($path)
    $stdout = [Console]::OpenStandardOutput()
    $status = [Text.Encoding]::ASCII.GetBytes("RECYCLED`n")
    $stdout.Write($status, 0, $status.Length)
    $stdout.Flush()
    exit 0
} catch {
    [Console]::Error.WriteLine('Native Windows recycling was refused or could not be confirmed.')
    exit 1
}
