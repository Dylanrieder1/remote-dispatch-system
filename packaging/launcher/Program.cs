using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace RemoteDispatchLauncher
{
    static class Program
    {
        private const string BuildId = "__BUILD_ID__";

        [STAThread]
        static void Main(string[] args)
        {
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
            }
            catch { }

            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\RemoteDispatchSystem_Launcher_Mutex", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show(
                        "远程调度系统已经在运行中。\n如需打开指挥台，请访问 http://localhost:8088/",
                        "远程调度系统",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new LauncherForm(BuildId));
            }
        }
    }

    sealed class IpOption
    {
        public string Ip;
        public string Label;
        public int Priority;
        public bool IsOverlayVpn;
        public override string ToString() { return Label; }
    }

    sealed class ChildProcessJob : IDisposable
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll")]
        static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr hObject);

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        private IntPtr _handle = IntPtr.Zero;

        public ChildProcessJob()
        {
            _handle = CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero) return;

            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                SetInformationJobObject(_handle, JobObjectExtendedLimitInformation, ptr, (uint)length);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public void AddProcess(Process process)
        {
            if (_handle != IntPtr.Zero && process != null && !process.HasExited)
            {
                try { AssignProcessToJobObject(_handle, process.Handle); } catch { }
            }
        }

        public void Dispose()
        {
            if (_handle != IntPtr.Zero)
            {
                CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    sealed class LauncherForm : Form
    {
        private const int HttpPort = 8088;
        private const int HttpsPort = 8443;
        private const int SrsRtmpPort = 1935;
        private const int SrsApiPort = 1985;
        private const int SrsHttpPort = 8080;
        private const int SrsRtcPort = 8000;
        private const string CloudflaredDownloadUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";

        private static readonly Regex TunnelUrlRegex = new Regex(@"https://[a-zA-Z0-9-]+\.trycloudflare\.com", RegexOptions.Compiled);

        private readonly string _buildId;
        private readonly string _exeDir;
        private readonly string _dataDir;
        private readonly string _runtimeDir;
        private readonly string _toolsDir;
        private readonly string _browserProfileDir;
        private readonly string _publicUrlFile;
        private readonly string _securityFile;
        private readonly string _cloudClientFile;
        private readonly ChildProcessJob _job = new ChildProcessJob();

        private bool _cloudMode = false;
        private string _cloudUrl = "";
        private bool _suppressModeToggle = false;

        private bool _authEnabled = false;
        private string _adminUser = "admin";
        private string _adminPass = "";
        private string _sessionSecret = "";
        private string _hookSecret = "";
        private bool _suppressAuthToggle = false;

        private Process _srsProc;
        private Process _nodeProc;
        private Process _tunnelProc;
        private Process _browserProc;
        private bool _closing = false;
        private bool _openedBrowserOnce = false;
        private bool _logsExpanded = false;
        private bool _tunnelBusy = false;
        private int _generation = 0;
        private volatile string _selectedIp = "127.0.0.1";
        private volatile string _publicBaseOverride = "";

        private readonly object _logLock = new object();
        private readonly StringBuilder _logBuf = new StringBuilder();

        private Label _srsDot;
        private Label _srsText;
        private Label _appDot;
        private Label _appText;
        private Label _tunnelDot;
        private Label _tunnelText;
        private Label _statusBanner;
        private RadioButton _localModeRadio;
        private RadioButton _cloudModeRadio;
        private TextBox _cloudUrlBox;
        private Button _connectCloudBtn;
        private ComboBox _ipCombo;
        private TextBox _publicUrlBox;
        private Button _applyPublicBtn;
        private Button _tunnelBtn;
        private CheckBox _authCheck;
        private Label _authInfoLabel;
        private Button _copyPassBtn;
        private Button _resetPassBtn;
        private TextBox _platformUrlBox;
        private TextBox _mobileUrlBox;
        private TextBox _logBox;
        private Button _toggleLogBtn;
        private Button _restartBtn;

        public LauncherForm(string buildId)
        {
            _buildId = buildId;
            _exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            _dataDir = Path.Combine(_exeDir, "data");
            _publicUrlFile = Path.Combine(_dataDir, "public_url.txt");
            _securityFile = Path.Combine(_dataDir, "local_security.txt");
            _cloudClientFile = Path.Combine(_dataDir, "cloud_client.txt");
            string localBase = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "RemoteDispatchSystem"
            );
            _runtimeDir = Path.Combine(localBase, "runtime-" + _buildId);
            _toolsDir = Path.Combine(localBase, "tools");
            _browserProfileDir = Path.Combine(localBase, "browser-profile");

            if (File.Exists(_publicUrlFile))
            {
                try { _publicBaseOverride = File.ReadAllText(_publicUrlFile, Encoding.UTF8).Trim().TrimEnd('/'); } catch { }
            }
            LoadCloudClientConfig();
            LoadOrInitSecurityConfig();

            BuildUi();
            PopulateIpOptions();
            RefreshAuthUi();
            ApplyModeUiState();

            Load += (s, e) => Task.Run(() =>
            {
                if (_cloudMode && !string.IsNullOrEmpty(_cloudUrl))
                {
                    ConnectToCloud(false);
                }
                else
                {
                    BootstrapAndStart(false);
                }
            });
            FormClosing += (s, e) => ShutdownAll();
        }

        private void BuildUi()
        {
            Text = "远程调度系统 · 云端登录 / 本地单机";
            Size = new Size(640, 542);
            MinimumSize = new Size(640, 542);
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            BackColor = Color.FromArgb(15, 23, 34);
            ForeColor = Color.FromArgb(241, 245, 249);
            Font = new Font("Microsoft YaHei UI", 9.2f, FontStyle.Regular);

            var title = new Label
            {
                Text = "远程调度系统",
                Font = new Font("Microsoft YaHei UI", 16f, FontStyle.Bold),
                Location = new Point(20, 12),
                AutoSize = true,
                ForeColor = Color.White
            };
            var subtitle = new Label
            {
                Text = "支持「连接云端服务器（推荐，免本地 SRS）」与「本地单机模式」 · 退出自动关网页",
                Font = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Regular),
                Location = new Point(22, 44),
                AutoSize = true,
                ForeColor = Color.FromArgb(142, 162, 184)
            };

            // Status panel
            var statusPanel = new Panel
            {
                Location = new Point(20, 70),
                Size = new Size(584, 44),
                BackColor = Color.FromArgb(22, 32, 46),
                BorderStyle = BorderStyle.FixedSingle
            };

            _srsDot = new Label { Text = "●", Location = new Point(12, 11), AutoSize = true, ForeColor = Color.FromArgb(245, 158, 11), Font = new Font("Segoe UI", 11f, FontStyle.Bold) };
            _srsText = new Label { Text = "SRS：准备中", Location = new Point(31, 13), AutoSize = true, ForeColor = Color.White };

            _appDot = new Label { Text = "●", Location = new Point(198, 11), AutoSize = true, ForeColor = Color.FromArgb(245, 158, 11), Font = new Font("Segoe UI", 11f, FontStyle.Bold) };
            _appText = new Label { Text = "后端与网页：准备中", Location = new Point(217, 13), AutoSize = true, ForeColor = Color.White };

            _tunnelDot = new Label { Text = "●", Location = new Point(414, 11), AutoSize = true, ForeColor = Color.FromArgb(100, 116, 139), Font = new Font("Segoe UI", 11f, FontStyle.Bold) };
            _tunnelText = new Label { Text = "公网隧道：未开启", Location = new Point(433, 13), AutoSize = true, ForeColor = Color.FromArgb(203, 213, 225) };

            statusPanel.Controls.AddRange(new Control[] { _srsDot, _srsText, _appDot, _appText, _tunnelDot, _tunnelText });

            // Mode switcher panel (Cloud client vs Local standalone)
            var modePanel = new Panel
            {
                Location = new Point(20, 122),
                Size = new Size(584, 68),
                BackColor = Color.FromArgb(18, 28, 41),
                BorderStyle = BorderStyle.FixedSingle
            };
            _localModeRadio = new RadioButton
            {
                Text = "本地单机模式",
                Location = new Point(12, 8),
                AutoSize = true,
                ForeColor = Color.FromArgb(226, 232, 240),
                Checked = !_cloudMode
            };
            _cloudModeRadio = new RadioButton
            {
                Text = "连接云端服务器（后端+SRS 在云端，本地直接登录观看）",
                Location = new Point(144, 8),
                AutoSize = true,
                ForeColor = Color.FromArgb(125, 211, 252),
                Checked = _cloudMode
            };
            EventHandler modeChanged = (s, e) =>
            {
                if (_suppressModeToggle) return;
                bool nextCloud = _cloudModeRadio.Checked;
                if (nextCloud == _cloudMode) return;
                _cloudMode = nextCloud;
                SaveCloudClientConfig();
                ApplyModeUiState();
                if (_cloudMode)
                {
                    Task.Run(() =>
                    {
                        KillProc(ref _tunnelProc);
                        StopCoreProcesses();
                        SetTunnelStatus(false, "云端模式", false);
                        if (!string.IsNullOrEmpty(_cloudUrl))
                        {
                            ConnectToCloud(false);
                        }
                        else
                        {
                            SetStatus(true, "云端托管", false, "待填入地址", "请在上方输入云端地址（如 https://dispatch.example.com 或 https://公网IP）后点击「连接并打开」。", false);
                        }
                    });
                }
                else
                {
                    Task.Run(() => BootstrapAndStart(true));
                }
            };
            _localModeRadio.CheckedChanged += modeChanged;
            _cloudModeRadio.CheckedChanged += modeChanged;

            var cloudLabel = new Label { Text = "云端地址：", Location = new Point(12, 39), AutoSize = true, ForeColor = Color.FromArgb(203, 213, 225) };
            _cloudUrlBox = new TextBox
            {
                Location = new Point(88, 36),
                Width = 368,
                BackColor = Color.FromArgb(8, 13, 20),
                ForeColor = Color.FromArgb(125, 211, 252),
                BorderStyle = BorderStyle.FixedSingle,
                Text = _cloudUrl
            };
            _connectCloudBtn = MakeButton("连接并打开", new Point(464, 34), new Size(106, 27), Color.FromArgb(2, 132, 199));
            _connectCloudBtn.Click += (s, e) => SaveAndConnectCloud();
            modePanel.Controls.AddRange(new Control[] { _localModeRadio, _cloudModeRadio, cloudLabel, _cloudUrlBox, _connectCloudBtn });

            // LAN / Tailscale IP row
            var ipLabel = new Label { Text = "网卡 / IP：", Location = new Point(20, 206), AutoSize = true, ForeColor = Color.FromArgb(203, 213, 225) };
            _ipCombo = new ComboBox
            {
                Location = new Point(106, 202),
                Width = 376,
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = Color.FromArgb(8, 13, 20),
                ForeColor = Color.White
            };
            _ipCombo.SelectedIndexChanged += (s, e) =>
            {
                var opt = _ipCombo.SelectedItem as IpOption;
                if (opt != null)
                {
                    _selectedIp = opt.Ip;
                    UpdateUrls();
                }
            };
            _restartBtn = MakeButton("应用并重启", new Point(492, 201), new Size(112, 28), Color.FromArgb(30, 41, 59));
            _restartBtn.Click += (s, e) => Task.Run(() => BootstrapAndStart(true));

            // Cross-network / public tunnel row
            var pubLabel = new Label { Text = "公网地址：", Location = new Point(20, 241), AutoSize = true, ForeColor = Color.FromArgb(203, 213, 225) };
            _publicUrlBox = new TextBox
            {
                Location = new Point(106, 238),
                Width = 314,
                BackColor = Color.FromArgb(8, 13, 20),
                ForeColor = Color.FromArgb(253, 230, 138),
                BorderStyle = BorderStyle.FixedSingle,
                Text = _publicBaseOverride
            };
            _applyPublicBtn = MakeButton("应用", new Point(428, 236), new Size(54, 27), Color.FromArgb(30, 41, 59));
            _applyPublicBtn.Click += (s, e) => ApplyManualPublicUrl();

            _tunnelBtn = MakeButton("开启公网隧道", new Point(492, 236), new Size(112, 27), Color.FromArgb(15, 118, 110));
            _tunnelBtn.Click += (s, e) => ToggleCloudflareTunnel();

            // Local public security row
            _authCheck = new CheckBox
            {
                Text = "启用安全登录+拉流鉴权",
                Location = new Point(22, 272),
                AutoSize = true,
                ForeColor = Color.FromArgb(253, 230, 138),
                Checked = _authEnabled
            };
            _authCheck.CheckedChanged += (s, e) =>
            {
                if (_suppressAuthToggle) return;
                _authEnabled = _authCheck.Checked;
                SaveSecurityConfig();
                RefreshAuthUi();
                if (!_cloudMode) Task.Run(() => BootstrapAndStart(true));
            };
            _authInfoLabel = new Label
            {
                Text = "账号：admin",
                Location = new Point(224, 274),
                AutoSize = true,
                ForeColor = Color.FromArgb(148, 163, 184)
            };
            _copyPassBtn = MakeButton("复制密码", new Point(428, 270), new Size(84, 26), Color.FromArgb(30, 41, 59));
            _copyPassBtn.Click += (s, e) => CopyToClipboard(_adminPass);
            _resetPassBtn = MakeButton("重置密码", new Point(520, 270), new Size(84, 26), Color.FromArgb(30, 41, 59));
            _resetPassBtn.Click += (s, e) =>
            {
                _adminPass = GenerateRandomPassword(14);
                SaveSecurityConfig();
                RefreshAuthUi();
                CopyToClipboard(_adminPass);
                if (_authEnabled && !_cloudMode) Task.Run(() => BootstrapAndStart(true));
            };

            // Platform URL
            var pLabel = new Label { Text = "平台指挥台：", Location = new Point(20, 312), AutoSize = true, ForeColor = Color.FromArgb(203, 213, 225) };
            _platformUrlBox = new TextBox
            {
                Location = new Point(106, 309),
                Width = 376,
                ReadOnly = true,
                BackColor = Color.FromArgb(8, 13, 20),
                ForeColor = Color.FromArgb(125, 211, 252),
                BorderStyle = BorderStyle.FixedSingle,
                Text = "http://localhost:" + HttpPort + "/"
            };
            var pCopy = MakeButton("复制", new Point(492, 307), new Size(52, 27), Color.FromArgb(30, 41, 59));
            pCopy.Click += (s, e) => CopyToClipboard(_platformUrlBox.Text);
            var pOpen = MakeButton("打开", new Point(552, 307), new Size(52, 27), Color.FromArgb(2, 132, 199));
            pOpen.Click += (s, e) => OpenPlatformWindow();

            // Mobile URL
            var mLabel = new Label { Text = "手机 H5 端：", Location = new Point(20, 347), AutoSize = true, ForeColor = Color.FromArgb(203, 213, 225) };
            _mobileUrlBox = new TextBox
            {
                Location = new Point(106, 344),
                Width = 376,
                ReadOnly = true,
                BackColor = Color.FromArgb(8, 13, 20),
                ForeColor = Color.FromArgb(134, 239, 172),
                BorderStyle = BorderStyle.FixedSingle,
                Text = "https://127.0.0.1:" + HttpsPort + "/m/"
            };
            var mCopy = MakeButton("复制链接", new Point(492, 342), new Size(112, 27), Color.FromArgb(30, 41, 59));
            mCopy.Click += (s, e) => CopyToClipboard(_mobileUrlBox.Text);

            _statusBanner = new Label
            {
                Text = "正在初始化运行环境...",
                Location = new Point(20, 381),
                Size = new Size(584, 52),
                ForeColor = Color.FromArgb(253, 230, 138),
                Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular)
            };

            // Bottom buttons
            var openConsoleBtn = MakeButton("打开指挥台", new Point(20, 446), new Size(116, 38), Color.FromArgb(2, 132, 199));
            openConsoleBtn.Click += (s, e) => OpenPlatformWindow();

            var openDataBtn = MakeButton("打开数据目录", new Point(146, 446), new Size(112, 38), Color.FromArgb(30, 41, 59));
            openDataBtn.Click += (s, e) =>
            {
                Directory.CreateDirectory(_dataDir);
                OpenUrl(_dataDir);
            };

            var fwBtn = MakeButton("放行防火墙", new Point(268, 446), new Size(102, 38), Color.FromArgb(30, 41, 59));
            fwBtn.Click += (s, e) => AddFirewallRules();

            _toggleLogBtn = MakeButton("查看日志", new Point(380, 446), new Size(94, 38), Color.FromArgb(30, 41, 59));
            _toggleLogBtn.Click += (s, e) => ToggleLogs();

            var exitBtn = MakeButton("停止并退出", new Point(484, 446), new Size(120, 38), Color.FromArgb(185, 28, 28));
            exitBtn.Click += (s, e) => Close();

            _logBox = new TextBox
            {
                Location = new Point(20, 498),
                Size = new Size(584, 174),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.FromArgb(6, 10, 15),
                ForeColor = Color.FromArgb(203, 213, 225),
                Font = new Font("Consolas", 8.5f),
                Visible = false
            };

            Controls.AddRange(new Control[]
            {
                title, subtitle, statusPanel, modePanel,
                ipLabel, _ipCombo, _restartBtn,
                pubLabel, _publicUrlBox, _applyPublicBtn, _tunnelBtn,
                _authCheck, _authInfoLabel, _copyPassBtn, _resetPassBtn,
                pLabel, _platformUrlBox, pCopy, pOpen,
                mLabel, _mobileUrlBox, mCopy,
                _statusBanner,
                openConsoleBtn, openDataBtn, fwBtn, _toggleLogBtn, exitBtn,
                _logBox
            });
        }

        private Button MakeButton(string text, Point loc, Size size, Color backColor)
        {
            var btn = new Button
            {
                Text = text,
                Location = loc,
                Size = size,
                FlatStyle = FlatStyle.Flat,
                BackColor = backColor,
                ForeColor = Color.White,
                Cursor = Cursors.Hand
            };
            btn.FlatAppearance.BorderColor = Color.FromArgb(71, 85, 105);
            btn.FlatAppearance.BorderSize = 1;
            return btn;
        }

        private void ToggleLogs()
        {
            _logsExpanded = !_logsExpanded;
            _logBox.Visible = _logsExpanded;
            _toggleLogBtn.Text = _logsExpanded ? "收起日志" : "查看日志";
            Size = _logsExpanded ? new Size(640, 718) : new Size(640, 542);
        }

        private void LoadCloudClientConfig()
        {
            if (!File.Exists(_cloudClientFile)) return;
            try
            {
                foreach (var line in File.ReadAllLines(_cloudClientFile, Encoding.UTF8))
                {
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    string k = line.Substring(0, eq).Trim();
                    string v = line.Substring(eq + 1).Trim();
                    if (k == "mode") _cloudMode = v.Equals("cloud", StringComparison.OrdinalIgnoreCase);
                    else if (k == "cloud_url") _cloudUrl = v.TrimEnd('/');
                }
            }
            catch { }
        }

        private void SaveCloudClientConfig()
        {
            try
            {
                Directory.CreateDirectory(_dataDir);
                File.WriteAllText(
                    _cloudClientFile,
                    "mode=" + (_cloudMode ? "cloud" : "local") + Environment.NewLine +
                    "cloud_url=" + _cloudUrl + Environment.NewLine,
                    new UTF8Encoding(false)
                );
            }
            catch { }
        }

        private void ApplyModeUiState()
        {
            Ui(() =>
            {
                _suppressModeToggle = true;
                _localModeRadio.Checked = !_cloudMode;
                _cloudModeRadio.Checked = _cloudMode;
                _suppressModeToggle = false;

                bool localEnabled = !_cloudMode;
                _ipCombo.Enabled = localEnabled;
                _restartBtn.Enabled = localEnabled;
                _publicUrlBox.Enabled = localEnabled;
                _applyPublicBtn.Enabled = localEnabled;
                _tunnelBtn.Enabled = localEnabled;
                _authCheck.Enabled = localEnabled;
                _copyPassBtn.Enabled = localEnabled;
                _resetPassBtn.Enabled = localEnabled;
                UpdateUrls();
            });
        }

        private void SaveAndConnectCloud()
        {
            string raw = _cloudUrlBox.Text.Trim().TrimEnd('/');
            if (string.IsNullOrEmpty(raw) || (!raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase) && !raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase)))
            {
                MessageBox.Show("请输入有效的云端地址，例如 https://dispatch.example.com 或 https://47.100.x.x", "格式提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _cloudMode = true;
            _cloudUrl = raw;
            SaveCloudClientConfig();
            ApplyModeUiState();
            Task.Run(() =>
            {
                KillProc(ref _tunnelProc);
                StopCoreProcesses();
                ConnectToCloud(true);
            });
        }

        private bool ProbeCloudHealth(string baseUrl)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(baseUrl.TrimEnd('/') + "/api/health");
                req.Timeout = 4000;
                req.ReadWriteTimeout = 4000;
                req.ServerCertificateValidationCallback = (sender, cert, chain, errors) => true;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300;
                }
            }
            catch (Exception ex)
            {
                AppendLog("[cloud] 健康探测失败: " + ex.Message);
                return false;
            }
        }

        private void ConnectToCloud(bool forceOpenWindow)
        {
            string target = _cloudUrl;
            if (string.IsNullOrEmpty(target))
            {
                SetStatus(true, "云端托管", false, "待配置", "请输入云端地址并点击「连接并打开」。", false);
                return;
            }
            SetTunnelStatus(false, "云端模式", false);
            SetStatus(true, "云端托管", false, "探测中...", "正在连接云端服务器：" + target, false);
            UpdateUrls();

            bool ok = ProbeCloudHealth(target);
            if (ok)
            {
                SetStatus(
                    true,
                    "云端托管",
                    true,
                    "云端在线",
                    "已连接云端服务器！本地电脑无需运行 SRS，点击打开的指挥台窗口登录即可查看手机 4G/5G 实时推流。",
                    false
                );
                if (forceOpenWindow || !_openedBrowserOnce)
                {
                    _openedBrowserOnce = true;
                    OpenPlatformWindow();
                }
            }
            else
            {
                SetStatus(
                    true,
                    "云端托管",
                    false,
                    "无法连接",
                    "暂未连上 " + target + "/api/health。请确认云端服务已启动、安全组已放行 TCP 443/80 及 UDP 8000；若仍想打开登录页可点「打开指挥台」。",
                    true
                );
            }
        }

        private static string GenerateRandomHex(int bytesLen)
        {
            var buf = new byte[bytesLen];
            using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(buf);
            var sb = new StringBuilder(bytesLen * 2);
            foreach (var b in buf) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }

        private static string GenerateRandomPassword(int len)
        {
            const string chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
            var buf = new byte[len];
            using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(buf);
            var sb = new StringBuilder(len);
            for (int i = 0; i < len; i++) sb.Append(chars[buf[i] % chars.Length]);
            return sb.ToString();
        }

        private void LoadOrInitSecurityConfig()
        {
            if (File.Exists(_securityFile))
            {
                try
                {
                    foreach (var line in File.ReadAllLines(_securityFile, Encoding.UTF8))
                    {
                        int eq = line.IndexOf('=');
                        if (eq <= 0) continue;
                        string k = line.Substring(0, eq).Trim();
                        string v = line.Substring(eq + 1).Trim();
                        if (k == "auth_enabled") _authEnabled = v.Equals("true", StringComparison.OrdinalIgnoreCase);
                        else if (k == "admin_user" && !string.IsNullOrEmpty(v)) _adminUser = v;
                        else if (k == "admin_pass") _adminPass = v;
                        else if (k == "session_secret") _sessionSecret = v;
                        else if (k == "hook_secret") _hookSecret = v;
                    }
                }
                catch { }
            }
            bool dirty = false;
            if (string.IsNullOrEmpty(_adminPass)) { _adminPass = GenerateRandomPassword(14); dirty = true; }
            if (string.IsNullOrEmpty(_sessionSecret)) { _sessionSecret = GenerateRandomHex(32); dirty = true; }
            if (string.IsNullOrEmpty(_hookSecret)) { _hookSecret = GenerateRandomHex(24); dirty = true; }
            if (dirty) SaveSecurityConfig();
        }

        private void SaveSecurityConfig()
        {
            try
            {
                Directory.CreateDirectory(_dataDir);
                string content =
                    "auth_enabled=" + (_authEnabled ? "true" : "false") + Environment.NewLine +
                    "admin_user=" + _adminUser + Environment.NewLine +
                    "admin_pass=" + _adminPass + Environment.NewLine +
                    "session_secret=" + _sessionSecret + Environment.NewLine +
                    "hook_secret=" + _hookSecret + Environment.NewLine;
                File.WriteAllText(_securityFile, content, new UTF8Encoding(false));
            }
            catch { }
        }

        private void RefreshAuthUi()
        {
            Ui(() =>
            {
                _suppressAuthToggle = true;
                _authCheck.Checked = _authEnabled;
                _suppressAuthToggle = false;
                _authInfoLabel.Text = _authEnabled
                    ? ("已启用：" + _adminUser + " / 密码点右侧复制")
                    : ("未启用（内网免登录）");
                _authInfoLabel.ForeColor = _authEnabled
                    ? Color.FromArgb(134, 239, 172)
                    : Color.FromArgb(148, 163, 184);
            });
        }

        private static bool IsCgnat100Ip(string ip)
        {
            var parts = ip.Split('.');
            if (parts.Length != 4) return false;
            int a, b;
            return int.TryParse(parts[0], out a) && int.TryParse(parts[1], out b) && a == 100 && b >= 64 && b <= 127;
        }

        private void PopulateIpOptions()
        {
            var list = new List<IpOption>();
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    var nameLower = (ni.Name + " " + ni.Description).ToLowerInvariant();
                    bool isOverlayVpn = nameLower.Contains("tailscale") || nameLower.Contains("zerotier") || nameLower.Contains("wireguard");
                    bool isVirtual = !isOverlayVpn && (
                        nameLower.Contains("vmware") || nameLower.Contains("virtual") ||
                        nameLower.Contains("hyper-v") || nameLower.Contains("vethernet") ||
                        nameLower.Contains("loopback") || nameLower.Contains("wsl") ||
                        nameLower.Contains("tap") || nameLower.Contains("tun")
                    );

                    var props = ni.GetIPProperties();
                    foreach (var ua in props.UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        string ip = ua.Address.ToString();
                        if (ip.StartsWith("127.") || ip.StartsWith("169.254.")) continue;
                        if (IsCgnat100Ip(ip)) isOverlayVpn = true;

                        int prio = 50;
                        if (isOverlayVpn) prio = 3; // High priority, right below physical WLAN/LAN
                        else if (ni.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 && !isVirtual) prio = 1;
                        else if (ni.NetworkInterfaceType == NetworkInterfaceType.Ethernet && !isVirtual) prio = 2;
                        else if (!isVirtual) prio = 10;
                        else prio = 80;

                        if (!isOverlayVpn && (ip.StartsWith("192.168.") || ip.StartsWith("10."))) prio -= 1;

                        string tag = isOverlayVpn ? "异地组网·可跨Wi-Fi/4G" : (isVirtual ? "虚拟网卡" : "局域网");
                        list.Add(new IpOption
                        {
                            Ip = ip,
                            Priority = prio,
                            IsOverlayVpn = isOverlayVpn,
                            Label = ip + "  (" + ni.Name + " · " + tag + ")"
                        });
                    }
                }
            }
            catch { }

            list.Sort((a, b) => a.Priority.CompareTo(b.Priority));
            if (list.Count == 0)
            {
                list.Add(new IpOption { Ip = "127.0.0.1", Priority = 99, Label = "127.0.0.1 (仅本机)" });
            }

            _ipCombo.Items.Clear();
            foreach (var item in list) _ipCombo.Items.Add(item);
            _ipCombo.SelectedIndex = 0;
            _selectedIp = list[0].Ip;
            UpdateUrls();
        }

        private string SelectedIp()
        {
            if (IsHandleCreated && !IsDisposed && InvokeRequired)
            {
                try
                {
                    return (string)Invoke(new Func<string>(() =>
                    {
                        var opt = _ipCombo.SelectedItem as IpOption;
                        return opt != null ? opt.Ip : _selectedIp;
                    }));
                }
                catch
                {
                    return _selectedIp;
                }
            }
            var current = _ipCombo != null ? _ipCombo.SelectedItem as IpOption : null;
            return current != null ? current.Ip : _selectedIp;
        }

        private void UpdateUrls()
        {
            string ip = _selectedIp;
            string pub = _publicBaseOverride;
            bool isCloud = _cloudMode;
            string cloud = _cloudUrl;
            Ui(() =>
            {
                if (isCloud && !string.IsNullOrEmpty(cloud))
                {
                    _platformUrlBox.Text = cloud.TrimEnd('/') + "/";
                    _mobileUrlBox.Text = cloud.TrimEnd('/') + "/m/ （请以指挥台登录后生成的带 invite 二维码为准）";
                }
                else
                {
                    _platformUrlBox.Text = "http://localhost:" + HttpPort + "/";
                    _mobileUrlBox.Text = string.IsNullOrEmpty(pub)
                        ? ("https://" + ip + ":" + HttpsPort + "/m/")
                        : (pub.TrimEnd('/') + "/m/");
                }
            });
        }

        private void Ui(Action action)
        {
            if (IsDisposed || Disposing) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(action); } catch { }
            }
            else
            {
                action();
            }
        }

        private void AppendLog(string line)
        {
            string stamped = "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + line;
            lock (_logLock)
            {
                _logBuf.AppendLine(stamped);
                if (_logBuf.Length > 32000)
                {
                    _logBuf.Remove(0, _logBuf.Length - 24000);
                }
            }
            Ui(() =>
            {
                if (_logBox != null && !_logBox.IsDisposed)
                {
                    _logBox.AppendText(stamped + Environment.NewLine);
                    if (_logBox.TextLength > 32000)
                    {
                        _logBox.Text = _logBox.Text.Substring(_logBox.TextLength - 24000);
                    }
                    _logBox.SelectionStart = _logBox.TextLength;
                    _logBox.ScrollToCaret();
                }
            });
        }

        private void SetStatus(bool srsOk, string srsMsg, bool appOk, string appMsg, string banner, bool isError)
        {
            var okColor = Color.FromArgb(34, 197, 94);
            var warnColor = Color.FromArgb(245, 158, 11);
            var errColor = Color.FromArgb(239, 68, 68);
            Ui(() =>
            {
                _srsDot.ForeColor = srsOk ? okColor : (isError ? errColor : warnColor);
                _srsText.Text = "SRS 8：" + srsMsg;
                _appDot.ForeColor = appOk ? okColor : (isError ? errColor : warnColor);
                _appText.Text = "后端与网页：" + appMsg;
                _statusBanner.Text = banner;
                _statusBanner.ForeColor = isError
                    ? Color.FromArgb(254, 202, 202)
                    : (srsOk && appOk ? Color.FromArgb(134, 239, 172) : Color.FromArgb(253, 230, 138));
            });
        }

        private void SetTunnelStatus(bool active, string label, bool isBusy)
        {
            Ui(() =>
            {
                _tunnelDot.ForeColor = active ? Color.FromArgb(34, 197, 94) : (isBusy ? Color.FromArgb(245, 158, 11) : Color.FromArgb(100, 116, 139));
                _tunnelText.Text = "公网隧道：" + label;
                _tunnelBtn.Text = active ? "关闭隧道" : (isBusy ? "连接中..." : "开启公网隧道");
                _tunnelBtn.BackColor = active ? Color.FromArgb(180, 83, 9) : Color.FromArgb(15, 118, 110);
                _tunnelBtn.Enabled = !isBusy;
            });
        }

        private void EnsureRuntimeExtracted()
        {
            string readyFile = Path.Combine(_runtimeDir, ".ready");
            if (File.Exists(readyFile)) return;

            AppendLog("[launcher] 首次启动，正在释放内置运行环境到 " + _runtimeDir);
            SetStatus(false, "解压中", false, "解压中", "首次启动正在释放内置 SRS 8 与 Node 24 运行环境，请稍候约 2~5 秒...", false);

            Directory.CreateDirectory(_runtimeDir);
            string tempZip = Path.Combine(_runtimeDir, "payload.zip");

            var asm = Assembly.GetExecutingAssembly();
            using (var resStream = asm.GetManifestResourceStream("payload.zip"))
            {
                if (resStream == null)
                    throw new InvalidOperationException("未在 EXE 中找到内置 payload.zip 资源");
                using (var fs = File.Create(tempZip))
                {
                    resStream.CopyTo(fs);
                }
            }

            using (var archive = ZipFile.OpenRead(tempZip))
            {
                foreach (var entry in archive.Entries)
                {
                    string targetPath = Path.Combine(_runtimeDir, entry.FullName.Replace('/', '\\'));
                    string dir = Path.GetDirectoryName(targetPath);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    if (string.IsNullOrEmpty(entry.Name)) continue;
                    entry.ExtractToFile(targetPath, true);
                }
            }

            try { File.Delete(tempZip); } catch { }
            File.WriteAllText(readyFile, DateTime.UtcNow.ToString("o"));
            AppendLog("[launcher] 运行环境释放完成。");
        }

        private void BootstrapAndStart(bool isManualRestart)
        {
            int myGen = Interlocked.Increment(ref _generation);
            try
            {
                StopCoreProcesses();
                EnsureRuntimeExtracted();
                if (_closing || myGen != _generation) return;

                string candidateIp = SelectedIp();
                AppendLog("[launcher] 当前选定网卡 IP: " + candidateIp);
                UpdateUrls();

                Directory.CreateDirectory(_dataDir);
                Directory.CreateDirectory(Path.Combine(_dataDir, "recordings"));
                Directory.CreateDirectory(Path.Combine(_dataDir, "photos"));
                Directory.CreateDirectory(Path.Combine(_dataDir, "annotations"));
                Directory.CreateDirectory(Path.Combine(_dataDir, "certs"));

                string srsDir = Path.Combine(_runtimeDir, "srs");
                string srsExe = Path.Combine(srsDir, "objs", "srs.exe");
                string nodeExe = Path.Combine(_runtimeDir, "node", "node.exe");
                string appDir = Path.Combine(_runtimeDir, "app");
                string serverJs = Path.Combine(appDir, "server.cjs");
                string recDirRuntime = Path.Combine(srsDir, "objs", "nginx", "html", "recordings");
                Directory.CreateDirectory(recDirRuntime);

                string templatePath = Path.Combine(srsDir, "srs.standalone.conf.template");
                string confPath = Path.Combine(srsDir, "srs.standalone.conf");
                string hookQuery = _authEnabled ? ("?secret=" + _hookSecret) : "";
                string conf = File.ReadAllText(templatePath, Encoding.UTF8)
                    .Replace("__SRS_RTMP_PORT__", SrsRtmpPort.ToString())
                    .Replace("__SRS_API_PORT__", SrsApiPort.ToString())
                    .Replace("__SRS_HTTP_PORT__", SrsHttpPort.ToString())
                    .Replace("__SRS_RTC_PORT__", SrsRtcPort.ToString())
                    .Replace("__HTTP_PORT__", HttpPort.ToString())
                    .Replace("__HOOK_QUERY__", hookQuery)
                    .Replace("__CANDIDATE_IP__", candidateIp)
                    .Replace("__RECORDINGS_DIR__", "./objs/nginx/html/recordings");
                File.WriteAllText(confPath, conf, new UTF8Encoding(false));

                SetStatus(false, "启动中", false, "启动中", "正在启动 SRS 8 流媒体服务与调度后端...", false);

                _srsProc = StartHiddenProcess(srsExe, "-c srs.standalone.conf", srsDir, null, "srs");
                _job.AddProcess(_srsProc);

                var env = new Dictionary<string, string>
                {
                    { "PORT", HttpPort.ToString() },
                    { "HTTP_PORT", HttpPort.ToString() },
                    { "HTTPS_PORT", HttpsPort.ToString() },
                    { "ENABLE_HTTPS", "true" },
                    { "PROXY_SRS_RTC", "true" },
                    { "HOOK_LOOPBACK_ONLY", "true" },
                    { "AUTH_ENABLED", _authEnabled ? "true" : "false" },
                    { "ENABLE_PLAY_AUTH", _authEnabled ? "true" : "false" },
                    { "ADMIN_USERNAME", _adminUser },
                    { "ADMIN_PASSWORD", _adminPass },
                    { "SESSION_SECRET", _sessionSecret },
                    { "SRS_HOOK_SECRET", _authEnabled ? _hookSecret : "" },
                    { "CANDIDATE_IP", candidateIp },
                    { "SRS_API_BASE", "http://127.0.0.1:" + SrsApiPort },
                    { "SRS_RTMP_PORT", SrsRtmpPort.ToString() },
                    { "SRS_PUBLIC_HTTP_BASE", "http://" + candidateIp + ":" + HttpPort },
                    { "SRS_PUBLIC_HTTPS_BASE", "https://" + candidateIp + ":" + HttpsPort },
                    { "PUBLIC_BASE_URL", _publicBaseOverride },
                    { "DATA_DIR", _dataDir },
                    { "RECORDINGS_DIR", recDirRuntime },
                    { "SQLITE_PATH", Path.Combine(_dataDir, "dispatch.sqlite") },
                    { "STATIC_PLATFORM_DIR", Path.Combine(appDir, "platform") },
                    { "STATIC_MOBILE_DIR", Path.Combine(appDir, "mobile") },
                    { "ENABLE_DVR_TRANSCODE", "true" }
                };
                _nodeProc = StartHiddenProcess(nodeExe, "\"" + serverJs + "\"", appDir, env, "backend");
                _job.AddProcess(_nodeProc);

                bool srsOk = false;
                bool appOk = false;
                for (int i = 0; i < 40 && !_closing && myGen == _generation; i++)
                {
                    if (!srsOk) srsOk = ProbeHttp("http://127.0.0.1:" + SrsApiPort + "/api/v1/versions");
                    if (!appOk) appOk = ProbeHttp("http://127.0.0.1:" + HttpPort + "/api/health");
                    if (srsOk && appOk) break;
                    SetStatus(srsOk, srsOk ? "运行中" : "启动中", appOk, appOk ? "运行中" : "启动中", "正在等待服务就绪...", false);
                    Thread.Sleep(350);
                }

                if (_closing || myGen != _generation) return;

                if (srsOk && appOk)
                {
                    SetStatus(
                        true,
                        "运行中",
                        true,
                        "运行中 (HTTPS)",
                        "全部服务已就绪！跨 Wi-Fi/4G 使用方式：① 推荐装 Tailscale 并选 100.x.x.x 网卡（音视频+指令全通）；② 或点「开启公网隧道」免证书打开页面/指令/双向标注/拍照。退出本窗口会自动关闭网页平台。",
                        false
                    );
                    if (!_openedBrowserOnce && !isManualRestart)
                    {
                        _openedBrowserOnce = true;
                        OpenPlatformWindow();
                    }
                }
                else
                {
                    SetStatus(
                        srsOk,
                        srsOk ? "运行中" : "启动异常",
                        appOk,
                        appOk ? "运行中" : "启动异常",
                        "部分服务未就绪（可能端口 8088/8443/1935/1985/8000 被占用），请点击「查看日志」排查。",
                        true
                    );
                }
            }
            catch (Exception ex)
            {
                AppendLog("[launcher:error] " + ex.Message);
                SetStatus(false, "启动失败", false, "启动失败", "启动失败：" + ex.Message, true);
            }
        }

        private void ApplyManualPublicUrl()
        {
            string raw = _publicUrlBox.Text.Trim().TrimEnd('/');
            if (!string.IsNullOrEmpty(raw) && !raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                MessageBox.Show("公网地址必须以 https:// 或 http:// 开头，例如 https://dispatch.example.com", "格式提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _publicBaseOverride = raw;
            try
            {
                Directory.CreateDirectory(_dataDir);
                File.WriteAllText(_publicUrlFile, raw, Encoding.UTF8);
            }
            catch { }
            UpdateUrls();
            PushPublicUrlToBackend(raw);
            Ui(() =>
            {
                _statusBanner.Text = string.IsNullOrEmpty(raw)
                    ? "已清空公网地址，二维码已恢复为当前网卡 HTTPS 地址。"
                    : "已应用公网地址并实时同步到网页二维码：" + raw;
            });
        }

        private void ToggleCloudflareTunnel()
        {
            if (_tunnelBusy) return;
            if (_tunnelProc != null && !_tunnelProc.HasExited)
            {
                KillProc(ref _tunnelProc);
                _publicBaseOverride = "";
                Ui(() => _publicUrlBox.Text = "");
                UpdateUrls();
                PushPublicUrlToBackend("");
                SetTunnelStatus(false, "未开启", false);
                AppendLog("[tunnel] 公网隧道已关闭。");
                return;
            }

            if (!_authEnabled)
            {
                var ans = MessageBox.Show(
                    "开启公网隧道后，网页可通过互联网访问。\n是否同时开启「管理员登录 + 手机邀请凭证 + 推/拉流双 Token」以保护数据安全？（强烈推荐）",
                    "安全提醒",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (ans == DialogResult.Yes)
                {
                    _authEnabled = true;
                    SaveSecurityConfig();
                    RefreshAuthUi();
                    CopyToClipboard(_adminPass);
                    Task.Run(() =>
                    {
                        BootstrapAndStart(true);
                        StartCloudflareTunnel();
                    });
                    return;
                }
            }

            Task.Run(() => StartCloudflareTunnel());
        }

        private string FindOrDownloadCloudflared()
        {
            string localExe = Path.Combine(_toolsDir, "cloudflared.exe");
            if (File.Exists(localExe)) return localExe;

            string portableExe = Path.Combine(_exeDir, "tools", "cloudflared.exe");
            if (File.Exists(portableExe)) return portableExe;

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var p in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(p)) continue;
                try
                {
                    string candidate = Path.Combine(p.Trim(), "cloudflared.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            Directory.CreateDirectory(_toolsDir);
            AppendLog("[tunnel] 正在从 Cloudflare 官方下载 cloudflared.exe ...");
            Ui(() => _statusBanner.Text = "首次开启公网隧道，正在下载官方 cloudflared.exe（仅需一次）...");

            string tmp = localExe + ".tmp";
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "RemoteDispatchSystem");
                wc.DownloadFile(CloudflaredDownloadUrl, tmp);
            }
            if (File.Exists(localExe)) File.Delete(localExe);
            File.Move(tmp, localExe);
            AppendLog("[tunnel] cloudflared.exe 下载完成。");
            return localExe;
        }

        private void StartCloudflareTunnel()
        {
            _tunnelBusy = true;
            SetTunnelStatus(false, "准备中...", true);
            try
            {
                string cfExe = FindOrDownloadCloudflared();
                KillProc(ref _tunnelProc);

                bool urlFound = false;
                bool rateLimited = false;
                var psi = new ProcessStartInfo
                {
                    FileName = cfExe,
                    Arguments = "tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:" + HttpPort,
                    WorkingDirectory = _toolsDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                DataReceivedEventHandler handler = (s, e) =>
                {
                    if (string.IsNullOrEmpty(e.Data)) return;
                    AppendLog("[tunnel] " + e.Data);
                    if (e.Data.IndexOf("status 429", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        rateLimited = true;
                    }
                    if (!urlFound)
                    {
                        var m = TunnelUrlRegex.Match(e.Data);
                        if (m.Success)
                        {
                            urlFound = true;
                            string url = m.Value;
                            _publicBaseOverride = url;
                            Ui(() => _publicUrlBox.Text = url);
                            UpdateUrls();
                            PushPublicUrlToBackend(url);
                            SetTunnelStatus(true, "已连接", false);
                            Ui(() =>
                            {
                                _statusBanner.Text = "公网隧道已建立：" + url + "（免证书打开页面/指令/双向标注/拍照；跨网实时音视频流请配合 Tailscale 或 VPS/frp 转发 UDP 8000）";
                                _statusBanner.ForeColor = Color.FromArgb(134, 239, 172);
                            });
                        }
                    }
                };
                proc.OutputDataReceived += handler;
                proc.ErrorDataReceived += handler;
                proc.Exited += (s, e) =>
                {
                    if (!_closing)
                    {
                        SetTunnelStatus(false, "已断开", false);
                    }
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _tunnelProc = proc;
                _job.AddProcess(proc);

                for (int i = 0; i < 40 && !urlFound && !rateLimited && !proc.HasExited && !_closing; i++)
                {
                    Thread.Sleep(500);
                }

                if (!urlFound && !_closing)
                {
                    if (rateLimited)
                    {
                        KillProc(ref _tunnelProc);
                        SetTunnelStatus(false, "被限流(429)", false);
                        Ui(() => _statusBanner.Text = "Cloudflare 临时免费隧道当前返回 429（共享出口 IP 限流）。请稍后重试，或直接使用 Tailscale 异地组网（免费全功能，含 4G/5G 实时音视频）。");
                    }
                    else
                    {
                        SetTunnelStatus(false, "超时", false);
                        Ui(() => _statusBanner.Text = "公网隧道未能获取地址，请检查网络并查看日志，或改用 Tailscale 异地组网。");
                    }
                }
            }
            catch (Exception ex)
            {
                AppendLog("[tunnel:err] " + ex.Message);
                SetTunnelStatus(false, "失败", false);
                Ui(() => _statusBanner.Text = "开启公网隧道失败：" + ex.Message + "（建议改用 Tailscale 异地组网或手动填入公网地址）");
            }
            finally
            {
                _tunnelBusy = false;
            }
        }

        private void PushPublicUrlToBackend(string url)
        {
            try
            {
                string json = "{\"url\":\"" + url.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                PostLoopbackJson("http://127.0.0.1:" + HttpPort + "/api/internal/public-url", json, 2000);
            }
            catch (Exception ex)
            {
                AppendLog("[launcher] 同步公网地址失败: " + ex.Message);
            }
        }

        private void NotifyPlatformShutdown()
        {
            try
            {
                PostLoopbackJson("http://127.0.0.1:" + HttpPort + "/api/internal/shutdown", "{}", 1000);
            }
            catch { }
        }

        private static void PostLoopbackJson(string url, string json, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            byte[] bytes = Encoding.UTF8.GetBytes(json);
            req.ContentLength = bytes.Length;
            using (var s = req.GetRequestStream())
            {
                s.Write(bytes, 0, bytes.Length);
            }
            using (req.GetResponse()) { }
        }

        private string FindAppBrowser()
        {
            string[] candidates = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe")
            };
            foreach (var c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            return null;
        }

        private void OpenPlatformWindow()
        {
            string url = (_cloudMode && !string.IsNullOrEmpty(_cloudUrl))
                ? (_cloudUrl.TrimEnd('/') + "/")
                : ("http://localhost:" + HttpPort + "/");
            try
            {
                if (_browserProc != null && !_browserProc.HasExited)
                {
                    try
                    {
                        _browserProc.Refresh();
                        // Focus existing app window if possible; fallback to launching new window
                    }
                    catch { }
                }

                string browserExe = FindAppBrowser();
                if (!string.IsNullOrEmpty(browserExe))
                {
                    Directory.CreateDirectory(_browserProfileDir);
                    string args = "--app=" + url + " --user-data-dir=\"" + _browserProfileDir + "\" --no-first-run --no-default-browser-check --window-size=1360,860";
                    _browserProc = Process.Start(new ProcessStartInfo
                    {
                        FileName = browserExe,
                        Arguments = args,
                        UseShellExecute = false
                    });
                    AppendLog("[launcher] 已以独立应用窗口打开指挥台（退出本程序时将自动关闭）。");
                    return;
                }
            }
            catch (Exception ex)
            {
                AppendLog("[launcher] 独立窗口启动失败，改为默认浏览器打开: " + ex.Message);
            }
            OpenUrl(url);
        }

        private void ClosePlatformWindow()
        {
            var proc = _browserProc;
            _browserProc = null;
            if (proc == null) return;
            try
            {
                if (!proc.HasExited)
                {
                    proc.CloseMainWindow();
                    if (!proc.WaitForExit(1200))
                    {
                        proc.Kill();
                        proc.WaitForExit(1000);
                    }
                }
            }
            catch { }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private void ShutdownAll()
        {
            if (_closing) return;
            _closing = true;
            if (!_cloudMode)
            {
                NotifyPlatformShutdown();
                Thread.Sleep(350);
            }
            ClosePlatformWindow();
            KillProc(ref _tunnelProc);
            StopCoreProcesses();
            _job.Dispose();
        }

        private Process StartHiddenProcess(string fileName, string arguments, string workDir, Dictionary<string, string> envVars, string tag)
        {
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = workDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            if (envVars != null)
            {
                foreach (var kv in envVars) psi.EnvironmentVariables[kv.Key] = kv.Value;
            }
            var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
            p.OutputDataReceived += (s, e) => { if (!string.IsNullOrEmpty(e.Data)) AppendLog("[" + tag + "] " + e.Data); };
            p.ErrorDataReceived += (s, e) => { if (!string.IsNullOrEmpty(e.Data)) AppendLog("[" + tag + ":err] " + e.Data); };
            p.Start();
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            return p;
        }

        private void StopCoreProcesses()
        {
            KillProc(ref _nodeProc);
            KillProc(ref _srsProc);
        }

        private void KillProc(ref Process p)
        {
            var proc = p;
            p = null;
            if (proc == null) return;
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill();
                    proc.WaitForExit(2000);
                }
            }
            catch { }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private bool ProbeHttp(string url)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Timeout = 1000;
                req.ReadWriteTimeout = 1000;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300;
                }
            }
            catch
            {
                return false;
            }
        }

        private void CopyToClipboard(string text)
        {
            try
            {
                Clipboard.SetText(text);
                _statusBanner.Text = "已复制：" + text;
            }
            catch { }
        }

        private void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                AppendLog("[launcher:open] " + ex.Message);
            }
        }

        private void AddFirewallRules()
        {
            try
            {
                string cmd =
                    "netsh advfirewall firewall delete rule name=\"RemoteDispatchSystem TCP\" >nul 2>&1 & " +
                    "netsh advfirewall firewall delete rule name=\"RemoteDispatchSystem UDP\" >nul 2>&1 & " +
                    "netsh advfirewall firewall add rule name=\"RemoteDispatchSystem TCP\" dir=in action=allow protocol=TCP localport=8088,8443,1935,8000 & " +
                    "netsh advfirewall firewall add rule name=\"RemoteDispatchSystem UDP\" dir=in action=allow protocol=UDP localport=8000";

                var psi = new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = "/c " + cmd,
                    Verb = "runas",
                    UseShellExecute = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                var p = Process.Start(psi);
                if (p != null)
                {
                    p.WaitForExit(10000);
                    AppendLog("[launcher] 已配置防火墙放行规则 (TCP 8088/8443/1935/8000, UDP 8000)。");
                    _statusBanner.Text = "防火墙端口放行规则已应用（如手机仍无法连接，请检查路由 AP 隔离或改用 Tailscale/公网隧道）。";
                }
            }
            catch (Exception ex)
            {
                AppendLog("[launcher:fw] " + ex.Message);
            }
        }
    }
}
