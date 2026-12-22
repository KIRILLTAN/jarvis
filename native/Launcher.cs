// Jarvis installer / launcher / updater.
// One small exe: downloads the latest release from GitHub, installs it to
// %LOCALAPPDATA%\Programs\Jarvis (or a folder the user picks), creates shortcuts and starts the app.
// Run again later: it updates if a newer release exists, otherwise just launches.
// Compiled with .NET Framework csc.exe (C# 5).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Jarvis Setup")]
[assembly: AssemblyProduct("Jarvis")]
[assembly: AssemblyDescription("Installs and updates Jarvis from GitHub")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

static class Program
{
    public const string Repo = "KIRILLTAN/jarvis";
    public const string AppName = "Jarvis";
    public const string DisplayName = "Джарвис";
    public const string ExeName = "Jarvis.exe";
    public const string SetupName = "JarvisSetup.exe";
    public const string RegKey = @"Software\Jarvis";
    public const string AppUserModelId = "com.kirilltan.jarvis"; // same id the app sets: Start menu, taskbar and notifications match
    public const string AppPathsKey = @"Software\Microsoft\Windows\CurrentVersion\App Paths\Jarvis.exe";
    public const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Jarvis";
    // Pre-2.0 name of the app, cleaned up after the first Jarvis install.
    public const string OldAppName = "Claude Island";

    public static string DefaultInstallDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", AppName); }
    }

    static string installDir;
    public const string AssetSuffix = "-win-x64.zip";

    // The folder Jarvis lives in: remembered in HKCU\Software\Jarvis, default under %LOCALAPPDATA%\Programs.
    // Desktop shortcut wanted? Chosen on first install; unset means yes (older installs).
    public static bool DesktopShortcut
    {
        get
        {
            try { object v = Registry.GetValue(@"HKEY_CURRENT_USER\" + RegKey, "DesktopShortcut", 1); return !(v is int) || (int)v != 0; }
            catch { return true; }
        }
        set { try { using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RegKey)) k.SetValue("DesktopShortcut", value ? 1 : 0, RegistryValueKind.DWord); } catch { } }
    }

    public static string InstallDir
    {
        get
        {
            if (installDir != null) return installDir;
            try
            {
                object v = Registry.GetValue(@"HKEY_CURRENT_USER\" + RegKey, "InstallDir", null);
                if (v is string && ((string)v).Length > 3) return installDir = (string)v;
            }
            catch { }
            return installDir = DefaultInstallDir;
        }
        set
        {
            installDir = value;
            try { using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RegKey)) k.SetValue("InstallDir", value); } catch { }
        }
    }

    // Never install straight into a user folder (it gets replaced on update): always use a dedicated "Jarvis" subfolder.
    public static string NormalizeDir(string picked)
    {
        string full = Path.GetFullPath(picked).TrimEnd('\\');
        string dir = string.Equals(Path.GetFileName(full), AppName, StringComparison.OrdinalIgnoreCase) ? full : Path.Combine(full, AppName);
        // The user may already keep their own things in a folder with this name: go one level deeper.
        while (IsForeign(dir)) dir = Path.Combine(dir, AppName);
        return dir;
    }

    // A non-empty folder that is not a Jarvis installation. It must never be replaced or deleted.
    public static bool IsForeign(string dir)
    {
        if (!Directory.Exists(dir)) return false;
        if (File.Exists(Path.Combine(dir, ExeName)) || File.Exists(Path.Combine(dir, "version.txt")) && File.Exists(Path.Combine(dir, SetupName))) return false;
        return Directory.GetFileSystemEntries(dir).Length > 0;
    }

    [STAThread]
    static int Main(string[] args)
    {
        List<string> a = new List<string>(args);
        bool update = a.Contains("--update");
        bool uninstall = a.Contains("--uninstall");
        bool silent = a.Contains("--silent");
        int waitPid = 0;
        int wi = a.IndexOf("--wait");
        if (wi >= 0 && wi + 1 < a.Count) int.TryParse(a[wi + 1], out waitPid);

        // When the installed copy updates itself, run from a temp copy so files can be replaced.
        string self = Assembly.GetExecutingAssembly().Location;
        if ((update || uninstall) && IsUnder(self, InstallDir) && !a.Contains("--from-temp"))
        {
            string tmp = Path.Combine(Path.GetTempPath(), "JarvisSetup-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".exe");
            File.Copy(self, tmp, true);
            string joined = string.Join(" ", args) + " --from-temp";
            Process.Start(new ProcessStartInfo(tmp, joined) { UseShellExecute = false });
            return 0;
        }

        ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        SetupForm form = new SetupForm(update, uninstall, silent, waitPid);
        Application.Run(form);
        return form.ExitCode;
    }

    public static bool IsUnder(string file, string dir)
    {
        try
        {
            string f = Path.GetFullPath(file).TrimEnd('\\') + "\\";
            string d = Path.GetFullPath(dir).TrimEnd('\\') + "\\";
            return f.StartsWith(d, StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }
}

class SetupForm : Form
{
    readonly bool update, uninstall, silent;
    readonly int waitPid;
    public int ExitCode = 0;

    string status = "Подготовка…";
    string detail = "";
    double progress = -1; // <0 = indeterminate
    float spin = 0;
    bool done = false, failed = false;
    readonly System.Windows.Forms.Timer anim = new System.Windows.Forms.Timer();
    readonly Image logo;
    readonly bool dark;
    Point dragFrom;
    readonly Rectangle closeRect = new Rectangle(400, 14, 22, 22);

    public SetupForm(bool update, bool uninstall, bool silent, int waitPid)
    {
        this.update = update; this.uninstall = uninstall; this.silent = silent; this.waitPid = waitPid;
        dark = IsDarkTheme();
        Text = "Джарвис — установка";
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(440, 230);
        DoubleBuffered = true;
        ShowInTaskbar = true;
        BackColor = dark ? Color.FromArgb(28, 28, 30) : Color.FromArgb(246, 246, 248);
        try { Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location); } catch { }
        try { logo = Icon.ToBitmap(); } catch { }
        using (GraphicsPath p = RoundRect(new Rectangle(0, 0, Width, Height), 22)) Region = new Region(p);
        if (silent) { Opacity = 0; ShowInTaskbar = false; }

        anim.Interval = 16;
        anim.Tick += delegate { spin = (spin + 6) % 360; Invalidate(); };
        anim.Start();

        MouseDown += delegate (object s, MouseEventArgs e)
        {
            if (closeRect.Contains(e.Location)) { if (done || failed) Close(); else if (MessageBox.Show(this, "Прервать установку?", Program.DisplayName, MessageBoxButtons.YesNo) == DialogResult.Yes) Environment.Exit(1); return; }
            dragFrom = e.Location;
        };
        MouseMove += delegate (object s, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left) Location = new Point(Location.X + e.X - dragFrom.X, Location.Y + e.Y - dragFrom.Y);
            Cursor = closeRect.Contains(e.Location) ? Cursors.Hand : Cursors.Default;
        };
        bool fresh = !update && !uninstall && !silent && !File.Exists(Path.Combine(Program.InstallDir, Program.ExeName));
        if (fresh) Shown += delegate { AskFolder(); };
        else Shown += delegate { StartWork(); };
    }

    bool choosing = false;
    Button btnChange, btnInstall;
    CheckBox chkDesktop;

    void SetHeight(int h)
    {
        ClientSize = new Size(440, h);
        using (GraphicsPath p = RoundRect(new Rectangle(0, 0, Width, Height), 22)) Region = new Region(p);
        Invalidate();
    }

    void StartWork()
    {
        new Thread(Work) { IsBackground = true }.Start();
    }

    Button MakeButton(string text, bool primary, int x, int w, int y = 176)
    {
        Button b = new Button();
        b.Text = text;
        b.FlatStyle = FlatStyle.Flat;
        b.FlatAppearance.BorderSize = primary ? 0 : 1;
        b.FlatAppearance.BorderColor = dark ? Color.FromArgb(70, 70, 76) : Color.FromArgb(205, 205, 212);
        b.BackColor = primary ? Color.FromArgb(10, 132, 255) : (dark ? Color.FromArgb(44, 44, 48) : Color.White);
        b.ForeColor = primary ? Color.White : (dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31));
        b.Font = new Font("Segoe UI Semibold", 9.5f);
        b.Cursor = Cursors.Hand;
        b.SetBounds(x, y, w, 34);
        Controls.Add(b);
        return b;
    }

    // First install: let the user pick where Jarvis goes.
    void AskFolder()
    {
        choosing = true;
        Set("Куда установить?", Program.InstallDir, -1);
        SetHeight(266);
        chkDesktop = new CheckBox();
        chkDesktop.Text = "Создать ярлык на рабочем столе";
        chkDesktop.Checked = true;
        chkDesktop.AutoSize = true;
        chkDesktop.Font = new Font("Segoe UI", 9.5f);
        chkDesktop.ForeColor = dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31);
        chkDesktop.BackColor = Color.Transparent;
        chkDesktop.Cursor = Cursors.Hand;
        chkDesktop.Location = new Point(28, 172);
        Controls.Add(chkDesktop);
        btnChange = MakeButton("Изменить папку…", false, 28, 160, 212);
        btnInstall = MakeButton("Установить", true, 252, 160, 212);
        btnChange.Click += delegate
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "Выбери папку. Джарвис будет установлен в подпапку «Jarvis».";
                dlg.ShowNewFolderButton = true;
                dlg.SelectedPath = Path.GetDirectoryName(Program.InstallDir);
                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                {
                    try
                    {
                        string dir = Program.NormalizeDir(dlg.SelectedPath);
                        if (Path.GetPathRoot(dir).TrimEnd('\\') == dir.TrimEnd('\\')) throw new Exception("Нельзя ставить в корень диска");
                        Program.InstallDir = dir;
                        Set("Куда установить?", dir, -1);
                        Invalidate();
                    }
                    catch (Exception ex) { MessageBox.Show(this, ex.Message, Program.DisplayName); }
                }
            }
        };
        btnInstall.Click += delegate
        {
            Program.InstallDir = Program.InstallDir; // remember the choice
            Program.DesktopShortcut = chkDesktop.Checked;
            Controls.Remove(btnChange); Controls.Remove(btnInstall); Controls.Remove(chkDesktop);
            SetHeight(230);
            choosing = false;
            StartWork();
        };
        AcceptButton = btnInstall;
    }

    static bool IsDarkTheme()
    {
        try
        {
            object v = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1);
            return v is int && (int)v == 0;
        }
        catch { return false; }
    }

    static GraphicsPath RoundRect(Rectangle r, int radius)
    {
        GraphicsPath p = new GraphicsPath();
        int d = radius * 2;
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    void Set(string s, string d, double p)
    {
        status = s; detail = d; progress = p;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        Color fg = dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31);
        Color dim = dark ? Color.FromArgb(150, 150, 160) : Color.FromArgb(110, 110, 118);
        Color track = dark ? Color.FromArgb(58, 58, 62) : Color.FromArgb(222, 222, 228);
        Color accent = failed ? Color.FromArgb(255, 69, 58) : Color.FromArgb(10, 132, 255);

        if (logo != null) g.DrawImage(logo, 28, 30, 56, 56);
        using (Font f = new Font("Segoe UI Semibold", 17f))
        using (Brush b = new SolidBrush(fg)) g.DrawString(Program.DisplayName, f, b, 96, 34);
        using (Font f = new Font("Segoe UI", 9.5f))
        using (Brush b = new SolidBrush(dim)) g.DrawString("голосовой ИИ-ассистент • установщик", f, b, 98, 66);

        // close glyph
        using (Pen pen = new Pen(dim, 1.6f))
        {
            g.DrawLine(pen, closeRect.X + 6, closeRect.Y + 6, closeRect.Right - 6, closeRect.Bottom - 6);
            g.DrawLine(pen, closeRect.Right - 6, closeRect.Y + 6, closeRect.X + 6, closeRect.Bottom - 6);
        }

        using (Font f = new Font("Segoe UI Semibold", 11f))
        using (Brush b = new SolidBrush(fg)) g.DrawString(status, f, b, 28, 118);
        using (Font f = new Font("Segoe UI", 9f))
        using (Brush b = new SolidBrush(dim)) g.DrawString(detail, f, b, new RectangleF(28, 142, 390, 20));

        if (choosing) return;
        Rectangle bar = new Rectangle(28, 176, 384, 8);
        using (GraphicsPath tp = RoundRect(bar, 4))
        using (Brush tb = new SolidBrush(track)) g.FillPath(tb, tp);
        if (done || failed) progress = 1;
        if (progress >= 0)
        {
            int w = Math.Max(8, (int)(bar.Width * Math.Min(1, progress)));
            using (GraphicsPath pp = RoundRect(new Rectangle(bar.X, bar.Y, w, bar.Height), 4))
            using (LinearGradientBrush pb = new LinearGradientBrush(bar, accent, failed ? accent : Color.FromArgb(191, 90, 242), 0f))
                g.FillPath(pb, pp);
        }
        else
        {
            double t = (spin / 360.0);
            int w = 110;
            int x = bar.X + (int)((bar.Width + w) * t) - w;
            Rectangle seg = Rectangle.Intersect(bar, new Rectangle(x, bar.Y, w, bar.Height));
            if (seg.Width > 2)
                using (GraphicsPath pp = RoundRect(seg, 4))
                using (Brush pb = new SolidBrush(accent)) g.FillPath(pb, pp);
        }
    }

    void Ui(Action a)
    {
        try { if (IsHandleCreated) BeginInvoke(a); } catch { }
    }

    void Work()
    {
        try
        {
            if (waitPid > 0)
            {
                Set("Закрываю Джарвиса…", "", -1);
                try { Process.GetProcessById(waitPid).WaitForExit(10000); } catch { }
            }
            if (uninstall) { Uninstall(); return; }
            InstallOrLaunch();
        }
        catch (Exception ex)
        {
            failed = true;
            ExitCode = 1;
            Set("Не получилось", ex.Message, 1);
            // A failed update must not leave the user without Jarvis: start the version that is still there.
            string exe = Path.Combine(Program.InstallDir, Program.ExeName);
            if (update && File.Exists(exe)) { try { Process.Start(new ProcessStartInfo(exe) { WorkingDirectory = Program.InstallDir, UseShellExecute = true }); } catch { } }
            Ui(delegate { if (silent) Close(); });
        }
    }

    string Installed()
    {
        try { return File.ReadAllText(Path.Combine(Program.InstallDir, "version.txt")).Trim(); } catch { return ""; }
    }

    void InstallOrLaunch()
    {
        if (Program.IsForeign(Program.InstallDir)) Program.InstallDir = Program.NormalizeDir(Program.InstallDir);
        string appExe = Path.Combine(Program.InstallDir, Program.ExeName);
        string current = Installed();
        Set("Проверяю последнюю версию…", "github.com/" + Program.Repo, -1);

        string tag = null, url = null;
        long size = 0;
        try
        {
            FetchLatest(out tag, out url, out size);
        }
        catch (Exception ex)
        {
            if (File.Exists(appExe)) { Launch(appExe, "Нет связи с GitHub — запускаю установленную версию"); return; }
            throw new Exception("Не удалось связаться с GitHub: " + ex.Message);
        }

        if (File.Exists(appExe) && current == tag)
        {
            CopySelf();
            RemoveOldClaudeIsland();
            Shortcuts(appExe, false); // keep the Start menu entry fresh; never re-add a deleted desktop icon
            RegisterUninstall(tag);
            Launch(appExe, "Установлена последняя версия " + tag);
            return;
        }

        string zip = Path.Combine(Path.GetTempPath(), "Jarvis-" + tag + ".zip");
        for (int attempt = 1; ; attempt++)
        {
            try
            {
                Download(url, zip, size, tag);
                long got = new FileInfo(zip).Length;
                if (size > 0 && got != size) throw new IOException("скачано " + got + " из " + size + " байт");
                using (ZipArchive test = ZipFile.OpenRead(zip)) { if (test.Entries.Count == 0) throw new IOException("пустой архив"); }
                break;
            }
            catch (Exception ex)
            {
                try { File.Delete(zip); } catch { }
                if (attempt >= 3) throw new Exception("Не удалось скачать обновление: " + ex.Message);
                Set("Связь оборвалась, пробую ещё раз…", ex.Message, -1);
                Thread.Sleep(2000);
            }
        }

        Set("Устанавливаю…", Program.InstallDir, -1);
        KillRunning();
        string staging = Program.InstallDir + ".new";
        if (Directory.Exists(staging)) Directory.Delete(staging, true);
        ZipFile.ExtractToDirectory(zip, staging);
        // If the zip has a single top folder, use its contents.
        string root = staging;
        string[] dirs = Directory.GetDirectories(staging);
        if (Directory.GetFiles(staging).Length == 0 && dirs.Length == 1) root = dirs[0];

        string old = Program.InstallDir + ".old";
        if (Directory.Exists(old)) TryDelete(old);
        if (Directory.Exists(Program.InstallDir))
        {
            for (int i = 0; ; i++)
            {
                try { Directory.Move(Program.InstallDir, old); break; }
                catch { if (i > 20) throw; KillRunning(); Thread.Sleep(500); }
            }
        }
        Directory.CreateDirectory(Path.GetDirectoryName(Program.InstallDir));
        for (int i = 0; ; i++)
        {
            try { Directory.Move(root, Program.InstallDir); break; }
            catch
            {
                // An antivirus may be reading the new files. If it never lets go, put the old version back.
                if (i > 20)
                {
                    try { if (Directory.Exists(old) && !Directory.Exists(Program.InstallDir)) Directory.Move(old, Program.InstallDir); } catch { }
                    throw;
                }
                Thread.Sleep(500);
            }
        }
        if (root != staging) TryDelete(staging);
        TryDelete(old);
        try { File.Delete(zip); } catch { }

        File.WriteAllText(Path.Combine(Program.InstallDir, "version.txt"), tag);
        CopySelf();
        Shortcuts(appExe, string.IsNullOrEmpty(current)); // an update must not bring back a desktop icon the user deleted
        RegisterUninstall(tag);
        RemoveOldClaudeIsland();
        Launch(appExe, (string.IsNullOrEmpty(current) ? "Установлено: " : "Обновлено до ") + tag);
    }

    void FetchLatest(out string tag, out string url, out long size)
    {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://api.github.com/repos/" + Program.Repo + "/releases/latest");
        req.UserAgent = "Jarvis-Setup";
        req.Accept = "application/vnd.github+json";
        req.Timeout = 20000;
        string json;
        using (WebResponse res = req.GetResponse())
        using (StreamReader r = new StreamReader(res.GetResponseStream())) json = r.ReadToEnd();
        JavaScriptSerializer js = new JavaScriptSerializer();
        js.MaxJsonLength = int.MaxValue;
        Dictionary<string, object> rel = js.Deserialize<Dictionary<string, object>>(json);
        tag = (string)rel["tag_name"];
        url = null; size = 0;
        foreach (object o in (ArrayList)rel["assets"])
        {
            Dictionary<string, object> asset = (Dictionary<string, object>)o;
            string name = (string)asset["name"];
            if (name.EndsWith(Program.AssetSuffix, StringComparison.OrdinalIgnoreCase))
            {
                url = (string)asset["browser_download_url"];
                size = Convert.ToInt64(asset["size"]);
                break;
            }
        }
        if (url == null) throw new Exception("В релизе " + tag + " нет файла *" + Program.AssetSuffix);
    }

    void Download(string url, string dest, long expected, string tag)
    {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
        req.UserAgent = "Jarvis-Setup";
        req.Timeout = 30000;
        req.ReadWriteTimeout = 60000;
        using (WebResponse res = req.GetResponse())
        using (Stream s = res.GetResponseStream())
        using (FileStream f = File.Create(dest))
        {
            long total = res.ContentLength > 0 ? res.ContentLength : expected;
            byte[] buf = new byte[81920];
            long got = 0;
            int n;
            Stopwatch sw = Stopwatch.StartNew();
            while ((n = s.Read(buf, 0, buf.Length)) > 0)
            {
                f.Write(buf, 0, n);
                got += n;
                double sec = Math.Max(0.5, sw.Elapsed.TotalSeconds);
                string speed = (got / 1048576.0 / sec).ToString("0.0") + " МБ/с";
                string text = (got / 1048576.0).ToString("0.0") + " из " + (total / 1048576.0).ToString("0.0") + " МБ • " + speed;
                Set("Скачиваю Джарвиса " + tag + "…", text, total > 0 ? (double)got / total : -1);
            }
        }
    }

    // v1 was called "Claude Island": stop it and remove its files, shortcuts and uninstall entry.
    void RemoveOldClaudeIsland()
    {
        try
        {
            string oldDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Program.OldAppName);
            foreach (Process p in Process.GetProcessesByName("ClaudeIsland"))
            {
                try { if (Program.IsUnder(p.MainModule.FileName, oldDir)) { p.Kill(); p.WaitForExit(5000); } } catch { }
            }
            if (Directory.Exists(oldDir) && File.Exists(Path.Combine(oldDir, "ClaudeIsland.exe")))
            {
                // A just-killed process can keep its exe locked for a moment.
                for (int i = 0; i < 20 && Directory.Exists(oldDir); i++) { TryDelete(oldDir); if (Directory.Exists(oldDir)) Thread.Sleep(500); }
            }
            TryDelete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Program.OldAppName));
            try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.OldAppName + ".lnk")); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\ClaudeIsland", false); } catch { }
            using (RegistryKey run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
            {
                if (run != null)
                    foreach (string n in run.GetValueNames())
                        if (Regex.IsMatch(n, "claude.?island", RegexOptions.IgnoreCase)) run.DeleteValue(n, false);
            }
        }
        catch { }
    }

    void KillRunning()
    {
        // The helpers too: a voice or model process left behind keeps files locked and memory busy.
        string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), Program.AppName);
        foreach (string name in new string[] { Path.GetFileNameWithoutExtension(Program.ExeName), "piper", "wininput", "whisper-server", "llama-server" })
            foreach (Process p in Process.GetProcessesByName(name))
            {
                try
                {
                    string file = p.MainModule.FileName;
                    if (Program.IsUnder(file, Program.InstallDir) || Program.IsUnder(file, data)) { p.Kill(); p.WaitForExit(5000); }
                }
                catch { }
            }
    }

    static void TryDelete(string dir)
    {
        try { Directory.Delete(dir, true); } catch { }
    }

    void CopySelf()
    {
        try
        {
            string self = Assembly.GetExecutingAssembly().Location;
            string dst = Path.Combine(Program.InstallDir, Program.SetupName);
            if (!string.Equals(Path.GetFullPath(self), Path.GetFullPath(dst), StringComparison.OrdinalIgnoreCase))
                File.Copy(self, dst, true);
        }
        catch { }
    }

    static void CreateShortcut(string lnk, string target, string args, string desc)
    {
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(t);
        object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
        Type st = sc.GetType();
        st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { target });
        st.InvokeMember("Arguments", BindingFlags.SetProperty, null, sc, new object[] { args });
        st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { Path.GetDirectoryName(target) });
        st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { desc });
        st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { target + ",0" });
        st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
    }

    // Pre-2.0.1 Start menu folder (Programs\Jarvis\Jarvis.lnk); now a single "Джарвис" entry at the top level.
    static string StartMenuDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Program.AppName); }
    }

    static string StartMenuLink
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Program.DisplayName + ".lnk"); }
    }

    static string DesktopLink
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.DisplayName + ".lnk"); }
    }

    void Shortcuts(string appExe, bool desktop = true)
    {
        const string desc = "Джарвис — голосовой ИИ-ассистент";
        try { TryDelete(StartMenuDir); } catch { }
        try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.AppName + ".lnk")); } catch { }
        try { AppLink.Create(StartMenuLink, appExe, desc, Program.AppUserModelId); }
        catch { try { CreateShortcut(StartMenuLink, appExe, "", desc); } catch { } }
        if (!Program.DesktopShortcut) { try { File.Delete(DesktopLink); } catch { } return; }
        if (!desktop && File.Exists(DesktopLink)) desktop = true; // refresh an existing one
        if (!desktop) return;
        try { AppLink.Create(DesktopLink, appExe, desc, Program.AppUserModelId); }
        catch { try { CreateShortcut(DesktopLink, appExe, "", desc); } catch { } }
    }

    static long DirSizeKb(string dir)
    {
        long total = 0;
        try { foreach (string f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories)) total += new FileInfo(f).Length; } catch { }
        return total / 1024;
    }

    // Shows up in Settings → Apps (uninstall, version, size), in Win+R / Start search as "jarvis".
    void RegisterUninstall(string tag)
    {
        string appExe = Path.Combine(Program.InstallDir, Program.ExeName);
        try
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(Program.UninstallKey))
            {
                string setup = Path.Combine(Program.InstallDir, Program.SetupName);
                k.SetValue("DisplayName", Program.DisplayName + " (Jarvis)");
                k.SetValue("DisplayVersion", tag.TrimStart('v'));
                k.SetValue("Publisher", "KIRILLTAN");
                k.SetValue("DisplayIcon", appExe + ",0");
                k.SetValue("InstallLocation", Program.InstallDir);
                k.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"));
                k.SetValue("EstimatedSize", (int)Math.Min(int.MaxValue, DirSizeKb(Program.InstallDir)), RegistryValueKind.DWord);
                k.SetValue("Comments", "Голосовой ИИ-ассистент в стиле Dynamic Island");
                k.SetValue("UninstallString", "\"" + setup + "\" --uninstall");
                k.SetValue("QuietUninstallString", "\"" + setup + "\" --uninstall --silent");
                k.SetValue("URLInfoAbout", "https://github.com/" + Program.Repo);
                k.SetValue("HelpLink", "https://github.com/" + Program.Repo);
                k.SetValue("URLUpdateInfo", "https://github.com/" + Program.Repo + "/releases");
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }
        catch { }
        try
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(Program.AppPathsKey))
            {
                k.SetValue("", appExe);
                k.SetValue("Path", Program.InstallDir);
            }
        }
        catch { }
    }

    void Launch(string appExe, string msg)
    {
        Set("Запускаю Джарвиса", msg, 1);
        done = true;
        Process.Start(new ProcessStartInfo(appExe) { WorkingDirectory = Program.InstallDir, UseShellExecute = true });
        Thread.Sleep(silent ? 0 : 1400);
        Ui(delegate { Close(); });
    }

    void Uninstall()
    {
        if (!silent) Ui(delegate { Opacity = 1; });
        bool ok = silent; // the quiet uninstall must not ask
        if (!silent) Invoke((Action)delegate
        {
            ok = MessageBox.Show(this, "Удалить Джарвиса? Настройки и память останутся в папке AppData.", Program.DisplayName,
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
        });
        if (!ok) { Ui(delegate { Close(); }); return; }
        Set("Удаляю…", Program.InstallDir, -1);
        KillRunning();
        if (!Program.IsForeign(Program.InstallDir)) TryDelete(Program.InstallDir);
        TryDelete(StartMenuDir);
        try { File.Delete(StartMenuLink); } catch { }
        try { File.Delete(DesktopLink); } catch { }
        try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.AppName + ".lnk")); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(Program.AppPathsKey, false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(Program.UninstallKey, false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(Program.RegKey, false); } catch { }
        try
        {
            using (RegistryKey run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
            {
                if (run != null)
                    foreach (string n in run.GetValueNames())
                        if (Regex.IsMatch(n, "^(jarvis|claude.?island)", RegexOptions.IgnoreCase)) run.DeleteValue(n, false);
            }
        }
        catch { }
        done = true;
        Set("Джарвис удалён", "Спасибо, что попробовал!", 1);
        Thread.Sleep(1600);
        Ui(delegate { Close(); });
    }
}

// Shortcut with System.AppUserModel.ID, so Windows treats it as the app's own Start menu entry
// (taskbar grouping, pinning and notifications are attributed to "Джарвис").
static class AppLink
{
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class CShellLink { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder f, int cch, IntPtr fd, uint flags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder s, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string s);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder s, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string s);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder s, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string s);
        void GetHotkey(out short k);
        void SetHotkey(short k);
        void GetShowCmd(out int c);
        void SetShowCmd(int c);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder s, int cch, out int i);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string s, int i);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string s, uint r);
        void Resolve(IntPtr hwnd, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string s);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct PropertyKey { public Guid fmtid; public uint pid; }

    [StructLayout(LayoutKind.Explicit)]
    struct PropVariant
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr p;
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    interface IPropertyStore
    {
        void GetCount(out uint c);
        void GetAt(uint i, out PropertyKey k);
        void GetValue(ref PropertyKey k, out PropVariant v);
        void SetValue(ref PropertyKey k, ref PropVariant v);
        void Commit();
    }

    public static void Create(string lnk, string target, string desc, string appId)
    {
        IShellLinkW link = (IShellLinkW)new CShellLink();
        link.SetPath(target);
        link.SetWorkingDirectory(Path.GetDirectoryName(target));
        link.SetDescription(desc);
        link.SetIconLocation(target, 0);
        IPropertyStore store = (IPropertyStore)link;
        PropertyKey key = new PropertyKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
        PropVariant v = new PropVariant { vt = 31 /* VT_LPWSTR */, p = Marshal.StringToCoTaskMemUni(appId) };
        try { store.SetValue(ref key, ref v); store.Commit(); }
        finally { Marshal.FreeCoTaskMem(v.p); }
        ((System.Runtime.InteropServices.ComTypes.IPersistFile)link).Save(lnk, true);
        Marshal.ReleaseComObject(link);
    }
}
