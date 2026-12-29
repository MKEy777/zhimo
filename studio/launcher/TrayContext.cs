using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Zhimo.Launcher
{
    internal sealed class TrayContext : ApplicationContext
    {
        private readonly StudioService service;
        private readonly NotifyIcon tray;
        private readonly Icon icon;
        private readonly ContextMenuStrip menu = new ContextMenuStrip();
        private readonly Control dispatcher = new Control();
        private readonly InstancePipe pipe;
        private readonly SemaphoreSlim operation = new SemaphoreSlim(1);
        private readonly System.Windows.Forms.Timer monitor = new System.Windows.Forms.Timer { Interval = 550 };
        private readonly Command initial;
        private LauncherWindow problemWindow, recoveryWindow;
        private LauncherProblem startupFailure;
        private volatile bool closing;

        internal TrayContext(string root, string data, string pipeName, Command initial)
        {
            this.initial = initial;
            service = new StudioService(root, data);
            dispatcher.CreateControl();
            pipe = new InstancePipe(pipeName);
            icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            AddMenu("打开书架", Command.Open);
            AddMenu("打开委托", Command.Tasks);
            AddMenu("打开资料目录", Command.Data);
            AddMenu("诊断", Command.Diagnostics);
            menu.Items.Add(new ToolStripSeparator());
            AddMenu("退出知墨", Command.TrayStop);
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
            var result = await Execute(command, false, Launcher.ShowsErrors(command));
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
                var code = await Execute(command, false, Launcher.ShowsErrors(command));
                if (closing) Result = code;
                // The owning process has already shown a fallback for an interactive reopen.
                result.TrySetResult(command == Command.Open && Launcher.ShowsErrors(command) && !closing ? 0 : code);
            }))
                result.TrySetResult(1);
            return result.Task;
        }

        private bool Post(Action action)
        {
            try { dispatcher.BeginInvoke(action); return true; }
            catch (InvalidOperationException) { return false; }
        }

        private async Task<int> Execute(Command command, bool first, bool interactive, bool retry = false)
        {
            if (recoveryWindow != null)
            {
                if (!interactive) return 1;
                recoveryWindow.BringUp();
                return 0;
            }
            await operation.WaitAsync();
            try
            {
                if (closing) return command == Command.Stop ? 0 : 1;
                if (command == Command.Recover)
                {
                    if (!interactive) { if (first) closing = true; return 1; }
                    if (service.HasProcesses)
                        throw new LauncherProblem("知墨仍在运行。请先从托盘退出知墨，再使用 --recover 打开恢复窗口。");
                    DismissProblem();
                    if (!await Recover())
                    {
                        if (startupFailure != null) ShowStartupProblem(startupFailure);
                        else closing = true;
                        return startupFailure == null ? 0 : 1;
                    }
                }
                else if (command == Command.TrayStop)
                {
                    if (!await StopFromTray()) return 0;
                    closing = true;
                    return 0;
                }
                else if (command == Command.Stop || command == Command.Rollback || command == Command.QuietRollback)
                {
                    if (!await Task.Run(() => service.Stop())) throw SaveProblem();
                    if (command != Command.Stop) await Task.Run(() => service.Rollback());
                    if (command != Command.Rollback)
                    {
                        closing = true;
                        return 0;
                    }
                }

                if (command == Command.Data)
                {
                    ShellOpen(service.Data, "无法打开资料目录。请检查 Windows 文件管理器。");
                    return 0;
                }

                if ((first && command != Command.Recover) || command == Command.Rollback || retry)
                {
                    DismissProblem();
                    await StartService(interactive);
                    startupFailure = null;
                }
                else if (startupFailure != null)
                {
                    if (interactive) ShowStartupProblem(startupFailure);
                    return 1;
                }
                else if (command != Command.Recover && !await Task.Run(() => WaitForService()))
                    throw new LauncherProblem("本机服务暂时无法访问。请等资料库重启完成，再从托盘打开知墨。");

                if (command != Command.Quiet && interactive)
                    return OpenBrowser(command) ? 0 : 1;
                return 0;
            }
            catch (Exception error)
            {
                service.Record("operation-failed");
                var problem = error as LauncherProblem ?? LauncherProblem.FromException(error);
                if (!service.HasProcesses && command != Command.Data)
                {
                    if (interactive) ShowStartupProblem(problem);
                    else if (first || startupFailure == null) closing = true;
                }
                else if (interactive) Launcher.ShowError(command, problem.Message);
                return 1;
            }
            finally { operation.Release(); }
        }

        private async Task StartService(bool interactive, string expectedLibrary = null, IProgress<string> recoveryProgress = null)
        {
            tray.Text = "知墨 · 正在启动";
            using (var indicator = interactive && recoveryProgress == null ? new StartupIndicator() : null)
                await Task.Run(() => service.Start(recoveryProgress ?? indicator, expectedLibrary));
            tray.Text = "知墨";
        }

        private async Task<bool> StopFromTray()
        {
            if (!service.HasProcesses) return true;
            // Never use cached activity or act on a listener that does not belong to this launcher.
            var health = await Task.Run(() => WaitForService() ? service.ReadHealth() : null);
            if (health == null) throw SaveProblem();
            if (health.QuitBlocked != null) throw new LauncherProblem(health.QuitBlocked);
            if (health.QuitPrompt != null)
            {
                using (var prompt = new LauncherWindow("退出知墨", health.QuitPrompt))
                {
                    prompt.CancelButton = prompt.AddAction("继续后台运行", () => prompt.DialogResult = DialogResult.Cancel, true);
                    prompt.AddAction("保存进度并退出", () => prompt.DialogResult = DialogResult.OK);
                    if (prompt.ShowDialog() != DialogResult.OK) return false;
                }
            }
            if (!await Task.Run(() => service.Stop(health))) throw SaveProblem();
            return true;
        }

        private static LauncherProblem SaveProblem()
        {
            return new LauncherProblem("未能确认工作已保存，知墨会继续运行。请等任务或保存状态稳定后，再从托盘退出。");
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

        private void ShowStartupProblem(LauncherProblem problem)
        {
            if (startupFailure == problem && problemWindow != null && !problemWindow.IsDisposed)
            {
                problemWindow.BringUp();
                return;
            }
            startupFailure = problem;
            tray.Text = "知墨 · 服务未启动";
            DismissProblem();
            var window = problemWindow = new LauncherWindow("启动遇到问题", problem.Message);
            if (problem.CanRecover)
                window.AddAction("从备份恢复…", async () => await HandleTray(Command.Recover), true);
            else
                window.AddAction("重试启动", async () =>
                {
                    DismissProblem();
                    Result = await Execute(Command.Open, false, true, true);
                }, true);
            window.AddAction("复制脱敏诊断", () => Copy(service.DiagnosticText(), window));
            window.AddAction("退出", window.Close);
            window.Dismissed = () =>
            {
                problemWindow = null;
                if (service.HasProcesses) return;
                closing = true;
                Result = 1;
                ExitThread();
            };
            window.BringUp();
        }

        private bool OpenBrowser(Command command)
        {
            var route = command == Command.Tasks ? "/?view=tasks" : command == Command.Diagnostics ? "/?view=diagnostics" : "/";
            var address = service.Address + route;
            try
            {
                ShellOpen(address, "无法打开默认浏览器。");
                DismissProblem();
                return true;
            }
            catch (LauncherProblem)
            {
                service.Record("browser-open-failed");
                DismissProblem();
                var window = problemWindow = new LauncherWindow("浏览器未打开", "");
                var addressField = new TextBox { Text = address, ReadOnly = true, Width = 420 };
                window.SetContent("请将本机地址粘贴到浏览器，或检查 Windows 默认浏览器设置后重新打开入口。知墨服务继续运行。", addressField);
                window.AddAction("复制本机地址", () => Copy(address, window), true);
                window.AddAction("重新打开入口", async () => await HandleTray(command == Command.Recover ? Command.Open : command));
                window.AddAction("关闭", window.Close);
                window.BringUp();
                return false;
            }
        }

        private async Task<bool> Recover()
        {
            var window = recoveryWindow = new LauncherWindow("从备份恢复", "");
            var advice = "选择本地 .zmbak 备份。确认恢复后会创建新资料库，原库会保留。";
            try
            {
                for (;;)
                {
                    var file = await ChooseBackup(window, advice);
                    if (file == null) return false;
                    using (var cancel = new CancellationTokenSource())
                    {
                        try
                        {
                            window.SetContent("正在校验备份并准备预览…");
                            window.AllowClose = () => { cancel.Cancel(); return false; };
                            window.AddAction("取消校验", cancel.Cancel);
                            string library;
                            using (var session = await Task.Run(() => service.Recover(file, cancel.Token)))
                            {
                                if (cancel.IsCancellationRequested) continue;
                                var applySettings = await ConfirmRecovery(window, session.Preview);
                                window.AllowClose = () => false;
                                window.SetContent(applySettings.HasValue ? "正在写入新资料库…" : "正在结束备份预览…");
                                if (!applySettings.HasValue)
                                {
                                    await Task.Run(() => session.Cancel());
                                    continue;
                                }
                                library = await Task.Run(() => session.Restore(applySettings.Value));
                            }
                            var progress = new Progress<string>(message =>
                            {
                                if (!window.IsDisposed) window.SetContent(message);
                            });
                            window.SetContent("正在启动并核验恢复后的资料库…");
                            try { await StartService(true, library, progress); }
                            catch (Exception error)
                            {
                                startupFailure = error as LauncherProblem ?? LauncherProblem.FromException(error);
                                if (!startupFailure.CanRecover)
                                {
                                    service.Record("recovery-failed");
                                    return false;
                                }
                                throw startupFailure;
                            }
                            startupFailure = null;
                            return true;
                        }
                        catch (Exception error)
                        {
                            if (cancel.IsCancellationRequested) continue;
                            service.Record("recovery-failed");
                            advice = (error as LauncherProblem ?? (error is Win32Exception || error is UnauthorizedAccessException
                                ? LauncherProblem.FromException(error) : RecoverySession.ProtocolError())).Message;
                        }
                    }
                }
            }
            finally
            {
                recoveryWindow = null;
                window.Dispose();
            }
        }

        private Task<string> ChooseBackup(LauncherWindow window, string advice)
        {
            var chosen = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            window.SetContent(advice);
            window.AllowClose = () => { chosen.TrySetResult(null); return false; };
            window.AddAction("选择备份…", () =>
            {
                using (var picker = new OpenFileDialog
                {
                    Title = "选择知墨备份", Filter = "知墨备份 (*.zmbak)|*.zmbak", CheckFileExists = true,
                    DereferenceLinks = false, RestoreDirectory = true, InitialDirectory = service.Data
                })
                    if (picker.ShowDialog(window) == DialogResult.OK) chosen.TrySetResult(picker.FileName);
            }, true);
            window.AddAction("复制脱敏诊断", () => Copy(service.DiagnosticText(), window));
            window.AddAction("返回", window.Close);
            window.BringUp();
            return chosen.Task;
        }

        private static Task<bool?> ConfirmRecovery(LauncherWindow window, RecoveryPreview preview)
        {
            var decision = new TaskCompletionSource<bool?>(TaskCreationOptions.RunContinuationsAsynchronously);
            var settings = new CheckBox { Text = "应用备份中的阅读偏好", AutoSize = true, Enabled = preview.HasSettings };
            window.SetContent(preview.Summary, settings);
            window.AllowClose = () => { decision.TrySetResult(null); return false; };
            window.AddAction("取消", window.Close, true);
            window.AddAction("恢复到新资料库", () => decision.TrySetResult(settings.Checked));
            return decision.Task;
        }

        private static void ShellOpen(string path, string failure)
        {
            try
            {
                using (Process.Start(new ProcessStartInfo(path) { UseShellExecute = true })) {}
            }
            catch (Win32Exception) { throw new LauncherProblem(failure); }
            catch (InvalidOperationException) { throw new LauncherProblem(failure); }
        }

        private static void Copy(string value, Form owner)
        {
            try { Clipboard.SetText(value); }
            catch (ExternalException)
            {
                MessageBox.Show(owner, "剪贴板暂时无法使用，请稍后再试。", "知墨");
            }
        }

        private void DismissProblem()
        {
            var window = problemWindow;
            problemWindow = null;
            if (window == null || window.IsDisposed) return;
            window.Dismissed = null;
            window.Dispose();
        }

        private async void Monitor(object sender, EventArgs args)
        {
            if (closing || startupFailure != null || !operation.Wait(0)) return;
            try
            {
                var status = await Task.Run(() => service.Ready());
                tray.Text = status ? "知墨" : "知墨 · 正在等待服务";
                if (status || service.HasProcesses) return;
                Result = 1;
                await Task.Run(() => service.Record("service-ended"));
                if (Launcher.ShowsErrors(initial))
                    ShowStartupProblem(new LauncherProblem("知墨服务意外结束。可重试启动，或复制脱敏诊断查看状态。"));
                else
                {
                    closing = true;
                    ExitThread();
                }
            }
            finally { operation.Release(); }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                monitor.Dispose();
                pipe.Dispose();
                DismissProblem();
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
