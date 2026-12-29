using System;
using System.Collections.Generic;
using System.ComponentModel;

namespace Zhimo.Launcher
{
    internal sealed class LauncherProblem : Exception
    {
        internal readonly bool CanRecover;

        internal LauncherProblem(string message, bool canRecover = false) : base(message)
        {
            CanRecover = canRecover;
        }

        internal static LauncherProblem FromException(Exception error)
        {
            var windows = error as Win32Exception;
            var code = windows == null ? error.HResult & 0xffff : windows.NativeErrorCode;
            if (error is UnauthorizedAccessException || code == 5) return Startup("permission");
            if (code == 39 || code == 112) return Startup("space");
            if (code == 126 || code == 1157) return Startup("native-missing");
            if (code == 193 || code == 216 || code == 1114) return Startup("native");
            return new LauncherProblem(Launcher.GenericError);
        }

        internal static LauncherProblem Startup(string reason)
        {
            switch (reason)
            {
                case "database": return new LauncherProblem("知墨无法读取资料库。请保留资料目录，可选择本地 .zmbak 备份恢复。", true);
                case "recovery": return new LauncherProblem("恢复库未能通过启动检查。原库已保留，请重新选择备份。", true);
                case "future": return new LauncherProblem("资料由更新版本的知墨创建。请用支持该资料版本的知墨打开。");
                case "space": return new LauncherProblem("磁盘空间不足。请为知墨所在磁盘释放空间，然后重试。");
                case "permission": return new LauncherProblem("无法访问知墨程序或资料目录。请确认当前账户有读写权限，或将整套知墨移到可写位置后重试。");
                case "port": return new LauncherProblem("无法监听本机端口。请确认安全软件允许知墨使用本机回环地址，然后重试。");
                case "frontend": return new LauncherProblem("知墨阅读界面的主要脚本或样式缺失。请完整解压发行包后重试。");
                case "server-component": return new LauncherProblem("知墨本机服务缺少程序组件。请完整解压发行包，并检查是否有组件被安全软件隔离。");
                case "native-missing": return new LauncherProblem("知墨缺少 Windows 原生运行组件。请完整解压 Windows x64 发行包，并检查是否有组件被安全软件隔离。");
                case "native": return new LauncherProblem("知墨运行组件无法加载。请确认系统为 Windows x64，并完整解压 Windows x64 发行包后重试。");
                default: return new LauncherProblem("知墨服务未能启动。请重试一次，或复制脱敏诊断查看失败阶段。");
            }
        }
    }

    internal sealed class StartupStatus
    {
        internal readonly string Boot, Phase, Reason;

        private StartupStatus(string boot, string phase, string reason)
        {
            Boot = boot;
            Phase = phase;
            Reason = reason;
        }

        internal static StartupStatus Read(Dictionary<string, object> body, string instance)
        {
            Guid boot;
            if (JsonField.Text(body, "instanceId") != instance ||
                !Guid.TryParseExact(JsonField.Text(body, "bootId"), "D", out boot)) return null;
            var phase = JsonField.Text(body, "phase");
            if (phase != "database" && phase != "service" && phase != "ready" && phase != "failed") return null;
            var reason = JsonField.Text(body, "reason");
            if (Array.IndexOf(new[] { "database", "future", "space", "permission", "port", "native", "native-missing", "frontend", "server-component", "recovery" }, reason) < 0)
                reason = "unknown";
            return new StartupStatus(boot.ToString("D"), phase, reason);
        }

        internal string Message
        {
            get
            {
                switch (Phase)
                {
                    case "database": return "正在打开和检查资料库…";
                    case "service": return "正在启动本机阅读服务…";
                    case "ready": return "正在核验本机服务…";
                    default: return "正在确认启动结果…";
                }
            }
        }
    }

    internal sealed class ServiceHealth
    {
        internal readonly string Boot, Library;
        internal readonly bool Busy, Maintenance, Writing, Research, Processing, Agent;

        internal ServiceHealth(string boot, string library, Dictionary<string, object> body)
        {
            Boot = boot;
            Library = library;
            Busy = JsonField.Flag(body, "busy");
            Maintenance = JsonField.Flag(body, "maintenance");
            Writing = JsonField.Flag(body, "writing");
            Research = JsonField.Flag(body, "research");
            Processing = JsonField.Flag(body, "processing");
            Agent = JsonField.Flag(body, "agent");
        }

        internal bool SameWork(ServiceHealth next)
        {
            return next != null && Boot == next.Boot && Library == next.Library && Busy == next.Busy &&
                Maintenance == next.Maintenance && Writing == next.Writing && Research == next.Research &&
                Processing == next.Processing && Agent == next.Agent;
        }

        internal bool MatchesLibrary(string expected)
        {
            if (String.IsNullOrEmpty(Library)) return false;
            var colon = Library.LastIndexOf(':');
            return colon > 0 && Library.Substring(colon + 1) == expected;
        }

        internal bool PauseOnQuit { get { return Busy || Research || Processing || Agent; } }

        internal string QuitBlocked
        {
            get
            {
                if (Maintenance) return "资料库正在维护。请等维护完成后再退出。";
                if (Writing) return "正在上传或保存资料。请等保存完成后再退出。";
                return null;
            }
        }

        internal string QuitPrompt
        {
            get
            {
                var lines = new List<string>();
                if (Research) lines.Add("正在研究。退出前将保存研究进度，下次可以继续。");
                if (Agent) lines.Add("Agent 正在生成，退出将中止本轮。");
                if (Processing) lines.Add("后台体检或 OCR 将在检查点暂停。");
                if (Busy && lines.Count == 0) lines.Add("知墨正在后台工作，退出前将尝试保存进度。");
                return Research || Agent || (Busy && !Processing) ? String.Join(Environment.NewLine, lines) : null;
            }
        }
    }

    internal static class JsonField
    {
        internal static object Value(Dictionary<string, object> body, string key)
        {
            object value;
            return body != null && body.TryGetValue(key, out value) ? value : null;
        }

        internal static string Text(Dictionary<string, object> body, string key) { return Value(body, key) as string; }
        internal static bool Flag(Dictionary<string, object> body, string key) { return Equals(Value(body, key), true); }
    }
}
