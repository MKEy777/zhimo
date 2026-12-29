using System;
using System.Drawing;
using System.Windows.Forms;

namespace Zhimo.Launcher
{
    internal sealed class LauncherWindow : Form
    {
        private readonly Label description;
        private readonly FlowLayoutPanel content, buttons;
        internal Action Dismissed;
        internal Func<bool> AllowClose;

        internal LauncherWindow(string title, string message)
        {
            Text = title + " · 知墨";
            AutoScaleMode = AutoScaleMode.Font;
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MinimizeBox = MaximizeBox = false;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            content = new FlowLayoutPanel
            {
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, FlowDirection = FlowDirection.TopDown,
                WrapContents = false, Padding = new Padding(18), Dock = DockStyle.Fill
            };
            description = new Label
            {
                AutoSize = true, MinimumSize = new Size(420, 0), MaximumSize = new Size(420, 0), Margin = new Padding(3, 4, 3, 12)
            };
            buttons = new FlowLayoutPanel
            {
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, MaximumSize = new Size(426, 0)
            };
            Controls.Add(content);
            SetContent(message);
            FormClosing += (sender, args) =>
            {
                if (args.CloseReason == CloseReason.UserClosing && AllowClose != null && !AllowClose()) args.Cancel = true;
            };
            FormClosed += (sender, args) => { if (Dismissed != null) Dismissed(); };
        }

        internal void SetContent(string message, Control extra = null)
        {
            SuspendLayout();
            AcceptButton = null;
            while (buttons.Controls.Count > 0) buttons.Controls[0].Dispose();
            content.Controls.Remove(buttons);
            while (content.Controls.Count > 1) content.Controls[1].Dispose();
            if (description.Parent == null) content.Controls.Add(description);
            description.Text = message;
            if (extra != null) content.Controls.Add(extra);
            content.Controls.Add(buttons);
            ResumeLayout(true);
        }

        internal Button AddAction(string text, Action action, bool preferred = false)
        {
            var button = new Button { AutoSize = true, Text = text, UseVisualStyleBackColor = true };
            button.Click += (sender, args) => action();
            buttons.Controls.Add(button);
            if (preferred) AcceptButton = button;
            return button;
        }

        internal void BringUp()
        {
            if (!Visible) Show();
            Activate();
        }
    }

    internal sealed class StartupIndicator : IProgress<string>, IDisposable
    {
        private readonly Timer timer = new Timer { Interval = 2000 };
        private readonly IProgress<string> progress;
        private LauncherWindow window;
        private string message = "正在检查程序组件和资料目录…";
        private bool disposed;

        internal StartupIndicator()
        {
            progress = new Progress<string>(value =>
            {
                if (disposed) return;
                message = value;
                if (window != null && !window.IsDisposed) window.SetContent(value);
            });
            timer.Tick += (sender, args) =>
            {
                timer.Stop();
                window = new LauncherWindow("正在启动", message);
                window.BringUp();
            };
            timer.Start();
        }

        public void Report(string value) { progress.Report(value); }

        public void Dispose()
        {
            disposed = true;
            timer.Dispose();
            if (window != null) window.Dispose();
        }
    }
}
