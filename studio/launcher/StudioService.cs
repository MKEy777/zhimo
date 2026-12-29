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
    internal sealed class LauncherProblem : Exception
    {
        internal LauncherProblem(string message) : base(message) {}
    }

    internal sealed class StudioService : IDisposable
    {
        private const int DefaultPort = 18769;
        private const string Entry = @"build\server\main.js";
        private const string BackupCli = @"build\server\backup\cli.js";
        private const string RecoveryReason = "新资料库启动健康检查未通过，已自动回退到原资料库。";
        private readonly string root, program, node;
        private readonly string instance = Guid.NewGuid().ToString("D");
        private readonly List<string> events = new List<string>();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 524288, RecursionLimit = 32 };
        private Windows.Job job;
        private int port;
        private string version, bootId;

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
            if (events.Count == 128) events.RemoveAt(0);
            events.Add(DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " " + code);
            try { WriteAtomic(Path.Combine(Data, "launcher.log"), String.Join(Environment.NewLine, events) + Environment.NewLine); }
            catch (IOException) {}
            catch (UnauthorizedAccessException) {}
            catch (Win32Exception) {}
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

        internal void Start()
        {
            ValidatePackage();
            var trial = SwitchStatus() == "pending";
            for (var attempt = 0; attempt < 3; attempt++)
            {
                port = ChoosePort();
                Record(port == DefaultPort ? "starting" : "port-fallback");
                if (StartOnce())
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
                        // A metadata failure must not tear down a server that already passed its health check.
                        if (!Stop()) throw new LauncherProblem("无法写入运行标记，服务仍在运行。请检查资料目录权限和磁盘空间。");
                        throw new LauncherProblem("无法写入运行标记。请检查资料目录权限和磁盘空间。");
                    }
                    Record("ready");
                    return;
                }

                Record("startup-failed");
                if (attempt == 2) break;
                if (!CanBind(port)) continue;

                var status = SwitchStatus();
                if (!trial || (status != "pending" && status != "rolled_back")) break;
                if (status == "pending") Rollback(RecoveryReason);
                trial = false;
            }
            throw new LauncherProblem("知墨服务启动失败。请确认程序文件完整，并检查资料目录中的 launcher.log。");
        }

        private void ValidatePackage()
        {
            if (!File.Exists(node) || !File.Exists(Path.Combine(program, Entry)) || !File.Exists(Path.Combine(program, @"dist\index.html")))
            {
                Record("components-missing");
                throw new LauncherProblem("知墨程序组件缺失。请完整解压发行包，再打开知墨.exe。");
            }
            try
            {
                object value;
                var package = ReadJsonFile(Path.Combine(program, "package.json"));
                version = package != null && package.TryGetValue("version", out value) ? value as string : null;
            }
            catch (Exception error)
            {
                if (!(error is IOException || error is UnauthorizedAccessException || error is ArgumentException || error is InvalidOperationException))
                    throw;
                version = null;
            }
            if (String.IsNullOrWhiteSpace(version))
            {
                Record("version-missing");
                throw new LauncherProblem("知墨版本信息缺失或损坏。请重新解压发行包。");
            }
        }

        private IDictionary<string, string> EnvironmentForNode()
        {
            return new Dictionary<string, string>
            {
                { "ZHIMO_PORT", port.ToString(CultureInfo.InvariantCulture) },
                { "ZHIMO_PORTABLE_ROOT", root },
                { "ZHIMO_INSTANCE_ID", instance },
                { "ZHIMO_DATA_DIR", null },
                { "NODE_OPTIONS", null },
                { "NODE_PATH", null },
            };
        }

        private bool StartOnce()
        {
            job = new Windows.Job();
            using (job.Start(node, Windows.QuoteArgument(Entry), program, EnvironmentForNode()))
            {
                var time = Stopwatch.StartNew();
                while (HasProcesses && time.ElapsedMilliseconds < 30000)
                {
                    if (Ready()) return true;
                    Thread.Sleep(120);
                }
            }
            // Only the pre-health startup attempt can be forcibly stopped here.
            job.Terminate();
            var drain = Stopwatch.StartNew();
            while (HasProcesses && drain.ElapsedMilliseconds < 4000) Thread.Sleep(100);
            if (HasProcesses) throw new LauncherProblem("未能结束本次启动的服务。请重新打开知墨。");
            CloseJob();
            return false;
        }

        internal bool Ready()
        {
            var current = ReadBootId();
            if (current == null) return false;
            if (bootId != null && !String.Equals(bootId, current, StringComparison.Ordinal))
                Record("service-restarted");
            bootId = current;
            return true;
        }

        private string ReadBootId()
        {
            if (!HasProcesses || !job.OwnsLoopbackListener(port)) return null;
            try
            {
                var request = Request("/api/health", 650);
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
                        return id.ToString("D");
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

        private bool Quit()
        {
            try
            {
                var request = Request("/api/quit", 3500);
                request.Method = "POST";
                request.Headers["X-Zhimo"] = "studio";
                request.Headers["X-Zhimo-Instance"] = instance;
                request.ContentType = "application/json";
                var content = Encoding.UTF8.GetBytes("{\"pause\":true}");
                request.ContentLength = content.Length;
                using (var stream = request.GetRequestStream()) stream.Write(content, 0, content.Length);
                using (var response = (HttpWebResponse)request.GetResponse())
                    return response.StatusCode == HttpStatusCode.OK || response.StatusCode == HttpStatusCode.Accepted;
            }
            catch (WebException error) { if (error.Response != null) error.Response.Dispose(); }
            catch (IOException) {}
            return false;
        }

        internal bool Stop()
        {
            string quittingBoot = null;
            var time = Stopwatch.StartNew();
            var deadline = 65000L;
            while (HasProcesses && time.ElapsedMilliseconds < deadline)
            {
                var current = ReadBootId();
                if (current != null && current != quittingBoot)
                {
                    if (!Quit())
                    {
                        if (HasProcesses && current == ReadBootId())
                        {
                            Record("shutdown-refused");
                            return false;
                        }
                    }
                    else
                    {
                        quittingBoot = current;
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

        private string SwitchStatus()
        {
            try
            {
                object status;
                var state = ReadJsonFile(Path.Combine(Data, ".zhimo-library-state.json"));
                return state != null && state.TryGetValue("status", out status) ? status as string : null;
            }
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

        private static int ChoosePort()
        {
            var chosen = Bind(DefaultPort);
            if (chosen == 0) chosen = Bind(0);
            if (chosen == 0) throw new LauncherProblem("找不到可用的本机端口。请稍后重新打开知墨。");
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
