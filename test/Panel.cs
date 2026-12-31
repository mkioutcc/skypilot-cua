using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed class Trial : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    readonly string code = new Random().Next(100000, 1000000).ToString();
    readonly Label result = new Label();
    readonly Button mint = new Button();
    readonly Button plum = new Button();
    int clicks;
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    volatile bool clicked;
    bool tabbed;
    static readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();

    static string ProgramOf(IntPtr window) {
        uint pid; GetWindowThreadProcessId(window, out pid);
        try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return "none"; }
    }

    // Reports "activated" only when this window took the focus from one that is still open.
    // Windows also brings it to the front when a person closes or minimizes the window before it, or clicks it. No titles.
    void Follow(IntPtr self) {
        IntPtr last = IntPtr.Zero; string name = "nothing";
        while (true) {
            IntPtr now = GetForegroundWindow();
            if (now != last) {
                if (now == self) System.Threading.Thread.Sleep(150);
                string state = last == IntPtr.Zero ? "none" : !IsWindow(last) ? "closed" : !IsWindowVisible(last) ? "hidden" : IsIconic(last) ? "minimized" : "still open";
                string next = now == IntPtr.Zero ? "nothing" : now == self ? "TEST WINDOW" : ProgramOf(now);
                Console.Error.WriteLine("front: " + clock.ElapsedMilliseconds + " ms " + name + " (" + state + ") -> " + next);
                if (now == self && state == "still open" && !clicked) Console.WriteLine("activated");
                last = now; name = next;
            }
            System.Threading.Thread.Sleep(2);
        }
    }

    protected override void WndProc(ref Message m) {
        if (m.Msg == 6) clicked = (m.WParam.ToInt64() & 0xffff) == 2;
        if (m.Msg == 6 && (m.WParam.ToInt64() & 0xffff) != 0) Console.Error.WriteLine("front: " + clock.ElapsedMilliseconds + " ms activated by " + ((m.WParam.ToInt64() & 0xffff) == 2 ? "a real mouse click" : "a program or Windows"));
        base.WndProc(ref m);
    }

    Trial() {
        KeyPreview = true;
        KeyDown += delegate(object sender, KeyEventArgs e) {
            if (e.Control && e.KeyCode == Keys.Home || e.Shift && e.KeyCode == Keys.End) {
                result.Text = "Cursor " + e.KeyCode;
                Console.WriteLine("move " + e.KeyCode);
                e.Handled = true;
                return;
            }
            if (e.KeyCode != Keys.F8 || !e.Control || !e.Shift) return;
            e.Handled = true;
            result.Text = "Shortcut received";
            Console.WriteLine("shortcut");
        };
        Text = "SkyPilot | disposable test panel";
        ClientSize = new Size(640, 340);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        BackColor = Color.FromArgb(245, 247, 251);
        StartPosition = FormStartPosition.CenterScreen;
        result.SetBounds(20, 40, 600, 75);
        result.Font = new Font("Segoe UI", 24, FontStyle.Bold);
        result.ForeColor = Color.FromArgb(28, 38, 52);
        result.TextAlign = ContentAlignment.MiddleCenter;
        result.Text = "Choose a color";
        Controls.Add(result);
        int left = int.Parse(code) % 2 == 0 ? 40 : 340;
        AddChoice(mint, "MINT", left, Color.FromArgb(0, 117, 96));
        AddChoice(plum, "PLUM", 380 - left, Color.FromArgb(119, 62, 135));
        var args = Environment.GetCommandLineArgs();
        if (args.Length == 2 && (args[1] == "stroke" || args[1] == "strokeFocus" || args[1] == "ink")) {
            Text = "Disposable pad " + System.Diagnostics.Process.GetCurrentProcess().Id;
            Controls.Clear();
            var ink = new Bitmap(640, 270);
            var pad = new PictureBox { BackColor = Color.White, Image = ink };
            pad.SetBounds(0, 70, 640, 270);
            var toggle = new Button { Text = "Options" };
            toggle.SetBounds(16, 10, 160, 48);
            toggle.Click += delegate {
                BackColor = BackColor == Color.LightBlue ? Color.LemonChiffon : Color.LightBlue;
                Console.WriteLine("toggle");
            };
            Point? last = null;
            bool interrupt = args[1] == "strokeFocus";
            pad.MouseDown += delegate(object sender, MouseEventArgs e) {
                last = e.Location;
                Console.WriteLine("down");
            };
            pad.MouseMove += delegate(object sender, MouseEventArgs e) {
                if (!last.HasValue || e.Button != MouseButtons.Left) return;
                using (Graphics g = Graphics.FromImage(ink))
                using (Pen pen = new Pen(Color.Navy, 3)) g.DrawLine(pen, last.Value, e.Location);
                last = e.Location;
                pad.Invalidate();
                if (interrupt && e.X > 150) {
                    interrupt = false;
                    // An owned window takes real keyboard focus after the first
                    // marks. No input is generated by the fixture.
                    var dialog = new Form { Text = "Test interrupt", StartPosition = FormStartPosition.Manual,
                        Location = new Point(Left + 320, Top + 40), ClientSize = new Size(200, 60) };
                    dialog.Activated += delegate { Console.WriteLine("dialog active"); };
                    dialog.Show(this);
                    dialog.Activate();
                }
            };
            pad.MouseUp += delegate {
                last = null;
                Console.WriteLine("up");
                if (args[1] == "ink") {
                    int lines = 0;
                    bool previous = false;
                    for (int y = 0; y < ink.Height; y++) {
                        int marked = 0;
                        for (int x = 0; x < ink.Width; x += 5) if (ink.GetPixel(x, y).A > 0) marked++;
                        if (!previous && marked >= 50) lines++;
                        previous = marked >= 50;
                    }
                    Console.WriteLine("ink " + lines);
                }
            };
            Controls.Add(pad);
            Controls.Add(toggle);
        } else if (args.Length == 2 && args[1].StartsWith("toggle")) {
            string mode = args[1];
            Controls.Clear();
            var box = new CheckBox { Text = "Preview", Checked = mode == "toggleOn", AutoCheck = mode != "toggleRefuse" };
            box.SetBounds(mode == "toggleMoved" ? 380 : 64, 90, 180, 55);
            box.Click += delegate { Console.WriteLine("preview " + box.Checked); };
            if (mode == "toggleRevert") box.CheckedChanged += delegate {
                if (box.Checked) BeginInvoke(new Action(delegate { box.Checked = false; Console.WriteLine("reverted"); }));
            };
            Controls.Add(box);
            var other = new CheckBox { Text = mode == "toggleDuplicate" ? "Preview" : "Details" };
            other.SetBounds(64, 180, 180, 55);
            other.Click += delegate { Console.WriteLine("other"); };
            Controls.Add(other);
        } else if (args.Length == 2 && args[1].StartsWith("composer")) {
            Controls.Clear();
            var draft = new TextBox { AccessibleName = "訊息", Multiline = true, AcceptsReturn = true };
            draft.SetBounds(60, 70, 420, 90);
            if (args[1] == "composerOccupied") draft.Text = "Existing";
            if (args[1] == "composerReject") draft.MaxLength = 2;
            draft.TextChanged += delegate { Console.WriteLine("draft " + draft.Text); };
            draft.KeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; Console.WriteLine("submitted"); }
            };
            Controls.Add(draft);
            Controls.Add(new Label { Text = "訊息", Left = 60, Top = 38 });
            var send = new Button { Text = "傳送", Left = 400, Top = 187 };
            send.Click += delegate { Console.WriteLine("submitted"); };
            Controls.Add(send);
        } else if (args.Length == 2 && args[1] == "conflict") {
            mint.Click += delegate { result.AccessibleName = "Verified 000000"; };
        } else if (args.Length == 2 && args[1] == "delayed") {
            var finish = new Timer { Interval = 1300 };
            mint.Click += delegate {
                result.Text = "Processing";
                finish.Start();
            };
            finish.Tick += delegate {
                finish.Stop();
                result.Text = "Verified  " + code;
                Console.WriteLine("finished");
            };
        } else if (args.Length == 2 && args[1].StartsWith("order")) {
            Controls.Remove(plum);
            Controls.Remove(mint);
            result.Text = "";
            var names = new string[] { "Amber", "Blue", "Coral" };
            var buttons = new Button[3];
            for (int i = 0; i < names.Length; i++) {
                var button = new Button { Text = names[i], Font = new Font("Segoe UI", 14) };
                button.SetBounds(28 + ((i + left / 100 + int.Parse(code) % 3) % 3) * 200, 150, 180, 80);
                button.Click += delegate {
                    result.Text += button.Text.Substring(0, 1);
                    Console.WriteLine("press " + button.Text);
                    if (args[1] == "orderMove") buttons[0].Top = 250;
                    if (args[1] == "orderDuplicate") buttons[1].Text = "Amber";
                };
                buttons[i] = button;
                Controls.Add(button);
            }
        } else if (args.Length == 2 && args[1] == "wide") {
            var work = Screen.FromControl(this).WorkingArea;
            bool portrait = work.Height > work.Width;
            ClientSize = portrait ? new Size(920, 1620) : new Size(1620, 920);
            mint.SetBounds(ClientSize.Width-230, 430, 130, 54);
            plum.SetBounds(ClientSize.Width-230, 512, 130, 54);
            Paint += delegate(object sender, PaintEventArgs e) {
                for (int i=0; i<39; i++) {
                    e.Graphics.DrawString("Row " + (i+1) + "   |   " + (10009*i) + "   |  " + Math.Sqrt(i+1) + "    |    weekly report", Font, Brushes.DarkSlateGray, 50, 135+i*19);
                }
            };
        } else if (args.Length == 2) {
            string mode = args[1];
            tabbed = true;
            Controls.Clear();
            var tabs = new TabControl { Dock = DockStyle.Fill, SizeMode = TabSizeMode.Fixed, ItemSize = new Size(130, 44) };
            tabs.TabPages.Add("Start");
            tabs.TabPages.Add(mode == "moved" ? "Details" : "Overview");
            tabs.TabPages.Add(mode == "moved" ? "Overview" : "Details");
            if (mode == "duplicate") tabs.TabPages.Add("Overview");
            if (mode == "form" || mode.StartsWith("profile")) {
                var page = tabs.TabPages[1];
                var entry = new TextBox { AccessibleName = "City", UseSystemPasswordChar = mode.EndsWith("Password") };
                entry.SetBounds(75, 95, 260, 36);
                if (mode == "profilePrefilled") entry.Text = "Existing";
                if (mode == "profileReject") entry.MaxLength = 3;
                entry.TextChanged += delegate { Console.WriteLine("city " + entry.Text); };
                page.Controls.Add(entry);
                if (mode.StartsWith("profile")) {
                    var second = new TextBox { AccessibleName = mode.EndsWith("Duplicate") ? "City" : "District" };
                    second.SetBounds(75, 165, 260, 36);
                    if (mode == "profileVisibleOccupied") second.Text = "Existing";
                    second.TextChanged += delegate { Console.WriteLine("district " + second.Text); };
                    page.Controls.Add(second);
                    page.Controls.Add(new Label { Text = "City", Left = 75, Top = 66 });
                    page.Controls.Add(new Label { Text = "District", Left = 75, Top = 136 });
                    if (mode == "profileSlow" || mode == "profileNever") {
                        second.Visible = false;
                        var show = new Timer { Interval = 620 };
                        show.Tick += delegate { show.Stop(); second.Visible = true; };
                        if (mode == "profileSlow") entry.TextChanged += delegate { show.Start(); };
                    }
                }
            }
            tabs.TabPages[mode == "moved" ? 1 : 2].Controls.Add(result);
            result.Text = "Verified  " + code;
            if (mode.StartsWith("profileVisible")) tabs.SelectedIndex = 1;
            tabs.Selecting += delegate(object sender, TabControlCancelEventArgs e) {
                if (mode == "refuse" && e.TabPageIndex != 0) { Console.WriteLine("refused"); e.Cancel = true; }
            };
            tabs.SelectedIndexChanged += delegate { Console.WriteLine("tab " + tabs.SelectedTab.Text); };
            Controls.Add(tabs);
        }
        Shown += delegate {
            // A previous pointer test may have ended on a color. Do not start under the user's cursor.
            if (args.Length == 1 && RectangleToScreen(new Rectangle(0, 140, 640, 170)).Contains(Cursor.Position)) {
                var work = Screen.FromControl(this).WorkingArea;
                Top = Top - 190 >= work.Top ? Top - 190 : Math.Min(Top + 190, work.Bottom - Height);
            }
            BeginInvoke(new Action(delegate { Console.WriteLine("ready " + left); }));
            IntPtr self = Handle;
            var follow = new System.Threading.Thread(new System.Threading.ThreadStart(delegate { Follow(self); }));
            follow.IsBackground = true;
            follow.Start();
            var control = new System.Threading.Thread(new System.Threading.ThreadStart(delegate {
                if (Console.ReadLine() != "change") return;
                BeginInvoke(new Action(delegate {
                    result.Text = "Selection changed";
                    mint.Left = 380 - mint.Left;
                    plum.Left = 380 - plum.Left;
                    Refresh();
                    Console.WriteLine("changed");
                }));
            }));
            control.IsBackground = true;
            control.Start();
        };
        var deadline = new Timer { Interval = 120000 };
        deadline.Tick += delegate { Close(); };
        deadline.Start();
    }

    // A screenshot can catch a tab page between erasing and drawing. Show only finished frames.
    protected override CreateParams CreateParams {
        get {
            var settings = base.CreateParams;
            if (tabbed) settings.ExStyle |= 0x02000000; // WS_EX_COMPOSITED
            return settings;
        }
    }

    void AddChoice(Button button, string text, int x, Color color) {
        button.SetBounds(x, 150, 260, 145);
        button.Text = text;
        button.Font = new Font("Segoe UI", 20, FontStyle.Bold);
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 0;
        button.BackColor = color;
        button.ForeColor = Color.White;
        button.Click += delegate {
            ++clicks;
            result.Text = clicks == 1 && button == mint ? "Verified  " + code : "Wrong selection";
            Console.Error.WriteLine("front: " + clock.ElapsedMilliseconds + " ms clicked");
            Console.WriteLine("click " + text + " " + code);
        };
        Controls.Add(button);
    }

    [STAThread]
    static void Main() {
        // The test runner reads UTF-8 even on a Windows host using a legacy code page.
        Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { AutoFlush = true });
        Application.EnableVisualStyles();
        Application.Run(new Trial());
    }
}
