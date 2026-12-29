using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("知墨")]
[assembly: System.Reflection.AssemblyProduct("知墨")]

namespace Zhimo.Launcher
{
    internal enum Command : byte { Open = 1, Quiet, Stop, Rollback, QuietRollback, Tasks, Diagnostics, Data, Recover, TrayStop }

    internal static class Launcher
    {
        internal const string GenericError = "知墨无法完成操作。请检查资料目录的权限和可用空间，再重新打开知墨。";

        [STAThread]
        private static int Main(string[] arguments)
        {
            Command command;
            if (!Parse(arguments, out command))
            {
                if (Environment.UserInteractive && Array.IndexOf(arguments, "--no-browser") < 0 && Array.IndexOf(arguments, "--stop") < 0)
                    ShowError(Command.Open, "支持的参数：--no-browser、--stop、--rollback、--recover。");
                return 2;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try { return Run(command); }
            catch (LauncherProblem error) { ShowError(command, error.Message); }
            catch (Exception error) { ShowError(command, LauncherProblem.FromException(error).Message); }
            return 1;
        }

        private static int Run(Command command)
        {
            string root;
            using (Windows.PinDirectory(AppDomain.CurrentDomain.BaseDirectory, out root))
            {
                var data = Path.Combine(root, "资料");
                if (command == Command.Stop && !Directory.Exists(data)) return 0;
                Directory.CreateDirectory(data);
                if ((File.GetAttributes(data) & FileAttributes.ReparsePoint) != 0)
                    throw new LauncherProblem("资料必须是知墨目录中的普通文件夹。请检查资料目录后重试。");

                string dataPath;
                using (Windows.PinDirectory(data, out dataPath))
                {
                    var pipeName = InstancePipe.Name(root);
                    for (var attempt = 0; attempt < 2; attempt++)
                    {
                        using (var ownership = TryLock(dataPath))
                        {
                            if (ownership == null)
                            {
                                var result = InstancePipe.Forward(pipeName, command);
                                if (result.HasValue)
                                {
                                    if (result.Value != 0)
                                        ShowError(command, "运行中的知墨未能完成操作。可在托盘或资料目录的 launcher.log 查看状态。");
                                    return result.Value;
                                }
                                continue;
                            }
                            // Only the process holding the directory lock can discard a stale marker.
                            StudioService.RemoveInstance(dataPath);
                            if (command == Command.Stop) return 0;

                            using (var context = new TrayContext(root, dataPath, pipeName, command))
                            {
                                Application.Run(context);
                                return context.Result;
                            }
                        }
                    }
                }
            }
            throw new LauncherProblem("无法联系此目录中正在运行的知墨。请稍后重试。");
        }

        private static FileStream TryLock(string data)
        {
            try
            {
                return new FileStream(Path.Combine(data, ".zhimo-launcher.lock"), FileMode.OpenOrCreate,
                    FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException error)
            {
                var code = error.HResult & 0xffff;
                if (code != 32 && code != 33) throw;
                return null;
            }
        }

        private static bool Parse(string[] args, out Command command)
        {
            bool quiet = false, stop = false, rollback = false, recover = false;
            foreach (var arg in args)
            {
                if (arg == "--no-browser") quiet = true;
                else if (arg == "--stop") stop = true;
                else if (arg == "--rollback") rollback = true;
                else if (arg == "--recover") recover = true;
                else { command = Command.Quiet; return false; }
            }
            command = recover ? Command.Recover : stop ? Command.Stop :
                rollback ? (quiet ? Command.QuietRollback : Command.Rollback) : quiet ? Command.Quiet : Command.Open;
            return recover ? !quiet && !stop && !rollback : !stop || !rollback;
        }

        internal static bool ShowsErrors(Command command)
        {
            return Environment.UserInteractive && command != Command.Quiet && command != Command.Stop && command != Command.QuietRollback;
        }

        internal static void ShowError(Command command, string message)
        {
            if (ShowsErrors(command))
                MessageBox.Show(message, "知墨", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    internal sealed class InstancePipe : IDisposable
    {
        private readonly NamedPipeServerStream server;
        private volatile bool stopped;

        internal InstancePipe(string name)
        {
            var security = new PipeSecurity();
            using (var identity = WindowsIdentity.GetCurrent())
                security.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 64, 64, security);
        }

        internal static string Name(string root)
        {
            using (var hash = SHA256.Create())
                return "Zhimo.Launcher." + BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant()))).Replace("-", "");
        }

        internal static int? Forward(string name, Command command)
        {
            using (var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous,
                TokenImpersonationLevel.Identification))
            {
                try { client.Connect(3500); }
                catch (TimeoutException) { return null; }
                try
                {
                    client.WriteByte((byte)command);
                    var result = ReadByte(client, 240000);
                    if (result < 0) return 1;
                    try { client.WriteByte(0); }
                    catch (IOException) {}
                    return result;
                }
                catch (IOException) { return 1; }
                catch (TimeoutException) { return 1; }
            }
        }

        internal void Listen(Func<Command, Task<int>> dispatch, Action afterReply)
        {
            Task.Factory.StartNew(() =>
            {
                while (!stopped)
                {
                    try
                    {
                        server.WaitForConnection();
                        var request = ReadByte(server, 2000);
                        if ((request >= (int)Command.Open && request <= (int)Command.QuietRollback) || request == (int)Command.Recover)
                        {
                            var result = dispatch((Command)request).GetAwaiter().GetResult();
                            server.WriteByte((byte)result);
                            ReadByte(server, 2000); // Let the sender collect its result before the pipe is disconnected.
                        }
                    }
                    catch (IOException) {}
                    catch (TimeoutException) {}
                    catch (ObjectDisposedException) { return; }
                    catch (InvalidOperationException) { if (stopped) return; }
                    finally
                    {
                        if (!stopped && server.IsConnected)
                        {
                            try { server.Disconnect(); }
                            catch (IOException) {}
                            catch (InvalidOperationException) {}
                        }
                        if (!stopped) afterReply();
                    }
                }
            }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        }

        private static int ReadByte(PipeStream pipe, int timeout)
        {
            var buffer = new byte[1];
            var pending = pipe.BeginRead(buffer, 0, 1, null, null);
            using (var ready = pending.AsyncWaitHandle)
            {
                if (!ready.WaitOne(timeout)) throw new TimeoutException();
                return pipe.EndRead(pending) == 1 ? buffer[0] : -1;
            }
        }

        public void Dispose()
        {
            stopped = true;
            server.Dispose();
        }
    }

}
