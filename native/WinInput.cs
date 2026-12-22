// Jarvis native helper: keyboard / mouse / window control for Windows.
// Compiled with the .NET Framework csc.exe (C# 5), no dependencies.
// Usage:
//   wininput key <combo> [holdMs]        e.g. key ctrl+shift+esc | key w 1500
//   wininput seq <combo> <combo> ...     press several combos one after another
//   wininput type <text>                 type unicode text
//   wininput click <x> <y> [left|right|middle] [double]   physical pixels
//   wininput move <x> <y>
//   wininput scroll <clicks>             positive = up
//   wininput active                      JSON of the foreground window
//   wininput windows                     JSON list of visible windows
//   wininput focus <title-or-process substring>
//   wininput uia [max]                   JSON: what is on screen in the foreground window (buttons, menus, text)
//   wininput uiaclick <name>             press the element whose name matches best (Invoke / Select / Toggle / click)
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

static class WinInput
{
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public InputUnion U; }

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4, KEYEVENTF_SCANCODE = 0x8;
    const uint MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4, MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10,
               MOUSEEVENTF_MIDDLEDOWN = 0x20, MOUSEEVENTF_MIDDLEUP = 0x40, MOUSEEVENTF_WHEEL = 0x800;

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

    static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
    {
        {"ctrl",0x11},{"control",0x11},{"shift",0x10},{"alt",0x12},{"win",0x5B},{"lwin",0x5B},
        {"enter",0x0D},{"return",0x0D},{"esc",0x1B},{"escape",0x1B},{"tab",0x09},{"space",0x20},
        {"backspace",0x08},{"delete",0x2E},{"del",0x2E},{"insert",0x2D},{"home",0x24},{"end",0x23},
        {"pageup",0x21},{"pagedown",0x22},{"up",0x26},{"down",0x28},{"left",0x25},{"right",0x27},
        {"capslock",0x14},{"printscreen",0x2C},{"pause",0x13},{"menu",0x5D},
        {"volumeup",0xAF},{"volumedown",0xAE},{"volumemute",0xAD},{"mute",0xAD},
        {"playpause",0xB3},{"nexttrack",0xB0},{"prevtrack",0xB1},{"stop",0xB2},
        {"f1",0x70},{"f2",0x71},{"f3",0x72},{"f4",0x73},{"f5",0x74},{"f6",0x75},{"f7",0x76},{"f8",0x77},
        {"f9",0x78},{"f10",0x79},{"f11",0x7A},{"f12",0x7B},
        {"num0",0x60},{"num1",0x61},{"num2",0x62},{"num3",0x63},{"num4",0x64},{"num5",0x65},{"num6",0x66},
        {"num7",0x67},{"num8",0x68},{"num9",0x69},
        {"-",0xBD},{"=",0xBB},{"[",0xDB},{"]",0xDD},{";",0xBA},{"'",0xDE},{",",0xBC},{".",0xBE},{"/",0xBF},
        {"\\",0xDC},{"`",0xC0},{"tilde",0xC0},{"minus",0xBD},{"plus",0xBB}
    };
    static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x2D,0x2E,0x24,0x23,0x21,0x22,0x26,0x28,0x25,0x27,0x5B,0x5D,0x2C };
    static readonly HashSet<ushort> MediaKeys = new HashSet<ushort> { 0xAF,0xAE,0xAD,0xB3,0xB0,0xB1,0xB2 };

    static ushort Vk(string name)
    {
        ushort vk;
        if (Keys.TryGetValue(name, out vk)) return vk;
        if (name.Length == 1)
        {
            char c = char.ToUpperInvariant(name[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
        }
        throw new ArgumentException("Unknown key: " + name);
    }

    static INPUT KeyInput(ushort vk, bool up)
    {
        INPUT i = new INPUT();
        i.type = INPUT_KEYBOARD;
        if (MediaKeys.Contains(vk))
        {
            i.U.ki.wVk = vk;
            i.U.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
            return i;
        }
        // Scan codes work in DirectInput / raw-input games where virtual keys are ignored.
        ushort scan = (ushort)MapVirtualKey(vk, 0);
        uint flags = KEYEVENTF_SCANCODE;
        if (Extended.Contains(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
        if (up) flags |= KEYEVENTF_KEYUP;
        i.U.ki.wScan = scan;
        i.U.ki.dwFlags = flags;
        return i;
    }

    static void Send(params INPUT[] inputs)
    {
        SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    static void PressCombo(string combo, int holdMs)
    {
        string[] parts = combo.Split('+');
        List<ushort> vks = new List<ushort>();
        foreach (string p in parts)
        {
            string k = p.Trim();
            if (k.Length == 0) k = "+";
            vks.Add(k == "+" ? (ushort)0xBB : Vk(k));
        }
        foreach (ushort vk in vks) { Send(KeyInput(vk, false)); Thread.Sleep(15); }
        Thread.Sleep(Math.Max(30, holdMs));
        for (int j = vks.Count - 1; j >= 0; j--) { Send(KeyInput(vks[j], true)); Thread.Sleep(15); }
    }

    static void TypeText(string text)
    {
        foreach (char ch in text)
        {
            if (ch == '\r') continue;
            if (ch == '\n') { PressCombo("enter", 20); continue; }
            INPUT d = new INPUT(); d.type = INPUT_KEYBOARD; d.U.ki.wScan = ch; d.U.ki.dwFlags = KEYEVENTF_UNICODE;
            INPUT u = new INPUT(); u.type = INPUT_KEYBOARD; u.U.ki.wScan = ch; u.U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            Send(d, u);
            Thread.Sleep(8);
        }
    }

    static void Mouse(uint flags, uint data)
    {
        INPUT i = new INPUT(); i.type = INPUT_MOUSE; i.U.mi.dwFlags = flags; i.U.mi.mouseData = data;
        Send(i);
    }

    static void Click(int x, int y, string button, bool dbl)
    {
        SetCursorPos(x, y);
        Thread.Sleep(40);
        uint down = MOUSEEVENTF_LEFTDOWN, up = MOUSEEVENTF_LEFTUP;
        if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        int times = dbl ? 2 : 1;
        for (int t = 0; t < times; t++) { Mouse(down, 0); Thread.Sleep(40); Mouse(up, 0); Thread.Sleep(60); }
    }

    static string Esc(string s)
    {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder();
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') { sb.Append('\\'); sb.Append(c); }
            else if (c < 32) sb.Append(' ');
            else sb.Append(c);
        }
        return sb.ToString();
    }

    static string WinJson(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(512);
        GetWindowText(h, sb, 512);
        uint pid; GetWindowThreadProcessId(h, out pid);
        string proc = "";
        try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
        return "{\"title\":\"" + Esc(sb.ToString()) + "\",\"process\":\"" + Esc(proc) + "\",\"pid\":" + pid + "}";
    }

    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
    static List<IntPtr> VisibleWindows()
    {
        List<IntPtr> list = new List<IntPtr>();
        EnumWindows(delegate (IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            int cloaked = 0; // sleeping Store apps and windows of other desktops are "visible" but not on screen
            try { if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; } catch { }
            StringBuilder sb = new StringBuilder(256);
            if (GetWindowText(h, sb, 256) > 0) list.Add(h);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);

    static void ForceForeground(IntPtr h)
    {
        if (IsIconic(h)) ShowWindow(h, 9);
        keybd_event(0x12, 0, 0, UIntPtr.Zero); // ALT tap lets SetForegroundWindow succeed
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        // Flip TOPMOST on and off: puts the window above everything without pinning it there.
        const uint NOMOVE_NOSIZE_SHOW = 0x0002 | 0x0001 | 0x0040;
        SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, NOMOVE_NOSIZE_SHOW);
        SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, NOMOVE_NOSIZE_SHOW);
        BringWindowToTop(h);
        SetForegroundWindow(h);
    }

    // ── system volume (Core Audio) ──────────────────────────────
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    interface IMMDevice
    {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
    interface IAudioEndpointVolume
    {
        int RegisterControlChangeNotify(IntPtr notify);
        int UnregisterControlChangeNotify(IntPtr notify);
        int GetChannelCount(out uint count);
        int SetMasterVolumeLevel(float levelDb, ref Guid ctx);
        int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
        int GetMasterVolumeLevel(out float levelDb);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(uint channel, float levelDb, ref Guid ctx);
        int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid ctx);
        int GetChannelVolumeLevel(uint channel, out float levelDb);
        int GetChannelVolumeLevelScalar(uint channel, out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    static IAudioEndpointVolume Endpoint()
    {
        IMMDeviceEnumerator en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        IMMDevice dev;
        Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
        Guid iid = typeof(IAudioEndpointVolume).GUID;
        object o;
        Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out o));
        return (IAudioEndpointVolume)o;
    }

    // volume get | volume set <0-100> | volume add <-100..100> | volume mute on|off|toggle
    static int Volume(string[] args)
    {
        IAudioEndpointVolume v = Endpoint();
        Guid ctx = Guid.Empty;
        float level; bool mute;
        v.GetMasterVolumeLevelScalar(out level);
        v.GetMute(out mute);
        string op = args.Length > 1 ? args[1].ToLowerInvariant() : "get";
        if (op == "set" || op == "add")
        {
            float n = float.Parse(args[2], System.Globalization.CultureInfo.InvariantCulture) / 100f;
            float target = op == "set" ? n : level + n;
            target = Math.Max(0f, Math.Min(1f, target));
            v.SetMasterVolumeLevelScalar(target, ref ctx);
            if (mute && target > 0) v.SetMute(false, ref ctx);
        }
        else if (op == "mute")
        {
            string m = args.Length > 2 ? args[2].ToLowerInvariant() : "toggle";
            v.SetMute(m == "on" || (m == "toggle" && !mute), ref ctx);
        }
        v.GetMasterVolumeLevelScalar(out level);
        v.GetMute(out mute);
        Console.WriteLine("{\"volume\":" + (int)Math.Round(level * 100) + ",\"muted\":" + (mute ? "true" : "false") + "}");
        return 0;
    }

    static bool IsOurs(IntPtr h)
    {
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (pid == (uint)Process.GetCurrentProcess().Id) return true;
        try
        {
            string n = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
            return n == "jarvis" || n == "electron" || n == "textinputhost" || n == "shellexperiencehost" || n == "searchhost" || n == "startmenuexperiencehost";
        }
        catch { return true; }
    }

    // Is this a window of the program we look for? By exact title or process name; loose: anywhere in the title.
    static bool Matches(IntPtr h, string[] alts, bool loose)
    {
        StringBuilder sb = new StringBuilder(256);
        GetWindowText(h, sb, 256);
        string title = sb.ToString().Trim().ToLowerInvariant();
        string json = WinJson(h).ToLowerInvariant();
        string proc = "";
        uint pid; GetWindowThreadProcessId(h, out pid);
        try { proc = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch { }
        foreach (string q in alts)
        {
            if (q.Length == 0) continue;
            if (title == q || (q.Length >= 3 && proc.StartsWith(q))) return true;
            if (q[0] == '"' && json.Contains(q)) return true; // '"process":"chrome'
            if (loose && json.Contains(q)) return true;
        }
        return false;
    }

    static IntPtr FindExisting(string[] alts, bool loose)
    {
        foreach (IntPtr h in VisibleWindows()) // top of the Z-order first
            if (!IsOurs(h) && Matches(h, alts, loose)) return h;
        return IntPtr.Zero;
    }

    // Brings the launched program to the front. If it was already open, its window comes up at once;
    // otherwise waits for the new window. Late windows (a slow start) are raised only if they are the program's own.
    static int RaiseNew(int timeoutMs, string query)
    {
        HashSet<IntPtr> before = new HashSet<IntPtr>(VisibleWindows());
        string[] alts = (query ?? "").ToLowerInvariant().Split('|'); // "chrome|msedge|firefox"
        bool hasQuery = alts.Length > 0 && alts[0].Length > 0;
        IntPtr open = hasQuery ? FindExisting(alts, false) : IntPtr.Zero;
        Console.WriteLine("ready");
        Console.Out.Flush();
        Stopwatch sw = Stopwatch.StartNew();
        bool raised = false;
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            Thread.Sleep(100);
            if (open != IntPtr.Zero && !raised && sw.ElapsedMilliseconds > 300)
            {
                ForceForeground(open);
                raised = true;
                Console.WriteLine(WinJson(open));
                Console.Out.Flush();
            }
            if (raised && sw.ElapsedMilliseconds > 4000) return 0; // it may still open one more window of its own
            foreach (IntPtr h in VisibleWindows())
            {
                if (before.Contains(h) || IsOurs(h) || GetWindow(h, 4) != IntPtr.Zero) continue; // skip owned popups
                if ((raised || sw.ElapsedMilliseconds > 9000) && !(hasQuery && Matches(h, alts, true))) continue;
                Thread.Sleep(150); // let it finish showing
                ForceForeground(h);
                Console.WriteLine(WinJson(h));
                return 0;
            }
            if (!raised && hasQuery && sw.ElapsedMilliseconds > 3000 && open == IntPtr.Zero) open = FindExisting(alts, true);
        }
        Console.WriteLine("none");
        return 0;
    }

    // ---------- UI Automation: see and press things inside apps ----------

    static bool Interesting(ControlType t)
    {
        return t == ControlType.Button || t == ControlType.MenuItem || t == ControlType.Hyperlink || t == ControlType.ListItem
            || t == ControlType.TabItem || t == ControlType.TreeItem || t == ControlType.CheckBox || t == ControlType.RadioButton
            || t == ControlType.ComboBox || t == ControlType.Edit || t == ControlType.SplitButton
            || t == ControlType.DataItem || t == ControlType.Document || t == ControlType.Text || t == ControlType.Slider;
    }

    static string TypeName(ControlType t)
    {
        string n = t.ProgrammaticName;
        int i = n.LastIndexOf('.');
        return i >= 0 ? n.Substring(i + 1) : n;
    }

    class Found { public AutomationElement El; public string Type; public string Name; public System.Windows.Rect R; }

    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProcA cb, IntPtr l);
    delegate bool EnumWindowsProcA(IntPtr h, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);

    // Chromium-based apps (Steam, Discord, browsers, Electron) build their accessibility tree only
    // when a screen reader asks for it: knock on their render window the way one does.
    static bool WakeChromium(IntPtr top)
    {
        bool any = false;
        EnumChildWindows(top, delegate (IntPtr h, IntPtr l)
        {
            StringBuilder sb = new StringBuilder(128);
            GetClassName(h, sb, 128);
            if (sb.ToString().StartsWith("Chrome_RenderWidgetHostHWND"))
            {
                IntPtr r;
                SendMessageTimeout(h, 0x003D /* WM_GETOBJECT */, IntPtr.Zero, new IntPtr(-4) /* OBJID_CLIENT */, 2, 500, out r);
                SendMessageTimeout(h, 0x003D, IntPtr.Zero, new IntPtr(-25) /* UiaRootObjectId */, 2, 500, out r);
                any = true;
            }
            return true;
        }, IntPtr.Zero);
        return any;
    }

    static List<Found> Collect(int max, int msBudget)
    {
        List<Found> list = new List<Found>();
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return list;
        if (WakeChromium(fg)) Thread.Sleep(350);
        AutomationElement root = AutomationElement.FromHandle(fg);
        System.Windows.Rect win = root.Current.BoundingRectangle;
        TreeWalker walker = TreeWalker.ControlViewWalker;
        Stopwatch sw = Stopwatch.StartNew();
        Queue<KeyValuePair<AutomationElement, int>> q = new Queue<KeyValuePair<AutomationElement, int>>();
        q.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
        HashSet<string> seen = new HashSet<string>();
        int visited = 0;
        while (q.Count > 0 && list.Count < max && sw.ElapsedMilliseconds < msBudget && visited < 6000)
        {
            KeyValuePair<AutomationElement, int> kv = q.Dequeue();
            AutomationElement el = kv.Key;
            visited++;
            try
            {
                AutomationElement.AutomationElementInformation c = el.Current;
                if (kv.Value > 0 && Interesting(c.ControlType) && !c.IsOffscreen)
                {
                    string name = (c.Name ?? "").Trim();
                    if (name.Length == 0 && c.ControlType == ControlType.Edit) name = "(поле ввода)";
                    System.Windows.Rect r = c.BoundingRectangle;
                    if (name.Length > 0 && name.Length < 200 && !r.IsEmpty && r.Width > 2 && r.Height > 2 && win.IntersectsWith(r))
                    {
                        string key = TypeName(c.ControlType) + "|" + name + "|" + (int)r.X + "|" + (int)r.Y;
                        if (seen.Add(key)) list.Add(new Found { El = el, Type = TypeName(c.ControlType), Name = name, R = r });
                    }
                }
                if (kv.Value < 40)
                {
                    AutomationElement ch = walker.GetFirstChild(el);
                    while (ch != null)
                    {
                        q.Enqueue(new KeyValuePair<AutomationElement, int>(ch, kv.Value + 1));
                        ch = walker.GetNextSibling(ch);
                    }
                }
            }
            catch { }
        }
        return list;
    }

    static int Uia(string[] args)
    {
        int max = args.Length > 1 ? int.Parse(args[1]) : 150;
        IntPtr fg = GetForegroundWindow();
        List<Found> list = Collect(max, 5000);
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"window\":").Append(WinJson(fg)).Append(",\"items\":[");
        for (int i = 0; i < list.Count; i++)
        {
            Found f = list[i];
            if (i > 0) sb.Append(',');
            sb.Append("{\"type\":\"").Append(f.Type).Append("\",\"name\":\"").Append(Esc(f.Name))
              .Append("\",\"x\":").Append((int)(f.R.X + f.R.Width / 2)).Append(",\"y\":").Append((int)(f.R.Y + f.R.Height / 2)).Append('}');
        }
        sb.Append("]}");
        Console.WriteLine(sb.ToString());
        return 0;
    }

    static int Score(string name, string q)
    {
        string n = name.ToLowerInvariant().Trim();
        if (n == q) return 100;
        if (n.StartsWith(q)) return 80;
        if (n.Contains(q) && (q.Length >= 4 || Array.IndexOf(System.Text.RegularExpressions.Regex.Split(n, @"[^\p{L}\p{N}]+"), q) >= 0)) return 60; // "ок" is not "блок"
        if (q.Contains(n) && n.Length >= 3 && n.Length >= q.Length * 0.6) return 40;
        return 0;
    }

    static int UiaClick(string[] args)
    {
        string q = string.Join(" ", args, 1, args.Length - 1).ToLowerInvariant().Trim();
        List<Found> list = Collect(400, 6000);
        Found best = null; int bestScore = 0;
        foreach (Found f in list)
        {
            int sc = Score(f.Name, q);
            if (f.Type == "Text" || f.Type == "Document") sc -= 5; // prefer real controls
            if (sc > bestScore) { bestScore = sc; best = f; }
        }
        if (best == null || bestScore < 35) { Console.Error.WriteLine("not found"); return 1; }
        string how = "click";
        try
        {
            object pat;
            if (best.El.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
            {
                // Invoke returns only when a dialog opened by the button is closed. Don't wait for that:
                // a timeout would look like a failure and the button would be pressed twice.
                Exception err = null;
                InvokePattern inv = (InvokePattern)pat;
                Thread t = new Thread(delegate () { try { inv.Invoke(); } catch (Exception e) { err = e; } });
                t.IsBackground = true;
                t.Start();
                t.Join(2500);
                if (err != null) throw err;
                how = "invoke";
            }
            else if (best.El.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) { ((SelectionItemPattern)pat).Select(); how = "select"; }
            else if (best.El.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) { ((TogglePattern)pat).Toggle(); how = "toggle"; }
            else if (best.El.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) { ((ExpandCollapsePattern)pat).Expand(); how = "expand"; }
            else Click((int)(best.R.X + best.R.Width / 2), (int)(best.R.Y + best.R.Height / 2), "left", false);
        }
        catch
        {
            Click((int)(best.R.X + best.R.Width / 2), (int)(best.R.Y + best.R.Height / 2), "left", false);
            how = "click";
        }
        Console.WriteLine("{\"pressed\":\"" + Esc(best.Name) + "\",\"type\":\"" + best.Type + "\",\"how\":\"" + how + "\"}");
        return 0;
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        SetProcessDPIAware();
        try
        {
            if (args.Length == 0) { Console.Error.WriteLine("no command"); return 2; }
            string cmd = args[0].ToLowerInvariant();
            switch (cmd)
            {
                case "key":
                    PressCombo(args[1], args.Length > 2 ? int.Parse(args[2]) : 40);
                    break;
                case "seq":
                    for (int i = 1; i < args.Length; i++) { PressCombo(args[i], 40); Thread.Sleep(60); }
                    break;
                case "type":
                    TypeText(string.Join(" ", args, 1, args.Length - 1));
                    break;
                case "click":
                    Click(int.Parse(args[1]), int.Parse(args[2]), args.Length > 3 ? args[3].ToLowerInvariant() : "left",
                          args.Length > 4 && args[4].ToLowerInvariant() == "double");
                    break;
                case "move":
                    SetCursorPos(int.Parse(args[1]), int.Parse(args[2]));
                    break;
                case "scroll":
                    int clicks = int.Parse(args[1]);
                    Mouse(MOUSEEVENTF_WHEEL, (uint)(clicks * 120));
                    break;
                case "active":
                    Console.WriteLine(WinJson(GetForegroundWindow()));
                    break;
                case "windows":
                    List<string> items = new List<string>();
                    foreach (IntPtr h in VisibleWindows()) items.Add(WinJson(h));
                    Console.WriteLine("[" + string.Join(",", items.ToArray()) + "]");
                    break;
                case "volume":
                    return Volume(args);
                case "uia":
                    return Uia(args);
                case "uiaclick":
                    return UiaClick(args);
                case "minimize":
                case "maximize":
                {
                    IntPtr fg = GetForegroundWindow();
                    if (fg == IntPtr.Zero || IsOurs(fg)) { Console.Error.WriteLine("no window"); return 1; }
                    ShowWindow(fg, cmd == "minimize" ? 6 : 3);
                    break;
                }
                case "raise":
                    return RaiseNew(int.Parse(args[1]), args.Length > 2 ? string.Join(" ", args, 2, args.Length - 2) : "");
                case "focus":
                    string q = string.Join(" ", args, 1, args.Length - 1).ToLowerInvariant();
                    foreach (IntPtr h in VisibleWindows())
                    {
                        string j = WinJson(h).ToLowerInvariant();
                        if (j.Contains(q)) { ForceForeground(h); Console.WriteLine(WinJson(h)); return 0; }
                    }
                    Console.Error.WriteLine("window not found");
                    return 1;
                default:
                    Console.Error.WriteLine("unknown command " + cmd);
                    return 2;
            }
            Console.WriteLine("ok");
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }
}
