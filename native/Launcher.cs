// Claude Island installer / launcher / updater.
// One small exe: downloads the latest release from GitHub, installs it to
// %LOCALAPPDATA%\Programs\Claude Island, creates shortcuts and starts the app.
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
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Claude Island Setup")]
[assembly: AssemblyProduct("Claude Island")]
[assembly: AssemblyDescription("Installs and updates Claude Island from GitHub")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

static class Program
{
    public const string Repo = "KIRILLTAN/claude-island";
    public const string AppName = "Claude Island";
    public const string ExeName = "ClaudeIsland.exe";
    public const string SetupName = "ClaudeIslandSetup.exe";
    public const string AssetSuffix = "-win-x64.zip";

    public static string InstallDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", AppName); }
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
            string tmp = Path.Combine(Path.GetTempPath(), "ClaudeIslandSetup-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".exe");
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
        Text = "Claude Island Setup";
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
            if (closeRect.Contains(e.Location)) { if (done || failed) Close(); else if (MessageBox.Show(this, "Прервать установку?", "Claude Island", MessageBoxButtons.YesNo) == DialogResult.Yes) Environment.Exit(1); return; }
            dragFrom = e.Location;
        };
        MouseMove += delegate (object s, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left) Location = new Point(Location.X + e.X - dragFrom.X, Location.Y + e.Y - dragFrom.Y);
            Cursor = closeRect.Contains(e.Location) ? Cursors.Hand : Cursors.Default;
        };
        Shown += delegate { new Thread(Work) { IsBackground = true }.Start(); };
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
        using (Brush b = new SolidBrush(fg)) g.DrawString("Claude Island", f, b, 96, 34);
        using (Font f = new Font("Segoe UI", 9.5f))
        using (Brush b = new SolidBrush(dim)) g.DrawString("ИИ-ассистент в островке • установщик", f, b, 98, 66);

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
                Set("Закрываю Claude Island…", "", -1);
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
            Ui(delegate { if (silent) Close(); });
        }
    }

    string Installed()
    {
        try { return File.ReadAllText(Path.Combine(Program.InstallDir, "version.txt")).Trim(); } catch { return ""; }
    }

    void InstallOrLaunch()
    {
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
            Launch(appExe, "Установлена последняя версия " + tag);
            return;
        }

        string zip = Path.Combine(Path.GetTempPath(), "ClaudeIsland-" + tag + ".zip");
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
        Directory.Move(root, Program.InstallDir);
        if (root != staging) TryDelete(staging);
        TryDelete(old);
        try { File.Delete(zip); } catch { }

        File.WriteAllText(Path.Combine(Program.InstallDir, "version.txt"), tag);
        CopySelf();
        Shortcuts(appExe);
        RegisterUninstall(tag);
        Launch(appExe, (string.IsNullOrEmpty(current) ? "Установлено: " : "Обновлено до ") + tag);
    }

    void FetchLatest(out string tag, out string url, out long size)
    {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://api.github.com/repos/" + Program.Repo + "/releases/latest");
        req.UserAgent = "ClaudeIsland-Setup";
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
        req.UserAgent = "ClaudeIsland-Setup";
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
                Set("Скачиваю Claude Island " + tag + "…", text, total > 0 ? (double)got / total : -1);
            }
        }
    }

    void KillRunning()
    {
        foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(Program.ExeName)))
        {
            try
            {
                if (Program.IsUnder(p.MainModule.FileName, Program.InstallDir)) { p.Kill(); p.WaitForExit(5000); }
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

    static string StartMenuDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Program.AppName); }
    }

    void Shortcuts(string appExe)
    {
        try
        {
            Directory.CreateDirectory(StartMenuDir);
            CreateShortcut(Path.Combine(StartMenuDir, Program.AppName + ".lnk"), appExe, "", "ИИ-ассистент Claude в островке");
            CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.AppName + ".lnk"), appExe, "", "ИИ-ассистент Claude в островке");
        }
        catch { }
    }

    void RegisterUninstall(string tag)
    {
        try
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\ClaudeIsland"))
            {
                string setup = Path.Combine(Program.InstallDir, Program.SetupName);
                k.SetValue("DisplayName", Program.AppName);
                k.SetValue("DisplayVersion", tag.TrimStart('v'));
                k.SetValue("Publisher", "KIRILLTAN");
                k.SetValue("DisplayIcon", Path.Combine(Program.InstallDir, Program.ExeName));
                k.SetValue("InstallLocation", Program.InstallDir);
                k.SetValue("UninstallString", "\"" + setup + "\" --uninstall");
                k.SetValue("URLInfoAbout", "https://github.com/" + Program.Repo);
                k.SetValue("NoModify", 1);
                k.SetValue("NoRepair", 1);
            }
        }
        catch { }
    }

    void Launch(string appExe, string msg)
    {
        Set("Запускаю Claude Island", msg, 1);
        done = true;
        Process.Start(new ProcessStartInfo(appExe) { WorkingDirectory = Program.InstallDir, UseShellExecute = true });
        Thread.Sleep(silent ? 0 : 1400);
        Ui(delegate { Close(); });
    }

    void Uninstall()
    {
        Ui(delegate { Opacity = 1; });
        bool ok = false;
        Invoke((Action)delegate
        {
            ok = MessageBox.Show(this, "Удалить Claude Island? Настройки и память останутся в папке AppData.", "Claude Island",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
        });
        if (!ok) { Ui(delegate { Close(); }); return; }
        Set("Удаляю…", Program.InstallDir, -1);
        KillRunning();
        TryDelete(Program.InstallDir);
        TryDelete(StartMenuDir);
        try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.AppName + ".lnk")); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\ClaudeIsland", false); } catch { }
        try
        {
            using (RegistryKey run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
            {
                if (run != null)
                    foreach (string n in run.GetValueNames())
                        if (Regex.IsMatch(n, "claude.?island", RegexOptions.IgnoreCase)) run.DeleteValue(n, false);
            }
        }
        catch { }
        done = true;
        Set("Claude Island удалён", "Спасибо, что попробовал!", 1);
        Thread.Sleep(1600);
        Ui(delegate { Close(); });
    }
}
