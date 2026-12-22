using System;
using System.Drawing;
using System.Windows.Forms;

sealed class Trial : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    readonly string code = new Random().Next(100000, 1000000).ToString();
    readonly Label result = new Label();
    readonly Button mint = new Button();
    readonly Button plum = new Button();
    int clicks;

    Trial() {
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
        Activated += delegate { Console.WriteLine("activated"); };
        Shown += delegate {
            BeginInvoke(new Action(delegate { Console.WriteLine("ready " + left); }));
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
            Console.WriteLine("click " + text + " " + code);
        };
        Controls.Add(button);
    }

    [STAThread]
    static void Main() {
        Application.EnableVisualStyles();
        Application.Run(new Trial());
    }
}
