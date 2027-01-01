using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Zhimo.Launcher
{
    internal static class Windows
    {
        private const uint GenericRead = 0x80000000, GenericWrite = 0x40000000;
        private const uint OpenExisting = 3, BackupSemantics = 0x02000000;
        private const uint NoConsole = 0x08000000, UnicodeEnvironment = 0x400, ExtendedStartup = 0x80000;
        private const uint UseStdHandles = 0x100, KillOnJobClose = 0x2000, QueryLimitedInformation = 0x1000;
        private const int JobAccountingInfo = 1, JobExtendedLimitInfo = 9;

        internal static SafeFileHandle PinDirectory(string path, out string canonical)
        {
            var handle = CreateFile(path, 0, 3, IntPtr.Zero, OpenExisting, BackupSemantics, IntPtr.Zero);
            try
            {
                Check(!handle.IsInvalid);
                var buffer = new StringBuilder(32768);
                var length = GetFinalPathNameByHandle(handle, buffer, buffer.Capacity, 0);
                Check(length > 0 && length < buffer.Capacity);
                canonical = buffer.ToString();
                if (canonical.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
                    canonical = @"\\" + canonical.Substring(8);
                else if (canonical.StartsWith(@"\\?\", StringComparison.Ordinal))
                    canonical = canonical.Substring(4);
                return handle;
            }
            catch
            {
                handle.Dispose();
                throw;
            }
        }

        internal static void ReplaceFile(string temporary, string destination)
        {
            Check(MoveFileEx(temporary, destination, 0x1));
        }

        internal sealed class Job : IDisposable
        {
            private readonly SafeFileHandle handle;

            internal Job()
            {
                handle = CreateJobObject(IntPtr.Zero, null);
                try
                {
                    Check(!handle.IsInvalid);
                    var limits = new ExtendedLimits();
                    limits.Basic.LimitFlags = KillOnJobClose;
                    Check(SetInformationJobObject(handle, JobExtendedLimitInfo, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
                }
                catch
                {
                    handle.Dispose();
                    throw;
                }
            }

            internal bool HasProcesses
            {
                get
                {
                    Accounting info;
                    Check(QueryInformationJobObject(handle, JobAccountingInfo, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
                    return info.ActiveProcesses != 0;
                }
            }

            internal bool OwnsLoopbackListener(int port)
            {
                var size = 0;
                // TCP_TABLE_OWNER_PID_LISTENER, AF_INET. The table can grow between these calls.
                if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0) != 122) return false;
                for (var attempt = 0; attempt < 3; attempt++)
                {
                    var table = Marshal.AllocHGlobal(size);
                    try
                    {
                        var status = GetExtendedTcpTable(table, ref size, false, 2, 3, 0);
                        if (status == 122) continue;
                        if (status != 0) return false;

                        var count = Marshal.ReadInt32(table);
                        var rowSize = Marshal.SizeOf(typeof(TcpRow));
                        for (var index = 0; index < count; index++)
                        {
                            var row = (TcpRow)Marshal.PtrToStructure(IntPtr.Add(table, 4 + index * rowSize), typeof(TcpRow));
                            // Addresses and ports in MIB_TCPROW_OWNER_PID use network byte order.
                            if (row.LocalAddress != 0x0100007f || ((row.LocalPort & 255) * 256 + ((row.LocalPort >> 8) & 255)) != port)
                                continue;
                            using (var process = OpenProcess(QueryLimitedInformation, false, row.ProcessId))
                            {
                                bool belongs;
                                if (!process.IsInvalid && IsProcessInJob(process, handle, out belongs) && belongs) return true;
                            }
                        }
                        return false;
                    }
                    finally { Marshal.FreeHGlobal(table); }
                }
                return false;
            }

            internal SafeFileHandle Start(string executable, string arguments, string workingDirectory, IDictionary<string, string> overrides)
            {
                var environment = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
                    environment[(string)entry.Key] = (string)entry.Value;
                foreach (var entry in overrides)
                {
                    if (entry.Value == null) environment.Remove(entry.Key);
                    else environment[entry.Key] = entry.Value;
                }
                var block = new StringBuilder();
                foreach (var entry in environment) block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
                block.Append('\0');

                var security = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), InheritHandle = true };
                using (var discard = CreateInheritableFile("NUL", GenericRead | GenericWrite, 3, ref security, OpenExisting, 0, IntPtr.Zero))
                {
                    Check(!discard.IsInvalid);
                    var size = IntPtr.Zero;
                    InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
                    Check(size != IntPtr.Zero);
                    var environmentPtr = Marshal.StringToHGlobalUni(block.ToString());
                    var attributes = Marshal.AllocHGlobal(size);
                    var values = Marshal.AllocHGlobal(IntPtr.Size * 2);
                    var initialized = false;
                    try
                    {
                        initialized = InitializeProcThreadAttributeList(attributes, 2, 0, ref size);
                        Check(initialized);
                        Marshal.WriteIntPtr(values, discard.DangerousGetHandle());
                        Marshal.WriteIntPtr(values, IntPtr.Size, handle.DangerousGetHandle());
                        UpdateAttribute(attributes, 0x20002, values); // PROC_THREAD_ATTRIBUTE_HANDLE_LIST
                        UpdateAttribute(attributes, 0x2000d, IntPtr.Add(values, IntPtr.Size)); // PROC_THREAD_ATTRIBUTE_JOB_LIST

                        var startup = new StartupInfoEx();
                        startup.Info.Size = Marshal.SizeOf(typeof(StartupInfoEx));
                        startup.Info.Flags = UseStdHandles;
                        startup.Info.Input = startup.Info.Output = startup.Info.Error = discard.DangerousGetHandle();
                        startup.Attributes = attributes;
                        ProcessInfo process;
                        var command = new StringBuilder(QuoteArgument(executable) + " " + arguments);
                        Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true,
                            NoConsole | UnicodeEnvironment | ExtendedStartup, environmentPtr, workingDirectory, ref startup, out process));
                        CloseHandle(process.Thread);
                        return new SafeFileHandle(process.Process, true);
                    }
                    finally
                    {
                        if (initialized) DeleteProcThreadAttributeList(attributes);
                        Marshal.FreeHGlobal(attributes);
                        Marshal.FreeHGlobal(values);
                        Marshal.FreeHGlobal(environmentPtr);
                    }
                }
            }

            internal void Terminate()
            {
                if (HasProcesses) Check(TerminateJobObject(handle, 1));
            }

            public void Dispose() { handle.Dispose(); }
        }

        internal static SafeFileHandle StartWithoutConsole(string executable, string arguments, string workingDirectory)
        {
            var startup = new StartupInfoEx();
            startup.Info.Size = Marshal.SizeOf(typeof(StartupInfo));
            var command = new StringBuilder(QuoteArgument(executable) + " " + arguments);
            ProcessInfo process;
            Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, false,
                NoConsole, IntPtr.Zero, workingDirectory, ref startup, out process));
            CloseHandle(process.Thread);
            return new SafeFileHandle(process.Process, true);
        }

        internal static int WaitForExit(SafeFileHandle process, uint milliseconds)
        {
            var result = WaitForSingleObject(process, milliseconds);
            if (result == 258) return -1;
            Check(result == 0);
            int code;
            Check(GetExitCodeProcess(process, out code));
            return code;
        }

        internal static bool IsPipeClient(SafePipeHandle pipe, SafeFileHandle process)
        {
            uint client;
            return GetNamedPipeClientProcessId(pipe, out client) && client != 0 && client == GetProcessId(process);
        }

        // CommandLineToArgvW rules for an argument that is always enclosed in quotes.
        internal static string QuoteArgument(string value)
        {
            var quoted = new StringBuilder().Append('"');
            var slashes = 0;
            foreach (var letter in value)
            {
                if (letter == '\\') { slashes++; continue; }
                quoted.Append('\\', letter == '"' ? slashes * 2 + 1 : slashes).Append(letter);
                slashes = 0;
            }
            return quoted.Append('\\', slashes * 2).Append('"').ToString();
        }

        private static void UpdateAttribute(IntPtr list, int attribute, IntPtr value)
        {
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(attribute), value, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
        }

        private static void Check(bool success)
        {
            if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits
        {
            internal long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            internal uint LimitFlags;
            internal UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            internal uint ActiveProcessLimit;
            internal UIntPtr Affinity;
            internal uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimits
        {
            internal BasicLimits Basic;
            internal ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            internal ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
            internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Accounting
        {
            internal long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
            internal uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TcpRow
        {
            internal uint State, LocalAddress, LocalPort, RemoteAddress, RemotePort, ProcessId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes
        {
            internal int Length;
            internal IntPtr SecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)] internal bool InheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StartupInfo
        {
            internal int Size;
            internal IntPtr Reserved, Desktop, Title;
            internal int X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute;
            internal uint Flags;
            internal short ShowWindow, Reserved2Count;
            internal IntPtr Reserved2, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StartupInfoEx
        {
            internal StartupInfo Info;
            internal IntPtr Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo
        {
            internal IntPtr Process, Thread;
            internal int ProcessId, ThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateInheritableFile(string name, uint access, uint share, ref SecurityAttributes security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, int capacity, uint flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool MoveFileEx(string source, string destination, uint flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr security, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int informationClass, ref ExtendedLimits limits, int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(SafeFileHandle job, int informationClass, out Accounting info, int length, IntPtr actualLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(SafeFileHandle job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool result);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeFileHandle OpenProcess(uint access, bool inherit, uint processId);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit,
            uint flags, IntPtr environment, string workingDirectory, ref StartupInfoEx startup, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(SafeFileHandle process, out int code);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);
        [DllImport("kernel32.dll")]
        private static extern uint GetProcessId(SafeFileHandle handle);
        [DllImport("iphlpapi.dll")]
        private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int addressFamily, int tableClass, uint reserved);
    }
}
