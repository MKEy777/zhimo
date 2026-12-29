using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Zhimo.Launcher
{
    internal sealed class StudioService : IDisposable
    {
        private const int DefaultPort = 18769;
        private const int PortConflictExit = 75;
        private const string Entry = @"build\server\main.js";
        private const string PortableEntry = @"build\server\system\startup.js";
        private const string BackupCli = @"build\server\backup\cli.js";
        private const string RecoveryReason = "新资料库启动健康检查未通过，已自动回退到原资料库。";
        private readonly string root, program, node;
        private string instance;
        private readonly List<string> events = new List<string>();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 524288, RecursionLimit = 32 };
        private Windows.Job job;
        private int port;
        private string version, bootId, startupEntry;

        internal StudioService(string root, string data)
        {
            this.root = root;
            Data = data;
            program = Path.Combine(root, "程序");
            node = Path.Combine(program, "runtime", "node.exe");
        }

        internal string Data { get; private set; }
        internal string Address { get { return "http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture); } }
        internal bool HasProcesses { get { return job != null && job.HasProcesses; } }

        private static string InstanceFile(string data) { return Path.Combine(data, ".zhimo-instance.json"); }

        internal static void RemoveInstance(string data) { File.Delete(InstanceFile(data)); }

        internal void Record(string code)
        {
            lock (events)
            {
                if (events.Count == 128) events.RemoveAt(0);
                events.Add(DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " " + code);
                try { WriteAtomic(Path.Combine(Data, "launcher.log"), DiagnosticText()); }
                catch (IOException) {}
                catch (UnauthorizedAccessException) {}
                catch (Win32Exception) {}
            }
        }

        internal string DiagnosticText()
        {
            lock (events) return String.Join(Environment.NewLine, events) + Environment.NewLine;
        }

        private static void WriteAtomic(string path, string content)
        {
            var temporary = Path.Combine(Path.GetDirectoryName(path), ".zhimo-launcher-" + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                File.WriteAllText(temporary, content, new UTF8Encoding(false));
                Windows.ReplaceFile(temporary, path);
            }
            finally { File.Delete(temporary); }
        }

        internal void Start(IProgress<string> progress, string expectedLibrary = null)
        {
            if (HasProcesses) throw new LauncherProblem("本机服务仍在运行。请先从托盘退出知墨。");
            Report(progress, "正在检查程序组件和资料目录…");
            ValidatePackage();
            var state = SwitchState();
            var trial = JsonField.Text(state, "status") == "pending";
            var recoveryTrial = expectedLibrary != null || (trial && JsonField.Flag(state, "recoveryTrial"));
            if (recoveryTrial && expectedLibrary == null)
            {
                expectedLibrary = JsonField.Text(state, "activeLibraryId");
                if (String.IsNullOrEmpty(expectedLibrary)) throw LauncherProblem.Startup("recovery");
            }
            var time = Stopwatch.StartNew();
            var reason = "unknown";
            var preferDefaultPort = true;
            for (var attempt = 0; attempt < 3 && time.ElapsedMilliseconds < 30000; attempt++)
            {
                Report(progress, "正在检查本机服务端口…");
                port = ChoosePort(preferDefaultPort);
                instance = Guid.NewGuid().ToString("D");
                Record(port == DefaultPort ? "starting" : "port-fallback");
                Report(progress, "正在启动本机服务…");
                reason = StartOnce(progress, expectedLibrary, time);
                if (reason == null)
                {
                    try
                    {
                        using (var launcher = Process.GetCurrentProcess())
                            WriteAtomic(InstanceFile(Data), json.Serialize(new { port, instanceId = instance, pid = launcher.Id }));
                    }
                    catch (Exception error)
                    {
                        if (!(error is IOException || error is UnauthorizedAccessException || error is Win32Exception)) throw;
                        Record("instance-file-failed");
                        bootId = null;
                        if (!Stop()) throw new LauncherProblem("无法写入运行标记，服务仍在运行。请检查资料目录权限和磁盘空间。");
                        throw new LauncherProblem("无法写入运行标记。请检查资料目录权限和磁盘空间。");
                    }
                    Record(recoveryTrial ? "recovery-ready" : "ready");
                    return;
                }

                Record("startup-failed-" + reason);
                var latest = SwitchState();
                var status = JsonField.Text(latest, "status");
                var untried = status == "pending" && (JsonField.Value(latest, "pendingAttempts") ?? 0).Equals(0);
                var retryPort = reason == "port" && (!trial || untried);
                if (retryPort || (!trial && reason == "unknown" && !CanBind(port)))
                {
                    preferDefaultPort = false;
                    continue;
                }
                if (untried && (reason == "frontend" || reason == "server-component" || reason == "native-missing" || reason == "native"))
                    throw LauncherProblem.Startup(reason);
                if (recoveryTrial || reason == "recovery")
                {
                    // A hard stop can leave a pending trial. Clear it without opening either database.
                    if (recoveryTrial && status == "pending") Rollback(RecoveryReason);
                    throw LauncherProblem.Startup("recovery");
                }
                if (attempt == 2) break;

                if (!trial || (status != "pending" && status != "rolled_back")) break;
                if (status == "pending") Rollback(RecoveryReason);
                trial = false;
            }
            throw LauncherProblem.Startup(reason);
        }

        private static void Report(IProgress<string> progress, string message)
        {
            if (progress != null) progress.Report(message);
        }

        private void ValidatePackage()
        {
            RequireComponent(node, "内置 Node 运行时（runtime/node.exe）");
            RequireComponent(Path.Combine(program, Entry), "本机服务入口（build/server/main.js）");
            RequireComponent(Path.Combine(program, @"dist\index.html"), "阅读界面（dist/index.html）");
            RequireComponent(Path.Combine(program, "package.json"), "版本信息（package.json）");
            startupEntry = Entry;
            try
            {
                object value;
                var package = ReadJsonFile(Path.Combine(program, "package.json"));
                version = package != null && package.TryGetValue("version", out value) ? value as string : null;
                if (JsonField.Text(package, "name") == "zhimo-studio")
                {
                    RequireComponent(Path.Combine(program, PortableEntry), "启动诊断组件");
                    startupEntry = PortableEntry;
                }
            }
            catch (Exception error)
            {
                if (!(error is ArgumentException || error is InvalidOperationException))
                    throw;
                version = null;
            }
            if (String.IsNullOrWhiteSpace(version))
            {
                Record("version-missing");
                throw new LauncherProblem("知墨版本信息缺失或损坏。请重新解压发行包。");
            }
        }

        private void RequireComponent(string file, string component)
        {
            try { if ((File.GetAttributes(file) & FileAttributes.Directory) == 0) return; }
            catch (FileNotFoundException) {}
            catch (DirectoryNotFoundException) {}
            Record("components-missing");
            throw new LauncherProblem("缺少知墨的" + component + "。请完整解压发行包，再打开知墨.exe。");
        }

        private IDictionary<string, string> EnvironmentForNode()
        {
            return new Dictionary<string, string>
            {
                { "ZHIMO_PORT", port.ToString(CultureInfo.InvariantCulture) },
                { "ZHIMO_PORTABLE_ROOT", root },
                { "ZHIMO_INSTANCE_ID", instance },
                { "ZHIMO_DATA_DIR", null },
                { "ZHIMO_RECOVERY_PIPE", null },
                { "NODE_OPTIONS", null },
                { "NODE_PATH", null },
            };
        }

        private string StartOnce(IProgress<string> progress, string expectedLibrary, Stopwatch time)
        {
            job = new Windows.Job();
            var reason = "unknown";
            try
            {
                using (var process = job.Start(node, Windows.QuoteArgument(startupEntry), program, EnvironmentForNode()))
                {
                    string phase = null;
                    while (HasProcesses && time.ElapsedMilliseconds < 30000)
                    {
                        var health = ReadHealth((int)Math.Max(1, Math.Min(650, 30000 - time.ElapsedMilliseconds)));
                        var status = ReadStartup();
                        if (status != null && status.Phase != phase)
                        {
                            phase = status.Phase;
                            Record("phase-" + phase);
                            Report(progress, status.Message);
                        }
                        if (health != null && time.ElapsedMilliseconds < 30000 &&
                            (status == null || (status.Phase == "ready" && status.Boot == health.Boot)) &&
                            (expectedLibrary == null || (status != null && health.MatchesLibrary(expectedLibrary) && ConfirmedLibrary(expectedLibrary))))
                        {
                            bootId = health.Boot;
                            return null;
                        }
                        if (status != null && status.Phase == "failed") break;
                        Thread.Sleep(120);
                    }
                    var last = ReadStartup();
                    if (last != null && last.Phase == "failed") reason = last.Reason;
                    else
                    {
                        var code = unchecked((uint)Windows.WaitForExit(process, 0));
                        if (code == PortConflictExit) reason = "port";
                        if (code == 0xc0000135 || code == 0xc0000139) reason = "native-missing";
                        if (code == 0xc000007b || code == 0xc0000142) reason = "native";
                    }
                }
            }
            catch
            {
                AbortStartup();
                throw;
            }
            AbortStartup();
            return reason;
        }

        private void AbortStartup()
        {
            // Only the pre-health startup attempt can be forcibly stopped here.
            job.Terminate();
            var drain = Stopwatch.StartNew();
            while (HasProcesses && drain.ElapsedMilliseconds < 4000) Thread.Sleep(100);
            if (HasProcesses) throw new LauncherProblem("未能结束本次启动的服务。请重新打开知墨。");
            CloseJob();
        }

        internal bool Ready()
        {
            if (bootId == null) return false;
            var current = ReadHealth();
            if (current == null) return false;
            if (bootId != null && bootId != current.Boot)
                Record("service-restarted");
            bootId = current.Boot;
            return true;
        }

        internal ServiceHealth ReadHealth(int timeout = 650)
        {
            if (!HasProcesses || !job.OwnsLoopbackListener(port)) return null;
            try
            {
                var request = Request("/api/health", timeout);
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    if (response.StatusCode != HttpStatusCode.OK) return null;
                    var body = json.Deserialize<Dictionary<string, object>>(ReadBounded(reader, 8192));
                    object value;
                    Guid id;
                    if (body != null && body.TryGetValue("app", out value) && Equals(value, "zhimo-studio") &&
                        body.TryGetValue("version", out value) && Equals(value, 1) &&
                        body.TryGetValue("appVersion", out value) && Equals(value, version) &&
                        body.TryGetValue("instanceId", out value) && Equals(value, instance) &&
                        body.TryGetValue("busy", out value) && value is bool &&
                        body.TryGetValue("bootId", out value) && Guid.TryParseExact(value as string, "D", out id) &&
                        job.OwnsLoopbackListener(port))
                        return new ServiceHealth(id.ToString("D"), response.Headers["X-Zhimo-Library"], body);
                }
            }
            catch (WebException error) { if (error.Response != null) error.Response.Dispose(); }
            catch (IOException) {}
            catch (ArgumentException) {}
            catch (InvalidOperationException) {}
            return null;
        }

        private HttpWebRequest Request(string route, int timeout)
        {
            var request = (HttpWebRequest)WebRequest.Create(Address + route);
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Timeout = request.ReadWriteTimeout = timeout;
            request.ServicePoint.Expect100Continue = false;
            return request;
        }

        private bool Quit(ServiceHealth health, bool pause)
        {
            try
            {
                var request = Request("/api/quit", 3500);
                request.Method = "POST";
                request.Headers["X-Zhimo"] = "studio";
                request.Headers["X-Zhimo-Instance"] = instance;
                if (!String.IsNullOrEmpty(health.Library)) request.Headers["X-Zhimo-Library"] = health.Library;
                request.ContentType = "application/json";
                var content = Encoding.UTF8.GetBytes(pause ? "{\"pause\":true}" : "{\"pause\":false}");
                request.ContentLength = content.Length;
                using (var stream = request.GetRequestStream()) stream.Write(content, 0, content.Length);
                using (var response = (HttpWebResponse)request.GetResponse())
                    return response.StatusCode == HttpStatusCode.OK || response.StatusCode == HttpStatusCode.Accepted;
            }
            catch (WebException error) { if (error.Response != null) error.Response.Dispose(); }
            catch (IOException) {}
            return false;
        }

        internal bool Stop(ServiceHealth approved = null)
        {
            if (approved != null && approved.QuitBlocked != null) return false;
            string quittingBoot = null;
            var time = Stopwatch.StartNew();
            var deadline = 65000L;
            while (HasProcesses && time.ElapsedMilliseconds < deadline)
            {
                var current = ReadHealth();
                if (current != null && current.Boot != quittingBoot)
                {
                    if (approved != null && !approved.SameWork(current))
                    {
                        Record("shutdown-work-changed");
                        return false;
                    }
                    if (!Quit(current, approved == null || approved.PauseOnQuit))
                    {
                        var latest = ReadHealth();
                        if (HasProcesses && (approved != null || (latest != null && latest.Boot == current.Boot)))
                        {
                            Record("shutdown-refused");
                            return false;
                        }
                    }
                    else
                    {
                        quittingBoot = current.Boot;
                        deadline = Math.Min(time.ElapsedMilliseconds + 15000, 80000);
                    }
                }
                Thread.Sleep(150);
            }
            if (HasProcesses)
            {
                Record("shutdown-timeout");
                return false;
            }
            CloseJob();
            RemoveInstance(Data);
            Record("stopped");
            return true;
        }

        internal RecoverySession Recover(string file, CancellationToken cancellation)
        {
            if (HasProcesses) throw new LauncherProblem("请先退出正在运行的知墨，再从备份恢复。");
            RequireComponent(node, "内置 Node 运行时（runtime/node.exe）");
            RequireComponent(Path.Combine(program, @"build\server\backup\recovery.js"), "备份恢复组件（build/server/backup/recovery.js）");
            return RecoverySession.Connect(file, cancellation, (recoveryJob, name) =>
            {
                var environment = EnvironmentForNode();
                environment["ZHIMO_RECOVERY_PIPE"] = name;
                return recoveryJob.Start(node, Windows.QuoteArgument(@"build\server\backup\recovery.js"), program, environment);
            });
        }

        internal void Rollback(string reason = null)
        {
            if (!File.Exists(node) || !File.Exists(Path.Combine(program, BackupCli)))
            {
                Record("rollback-component-missing");
                throw new LauncherProblem("缺少回退组件。请完整解压发行包后重试。");
            }
            var args = Windows.QuoteArgument(BackupCli) + " rollback --default-dir " + Windows.QuoteArgument(Data);
            if (reason == null) args += " --original";
            else args += " --reason " + Windows.QuoteArgument(reason);

            using (var rollback = new Windows.Job())
            using (var process = rollback.Start(node, args, program, EnvironmentForNode()))
            {
                if (Windows.WaitForExit(process, 30000) != 0)
                {
                    Record("rollback-failed");
                    throw new LauncherProblem("资料库回退失败。请保留资料目录并查看 launcher.log。");
                }
            }
            Record(reason == null ? "rolled-back" : "auto-rolled-back");
        }

        private StartupStatus ReadStartup()
        {
            return StartupStatus.Read(ReadOptionalJson(".zhimo-startup.json"), instance);
        }

        private Dictionary<string, object> SwitchState() { return ReadOptionalJson(".zhimo-library-state.json"); }

        private bool ConfirmedLibrary(string expectedLibrary)
        {
            var state = SwitchState();
            return JsonField.Text(state, "status") == "stable" && JsonField.Text(state, "activeLibraryId") == expectedLibrary;
        }

        private Dictionary<string, object> ReadOptionalJson(string name)
        {
            try { return ReadJsonFile(Path.Combine(Data, name)); }
            catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        }

        private Dictionary<string, object> ReadJsonFile(string path)
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(stream, Encoding.UTF8))
                return json.Deserialize<Dictionary<string, object>>(ReadBounded(reader, json.MaxJsonLength));
        }

        private static string ReadBounded(TextReader reader, int limit)
        {
            var contents = new StringBuilder();
            var buffer = new char[1024];
            int count;
            while ((count = reader.Read(buffer, 0, buffer.Length)) > 0)
            {
                if (contents.Length + count > limit) throw new IOException();
                contents.Append(buffer, 0, count);
            }
            return contents.ToString();
        }

        private static int ChoosePort(bool preferDefault)
        {
            var chosen = preferDefault ? Bind(DefaultPort) : 0;
            if (chosen == 0) chosen = Bind(0);
            if (chosen == 0) throw LauncherProblem.Startup("port");
            return chosen;
        }

        private static bool CanBind(int port) { return Bind(port) != 0; }

        private static int Bind(int port)
        {
            var listener = new TcpListener(IPAddress.Loopback, port);
            try
            {
                listener.ExclusiveAddressUse = true;
                listener.Start();
                return ((IPEndPoint)listener.LocalEndpoint).Port;
            }
            catch (SocketException) { return 0; }
            finally { listener.Stop(); }
        }

        private void CloseJob()
        {
            if (job == null) return;
            job.Dispose();
            job = null;
            bootId = null;
        }

        public void Dispose() { CloseJob(); }
    }
}
