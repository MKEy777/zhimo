using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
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
    internal enum Command : byte { Open = 1, Quiet, Stop, Rollback, QuietRollback, Tasks, Diagnostics, Data }

    internal static class Launcher
    {
        internal const string GenericError = "知墨无法完成操作。请检查资料目录的权限和可用空间，再重新打开知墨。";

        [STAThread]
        private static int Main(string[] arguments)
        {
            Command command;
            if (!Parse(arguments, out command))
            {
                MessageBox.Show("支持的参数：--no-browser、--stop、--rollback。", "知墨", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 2;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try { return Run(command); }
            catch (LauncherProblem error) { ShowError(command, error.Message); }
            catch (Exception) { ShowError(command, GenericError); }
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
            bool quiet = false, stop = false, rollback = false;
            foreach (var arg in args)
            {
                if (arg == "--no-browser") quiet = true;
                else if (arg == "--stop") stop = true;
                else if (arg == "--rollback") rollback = true;
                else { command = Command.Quiet; return false; }
            }
            command = stop ? Command.Stop : rollback ? (quiet ? Command.QuietRollback : Command.Rollback) : quiet ? Command.Quiet : Command.Open;
            return !stop || !rollback;
        }

        internal static bool ShowsErrors(Command command)
        {
            return command != Command.Quiet && command != Command.Stop && command != Command.QuietRollback;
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
                        if (request >= (int)Command.Open && request <= (int)Command.QuietRollback)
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

    internal sealed class TrayContext : ApplicationContext
    {
        private readonly StudioService service;
        private readonly NotifyIcon tray;
        private readonly Icon icon;
        private readonly ContextMenuStrip menu;
        private readonly Control dispatcher = new Control();
        private readonly InstancePipe pipe;
        private readonly SemaphoreSlim operation = new SemaphoreSlim(1);
        private readonly System.Windows.Forms.Timer monitor = new System.Windows.Forms.Timer { Interval = 550 };
        private readonly Command initial;
        private volatile bool closing;

        internal TrayContext(string root, string data, string pipeName, Command initial)
        {
            this.initial = initial;
            service = new StudioService(root, data);
            dispatcher.CreateControl();
            pipe = new InstancePipe(pipeName);
            icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            menu = new ContextMenuStrip();
            AddMenu("打开书架", Command.Open);
            AddMenu("打开委托", Command.Tasks);
            AddMenu("打开资料目录", Command.Data);
            AddMenu("诊断", Command.Diagnostics);
            menu.Items.Add(new ToolStripSeparator());
            AddMenu("退出知墨", Command.Stop);
            tray = new NotifyIcon { Icon = icon, Text = "知墨 · 正在启动", ContextMenuStrip = menu, Visible = initial != Command.QuietRollback };
            tray.DoubleClick += async (sender, args) => { await HandleTray(Command.Open); };

            dispatcher.BeginInvoke(new Action(async () =>
            {
                Result = await Execute(initial, true, Launcher.ShowsErrors(initial));
                if (closing) ExitThread();
                else monitor.Start();
            }));
            pipe.Listen(Dispatch, () => { if (closing) Post(ExitThread); });
            monitor.Tick += Monitor;
        }

        internal int Result { get; private set; }

        private void AddMenu(string label, Command command)
        {
            menu.Items.Add(label, null, async (sender, args) => { await HandleTray(command); });
        }

        private async Task HandleTray(Command command)
        {
            var result = await Execute(command, false, true);
            if (closing)
            {
                Result = result;
                ExitThread();
            }
        }

        private Task<int> Dispatch(Command command)
        {
            var result = new TaskCompletionSource<int>();
            if (!Post(async () =>
            {
                var code = await Execute(command, false, false);
                if (closing) Result = code;
                result.TrySetResult(code);
            }))
                result.TrySetResult(1);
            return result.Task;
        }

        private bool Post(Action action)
        {
            try { dispatcher.BeginInvoke(action); return true; }
            catch (InvalidOperationException) { return false; }
        }

        private async Task<int> Execute(Command command, bool first, bool interactive)
        {
            await operation.WaitAsync();
            try
            {
                if (closing) return command == Command.Stop ? 0 : 1;
                if (command == Command.Stop || command == Command.Rollback || command == Command.QuietRollback)
                {
                    if (!await Task.Run(() => service.Stop()))
                        throw new LauncherProblem("知墨未能确认工作已保存。服务继续运行，请稍后再退出或回退。");
                    if (command != Command.Stop) await Task.Run(() => service.Rollback());
                    if (command != Command.Rollback)
                    {
                        closing = true;
                        return 0;
                    }
                }

                if (command == Command.Data)
                {
                    Open(service.Data);
                    return 0;
                }

                if (first || command == Command.Rollback)
                    await Task.Run(() => service.Start());
                else if (!await Task.Run(() => WaitForService()))
                    throw new LauncherProblem("知墨服务暂时无法访问。请等待资料库重启完成后重试。");
                if (command != Command.Quiet)
                {
                    var route = command == Command.Tasks ? "/?view=tasks" : command == Command.Diagnostics ? "/?view=diagnostics" : "/";
                    Open(service.Address + route);
                }
                return 0;
            }
            catch (Exception error)
            {
                service.Record("operation-failed");
                if (!service.HasProcesses) closing = true;
                if (interactive)
                    MessageBox.Show(error is LauncherProblem ? error.Message : Launcher.GenericError, "知墨",
                        MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
            finally { operation.Release(); }
        }

        private bool WaitForService()
        {
            var time = Stopwatch.StartNew();
            while (service.HasProcesses && time.ElapsedMilliseconds < 8000)
            {
                if (service.Ready()) return true;
                Thread.Sleep(150);
            }
            return false;
        }

        private async void Monitor(object sender, EventArgs args)
        {
            if (closing || !operation.Wait(0)) return;
            try
            {
                var status = await Task.Run(() => service.Ready());
                tray.Text = status ? "知墨" : "知墨 · 正在等待服务";
                if (status || service.HasProcesses) return;
                closing = true;
                Result = 1;
                await Task.Run(() => service.Record("service-ended"));
                Launcher.ShowError(initial, "知墨服务意外结束。请重新打开知墨，或查看资料目录中的 launcher.log。");
                ExitThread();
            }
            finally { operation.Release(); }
        }

        private static void Open(string path)
        {
            try
            {
                using (Process.Start(new ProcessStartInfo(path) { UseShellExecute = true })) {}
            }
            catch (Win32Exception)
            {
                throw new LauncherProblem("无法打开本机浏览器或文件管理器。请检查 Windows 的默认应用设置。");
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                monitor.Dispose();
                pipe.Dispose();
                service.Dispose();
                try { StudioService.RemoveInstance(service.Data); }
                catch (IOException) {}
                catch (UnauthorizedAccessException) {}
                tray.Dispose();
                menu.Dispose();
                icon.Dispose();
                dispatcher.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
