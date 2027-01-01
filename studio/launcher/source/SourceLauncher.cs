using System;
using System.IO;
using System.Text;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("知墨")]
[assembly: System.Reflection.AssemblyProduct("知墨")]

namespace Zhimo.Launcher
{
    internal static class SourceLauncher
    {
        [STAThread]
        private static int Main(string[] args)
        {
            var quiet = args.Length == 1 && args[0] == "--no-browser";
            if (args.Length > 0 && !quiet) return 2;

            try
            {
                // Resolve the Studio directory from the built launcher location.
                var studio = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."));
                var script = Path.Combine(studio, "launch.ps1");
                if (!File.Exists(script))
                    throw new FileNotFoundException("找不到知墨的启动脚本。请使用 studio/build/launcher 中的知墨.exe。");

                var errorFile = Path.GetTempFileName();
                try { return OpenStudio(studio, script, errorFile, quiet); }
                finally { File.Delete(errorFile); }
            }
            catch (Exception error)
            {
                ReportError(quiet, error.Message);
                return 1;
            }
        }

        private static int OpenStudio(string studio, string script, string errorFile, bool quiet)
        {
            var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            var command = "try { & " + QuotePowerShell(script) + (quiet ? " -NoBrowser" : "") +
                " | Out-Null } catch { [IO.File]::WriteAllText(" + QuotePowerShell(errorFile) +
                ", $_.Exception.Message); exit 1 }";
            var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(command));
            var args = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + encoded;

            // The service must not inherit pipes that keep its launcher waiting after startup.
            using (var process = Windows.StartWithoutConsole(shell, args, studio))
            {
                var result = Windows.WaitForExit(process, uint.MaxValue);
                if (result != 0)
                {
                    var message = File.ReadAllText(errorFile).Trim();
                    ReportError(quiet, message.Length > 0 ? message : "无法启动知墨，请检查 Node.js 24 和 Studio 构建。");
                }
                return result;
            }
        }

        private static string QuotePowerShell(string value)
        {
            return "'" + value.Replace("'", "''") + "'";
        }

        private static void ReportError(bool quiet, string message)
        {
            if (quiet) Console.Error.WriteLine(message);
            else MessageBox.Show(message, "知墨启动失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }
}
