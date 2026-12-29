using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace Zhimo.Launcher
{
    internal sealed class RecoveryPreview
    {
        internal readonly string Digest, Summary;
        internal readonly bool HasSettings;

        internal RecoveryPreview(Dictionary<string, object> frame)
        {
            DateTimeOffset created;
            Digest = JsonField.Text(frame, "archiveSha256");
            if (Digest == null || Digest.Length != 64 || Digest.Trim("0123456789abcdef".ToCharArray()).Length != 0 ||
                !DateTimeOffset.TryParse(JsonField.Text(frame, "createdAt"), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out created) ||
                !(JsonField.Value(frame, "hasBrowserSettings") is bool))
                throw RecoverySession.ProtocolError();
            HasSettings = JsonField.Flag(frame, "hasBrowserSettings");
            Summary = "备份时间 " + created.ToLocalTime().ToString("yyyy-MM-dd HH:mm zzz", CultureInfo.InvariantCulture) +
                "\n书组 " + Count(frame, "groups") + "，笔记 " + Count(frame, "annotations") + "，会话 " + Count(frame, "threads") +
                "\n无法定位的笔记 " + Count(frame, "unlocatable") + "，未应用的改写 " + Count(frame, "unapplied") +
                "\n无效阅读位置 " + Count(frame, "invalidPositions") + "，恢复为暂停的任务 " + Count(frame, "paused") +
                "\n\n恢复会创建一份新资料库，原库会保留。模型密钥需重新配置。" +
                (HasSettings ? "" : "\n此备份没有可应用的阅读偏好。");
        }

        private static string Count(Dictionary<string, object> frame, string name)
        {
            var value = JsonField.Value(frame, name);
            if (!(value is int) || (int)value < 0) throw RecoverySession.ProtocolError();
            return ((int)value).ToString(CultureInfo.InvariantCulture);
        }
    }

    internal sealed class RecoverySession : IDisposable
    {
        private readonly NamedPipeServerStream pipe;
        private readonly Windows.Job job;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 131072, RecursionLimit = 8 };
        private readonly Encoding utf8 = new UTF8Encoding(false, true);
        private readonly CancellationTokenSource lifetime;
        private readonly CancellationTokenRegistration disconnect;
        private SafeFileHandle process;
        private StreamReader reader;
        private bool finished;

        private RecoverySession(string name, CancellationToken cancellation)
        {
            var security = new PipeSecurity();
            security.SetAccessRuleProtection(true, false);
            using (var identity = WindowsIdentity.GetCurrent())
                security.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 4096, 4096, security);
            lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            lifetime.CancelAfter(TimeSpan.FromMinutes(30));
            disconnect = lifetime.Token.Register(pipe.Dispose);
            try { job = new Windows.Job(); }
            catch
            {
                disconnect.Dispose();
                lifetime.Dispose();
                pipe.Dispose();
                throw;
            }
        }

        internal RecoveryPreview Preview { get; private set; }

        internal static RecoverySession Connect(string file, CancellationToken cancellation,
            Func<Windows.Job, string, SafeFileHandle> start)
        {
            if (!Path.IsPathRooted(file) || !String.Equals(file, Path.GetFullPath(file), StringComparison.OrdinalIgnoreCase) ||
                file.StartsWith(@"\\", StringComparison.Ordinal) || !String.Equals(Path.GetExtension(file), ".zmbak", StringComparison.OrdinalIgnoreCase) ||
                new DriveInfo(Path.GetPathRoot(file)).DriveType == DriveType.Network)
                throw new LauncherProblem("请选择本地 .zmbak 备份文件。");
            cancellation.ThrowIfCancellationRequested();
            var name = "zhimo-recovery-" + Guid.NewGuid().ToString("N");
            var session = new RecoverySession(name, cancellation);
            try
            {
                session.process = start(session.job, name);
                var pending = session.pipe.BeginWaitForConnection(null, null);
                var time = Stopwatch.StartNew();
                using (var ready = pending.AsyncWaitHandle)
                {
                    while (!ready.WaitOne(100))
                    {
                        cancellation.ThrowIfCancellationRequested();
                        if (time.ElapsedMilliseconds >= 8000 || Windows.WaitForExit(session.process, 0) != -1)
                            throw ProtocolError();
                    }
                    session.pipe.EndWaitForConnection(pending);
                }
                if (!Windows.IsPipeClient(session.pipe.SafePipeHandle, session.process)) throw ProtocolError();
                session.reader = new StreamReader(session.pipe, session.utf8, false, 4096, true);
                session.Send(new { file });
                session.Preview = new RecoveryPreview(session.Receive("preview"));
                return session;
            }
            catch
            {
                session.Dispose();
                throw;
            }
        }

        internal string Restore(bool settings)
        {
            Send(new { action = "restore", archiveSha256 = Preview.Digest, settings = settings && Preview.HasSettings });
            var id = JsonField.Text(Receive("restored"), "libraryId");
            const string prefix = "lib-recovery-";
            Guid suffix;
            if (id == null || !id.StartsWith(prefix, StringComparison.Ordinal) ||
                !Guid.TryParseExact(id.Substring(prefix.Length), "D", out suffix))
                throw ProtocolError();
            Finish();
            return id;
        }

        internal void Cancel()
        {
            Send(new { action = "cancel" });
            Receive("cancelled");
            Finish();
        }

        private void Finish()
        {
            pipe.Dispose();
            if (Windows.WaitForExit(process, 5000) != 0) throw ProtocolError();
            finished = true;
        }

        private void Send(object frame)
        {
            var bytes = utf8.GetBytes(json.Serialize(frame) + "\n");
            pipe.Write(bytes, 0, bytes.Length);
        }

        private Dictionary<string, object> Receive(string expected)
        {
            var line = new StringBuilder();
            int next;
            while ((next = reader.Read()) != '\n')
            {
                if (next < 0 || line.Length == 65536) throw ProtocolError();
                line.Append((char)next);
            }
            var frame = json.Deserialize<Dictionary<string, object>>(line.ToString());
            var type = JsonField.Text(frame, "type");
            if (type == "error") throw new LauncherProblem(SafeMessage(JsonField.Text(frame, "message")));
            if (type != expected) throw ProtocolError();
            return frame;
        }

        private static string SafeMessage(string message)
        {
            switch (message)
            {
                case "磁盘空间不足，请释放空间后重试。":
                case "资料或备份版本过新，请使用新版知墨。":
                case "上次切库尚未结束，请先重新启动。":
                case "备份文件已改变，请重新检查。":
                case "找不到所选备份，请重新选择。":
                    return message;
                default:
                    return "无法恢复，请检查备份是否完整、资料目录是否可写。原库已保留。";
            }
        }

        internal static LauncherProblem ProtocolError()
        {
            return new LauncherProblem("无法确认备份恢复结果。请检查程序是否完整，再重新选择备份。原库已保留。");
        }

        public void Dispose()
        {
            disconnect.Dispose();
            lifetime.Dispose();
            pipe.Dispose();
            if (reader != null) reader.Dispose();
            using (job)
            using (process)
            {
                if (!finished && process != null && Windows.WaitForExit(process, 2000) == -1)
                {
                    job.Terminate();
                    Windows.WaitForExit(process, 4000);
                }
            }
        }
    }
}
