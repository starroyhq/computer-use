using System.Diagnostics;
using System.Drawing;
using System.Text.Json;
using System.Windows.Forms;

namespace ComputerUse.WindowsHost;

internal sealed class HostApplication : ApplicationContext, ISettingsHost
{
    private readonly SettingsForm _window;
    private readonly NotifyIcon _tray;
    private readonly ToolStripMenuItem _pauseItem;
    private readonly ToolStripMenuItem _stopItem;
    private readonly ToolStripMenuItem _updateItem;
    private readonly Queue<JsonElement> _alerts = new();
    private readonly RegisteredWaitHandle? _showRegistration;
    private readonly RegisteredWaitHandle? _quitRegistration;
    private readonly RegisteredWaitHandle? _recoverRegistration;
    private readonly HostStartupStore _startup;
    private readonly bool _showStartupErrors;
    private bool _autoStartBlocked;
    private string _startupState = "starting";
    private HostRuntime? _runtime;
    private HostRuntime? _retiringRuntime;
    private bool _recovering;
    private bool _running;
    private bool _busy;
    private bool _exiting;
    private bool _paused;
    private int _controlRevision;
    private ApprovalDialog? _approvalDialog;
    private readonly HashSet<string> _pendingDecisions = new();
    private bool _httpEnabled;
    private string? _httpStatus;
    private string? _stopAfterStart;
    private string _status = L10n.T(Msg.StatusStarting);
    private IReadOnlyList<ClientInfo> _clients = Array.Empty<ClientInfo>();
    private sealed record GrantOperation(string RequestId, HostRuntime Source, CancellationTokenSource Timeout);
    private readonly Dictionary<string, GrantOperation> _grantOperations = new();
    private readonly Dictionary<string, ClientGrantState> _grantStates = new();
    private readonly HashSet<string> _revokedClients = new();
    public long GrantRevision { get; private set; }

    /// <param name="showWindow">登录时启动（--background）不打开窗口，只在托盘运行。</param>
    /// <param name="dataDirectory">托盘偏好与更新下载的位置；测试程序传入临时目录。</param>
    /// <param name="showSignal">再次启动程序时由新进程触发，已运行的实例据此打开设置窗口。</param>
    /// <param name="quitSignal">安装或卸载程序经 --quit 触发：先停止服务，再像菜单里选择“退出”一样退出。</param>
    internal HostApplication(bool showWindow = true, string? dataDirectory = null, WaitHandle? showSignal = null,
        WaitHandle? quitSignal = null, HostStartupStore? startup = null, WaitHandle? recoverSignal = null)
    {
        _startup = startup ?? new HostStartupStore(dataDirectory);
        _showStartupErrors = showWindow;
        // Opening the app (including after login or an update) only restores its
        // controls. A persisted pause/stop needs an explicit local recovery action.
        var blocked = HostStartup.BlockingCode(_startup.Read(), sameLiveProcess: false);
        _autoStartBlocked = blocked is not null;
        _paused = blocked == "paused";
        _status = L10n.T(blocked == "paused" ? Msg.StatusPaused : blocked is not null ? Msg.StatusEmergencyStopped : Msg.StatusStarting);
        PublishStartupState(blocked ?? "starting");
        var settings = new HostSettingsStore(dataDirectory ?? PrivateData.DirectoryPath);
        Updates = new UpdateService(AppContext.BaseDirectory, settings);
        _window = new SettingsForm(this);

        var menu = new ContextMenuStrip();
        menu.Items.Add(L10n.T(Msg.TraySettings), null, (_, _) => _window.ShowPage());
        menu.Items.Add(new ToolStripSeparator());
        _pauseItem = new ToolStripMenuItem(L10n.T(Msg.TrayPause), null, async (_, _) => await TogglePauseAsync());
        menu.Items.Add(_pauseItem);
        _stopItem = new ToolStripMenuItem(L10n.T(Msg.TrayEmergencyStop), null, async (_, _) => await EmergencyStopAsync());
        menu.Items.Add(_stopItem);
        menu.Items.Add(L10n.T(Msg.TrayRestart), null, async (_, _) => await RestartAsync());
        menu.Items.Add(new ToolStripSeparator());
        _updateItem = new ToolStripMenuItem("", null, (_, _) => _window.ShowPage(SettingsPage.Updates)) { Visible = false };
        menu.Items.Add(_updateItem);
        menu.Items.Add(L10n.T(Msg.TrayCheckUpdates), null, async (_, _) =>
        {
            _window.ShowPage(SettingsPage.Updates);
            await Updates.CheckAsync(manual: true);
        });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(L10n.T(Msg.TrayQuit), null, async (_, _) => await ExitAsync());
        menu.Opening += (_, _) => RefreshTray();
        _tray = new NotifyIcon { Icon = UiStyle.TrayIcon, Text = "Computer Use", Visible = true, ContextMenuStrip = menu };
        _tray.DoubleClick += (_, _) => _window.ShowPage();
        Updates.Changed += StateChanged;

        // Windows can cancel a logoff after querying the forms. Retire the worker
        // only when WinForms confirms the application or session is actually closing.
        _window.FormClosed += (_, _) =>
        {
            if (_exiting) return;
            BeginExit();
            // 注销或关机时只能在 UI 线程同步等待。把释放放到线程池执行并限时，
            // 否则 HostRuntime 的 await 需要回到这个被阻塞的 UI 线程，会互相等待。
            var runtime = _runtime;
            _runtime = null;
            if (runtime is not null)
            {
                try { Task.Run(() => runtime.DisposeAsync().AsTask()).Wait(TimeSpan.FromSeconds(10)); }
                catch { }
            }
            _tray.Dispose();
            ExitThread();
        };
        // 先创建窗口句柄：后台启动（不显示窗口）时，运行时事件与启动任务同样能投递到界面线程。
        _ = _window.Handle;
        if (showSignal is not null)
            _showRegistration = ThreadPool.RegisterWaitForSingleObject(showSignal, (_, _) => Post(() => _window.ShowPage(SettingsPage.Status)),
                null, Timeout.Infinite, executeOnlyOnce: false);
        if (quitSignal is not null)
            _quitRegistration = ThreadPool.RegisterWaitForSingleObject(quitSignal, (_, _) => Post(() => _ = ExitAsync()),
                null, Timeout.Infinite, executeOnlyOnce: true);
        if (recoverSignal is not null)
            _recoverRegistration = ThreadPool.RegisterWaitForSingleObject(recoverSignal, (_, _) => Post(() => _ = RecoverFaultAsync()),
                null, Timeout.Infinite, executeOnlyOnce: false);
        if (!_autoStartBlocked) Post(() => _ = StartAsync());
        Updates.Start();
        if (showWindow) _window.ShowPage(SettingsPage.Status);
        StateChanged();
    }

    // MARK: 设置窗口读取的状态

    public UpdateService Updates { get; }
    public string ServiceStatus => _status;
    public bool IsRunning => _running && _runtime is not null;
    public bool IsPaused => _paused;
    public bool IsBusy => _busy;
    public string? PipeName => IsRunning ? _runtime!.PipeName : null;
    public IReadOnlyList<ClientInfo> Clients => _clients;
    public ClientGrantState GrantState(string clientId) => _grantStates.GetValueOrDefault(clientId);
    public bool HttpEnabled => _httpEnabled;
    public string? HttpStatus => _httpStatus;
    public string PackageRoot => AppContext.BaseDirectory;

    private void StateChanged()
    {
        RefreshTray();
        _window.RefreshAll();
    }

    private void RefreshTray()
    {
        var text = $"Computer Use · {_status}";
        _tray.Text = text.Length <= 63 ? text : "Computer Use";
        _tray.Icon = _running || _busy ? UiStyle.TrayIcon : SystemIcons.Warning;
        _pauseItem.Text = L10n.T(_paused ? Msg.TrayResume : Msg.TrayPause);
        _pauseItem.Enabled = !_busy && (IsRunning || _paused);
        _stopItem.Enabled = IsRunning || _busy;
        if (Updates.Announced is { } check)
        {
            _updateItem.Text = L10n.F(Msg.TrayUpdateAvailable, check.Latest);
            _updateItem.Visible = true;
        }
        else _updateItem.Visible = false;
    }

    private void SetStatus(string value)
    {
        _status = value.Length > 160 ? value[..160] : value;
        StateChanged();
    }

    private void Post(Action action)
    {
        if (_window.IsDisposed) return;
        try { _window.BeginInvoke(action); }
        catch (InvalidOperationException) { }
    }

    // MARK: 服务

    private void PublishStartupState(string state)
    {
        _startupState = state;
        _startup.Write(state, _autoStartBlocked, state is "ready" or "paused" ? _runtime?.PipeName : null);
    }

    private void PublishExitState()
    {
        // A generic exit must not erase the user's earlier pause/emergency stop.
        try { PublishStartupState(_autoStartBlocked ? (_startupState == "paused" ? "paused" : "stopped") : "exited"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private async Task StartAsync()
    {
        if (_busy || _runtime is not null || _retiringRuntime is not null || _exiting || _autoStartBlocked) return;
        GrantRevision++;
        _busy = true;
        SetStatus(L10n.T(Msg.StatusStartingRuntime));
        HostRuntime? next = null;
        try
        {
            PublishStartupState("starting");
            next = new HostRuntime(message => PostEvent(next, message));
            _runtime = next;
            await next.StartAsync();
            if (_stopAfterStart is null && !_exiting && !_autoStartBlocked)
            {
                _running = true;
                _paused = false;
                // StartAsync completes only after the listener and discovery file exist.
                PublishStartupState("ready");
                SetStatus(L10n.T(Msg.StatusReady));
            }
        }
        catch (Exception error)
        {
            _runtime = null;
            _running = false;
            if (next is not null) await RetireRuntimeAsync(next);
            try { PublishStartupState(_autoStartBlocked ? (_startupState == "paused" ? "paused" : "stopped") : "failed"); }
            catch (Exception failure) when (failure is IOException or UnauthorizedAccessException) { }
            SetStatus(L10n.F(Msg.StatusStartFailed, error.Message));
            if (_showStartupErrors && !_recovering)
            {
                _window.ShowPage(SettingsPage.Status);
                MessageBox.Show(_window, error.Message, L10n.T(Msg.FailureLaunchTitle), MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
        finally
        {
            _busy = false;
            StateChanged();
            if (_stopAfterStart is { } stopStatus)
            {
                _stopAfterStart = null;
                await StopAsync(stopStatus);
            }
        }
    }

    private void PostEvent(HostRuntime? source, JsonElement message) =>
        Post(() => { if (ReferenceEquals(_runtime, source) && !_exiting) HandleEvent(message); });

    private void HandleEvent(JsonElement message)
    {
        if (!message.TryGetProperty("event", out var eventValue)) return;
        switch (eventValue.GetString())
        {
            case "ready":
                // Worker readiness precedes pipe publication. StartAsync owns the
                // lifecycle transition; late ready events cannot undo pause/stop.
                break;
            case "status":
                var status = String(message, "message");
                // 运行时的状态消息目前只报告本机 HTTP 监听结果，显示在“接入”页。
                if (status.StartsWith("Local MCP: ", StringComparison.Ordinal) || status.StartsWith("HTTP listener", StringComparison.Ordinal))
                {
                    _httpStatus = status.Length > 200 ? status[..200] : status;
                    if (status.Contains("could not start", StringComparison.OrdinalIgnoreCase)) _httpEnabled = false;
                    StateChanged();
                }
                else SetStatus(status);
                break;
            case "fatal": _ = FailAsync(L10n.F(Msg.StatusRuntimeFault, String(message, "message"))); break;
            case "clients":
                _clients = ParseClients(message).Where(client => !_revokedClients.Contains(client.Id)).ToArray();
                FinishGrantAllApps(message);
                StateChanged();
                break;
            case "pair_request":
            case "foreground_request":
            case "grant_request":
                _pendingDecisions.Add(RequestKey(message));
                _alerts.Enqueue(message);
                PresentNextAlert();
                break;
            case "decision_finished":
                var requestId = String(message, "requestId");
                if (!_pendingDecisions.Remove(requestId)) break;
                SetStatus(message.TryGetProperty("approved", out var approved) && approved.ValueKind == JsonValueKind.True
                    ? L10n.T(Msg.StatusApproved) : L10n.T(Msg.StatusRequestInvalid));
                if (_approvalDialog?.RequestId == requestId) _approvalDialog.Withdraw();
                PresentNextAlert();
                break;
            default: _ = FailAsync(L10n.T(Msg.StatusUnknownEvent)); break;
        }
    }

    /// <summary>客户端列表与授权范围只用于展示；旧版运行时不发送授权字段。</summary>
    private static IReadOnlyList<ClientInfo> ParseClients(JsonElement message)
    {
        if (!message.TryGetProperty("clients", out var clients) || clients.ValueKind != JsonValueKind.Array) return Array.Empty<ClientInfo>();
        var result = new List<ClientInfo>();
        foreach (var client in clients.EnumerateArray())
        {
            if (client.ValueKind != JsonValueKind.Object) continue;
            var id = String(client, "id");
            if (id.Length == 0) continue;
            var name = String(client, "name");
            var apps = client.TryGetProperty("appIds", out var values) && values.ValueKind == JsonValueKind.Array
                ? values.EnumerateArray().Where(value => value.ValueKind == JsonValueKind.String).Select(value => value.GetString() ?? "").ToArray()
                : Array.Empty<string>();
            // A missing profile list means the host could not establish which connections are local.
            var profiles = client.TryGetProperty("profiles", out var names) && names.ValueKind == JsonValueKind.Array
                ? names.EnumerateArray().Where(value => value.ValueKind == JsonValueKind.String)
                    .Select(value => value.GetString()!).Where(AgentCommand.ValidProfile).ToArray() : null;
            long? lastUsedAt = client.TryGetProperty("lastUsedAt", out var lastUsed) && lastUsed.ValueKind == JsonValueKind.Number
                && lastUsed.TryGetInt64(out var milliseconds) && milliseconds >= 0 ? milliseconds : null;
            result.Add(new ClientInfo(id, name.Length <= 80 ? name : name[..80], apps, Flag(client, "allApps"),
                Flag(client, "browser"), Flag(client, "foreground"), profiles, lastUsedAt));
        }
        return result;
    }

    /// <summary>decision_finished 用来标识请求的字段：配对用客户端标识，前台用会话标识，全应用授权请求用请求标识。</summary>
    private static string RequestKey(JsonElement request) => String(request, String(request, "event") switch
    {
        "pair_request" => "clientId",
        "grant_request" => "requestId",
        _ => "sessionId",
    });

    /// <summary>与客户端页和 Agent 看到的 shortId 相同：客户端标识的前 8 位。不是凭据。</summary>
    internal static string ShortId(string clientId) => clientId.Length <= 8 ? clientId : clientId[..8];

    private void PresentNextAlert()
    {
        if (_approvalDialog is not null || _runtime is null || !_running) return;
        // Requests can expire while another dialog is being displayed.
        while (_alerts.TryPeek(out var queued) && !_pendingDecisions.Contains(RequestKey(queued))) _alerts.Dequeue();
        if (_alerts.Count == 0) return;
        var request = _alerts.Dequeue();
        var source = _runtime;
        var kind = String(request, "event");
        var isPair = kind == "pair_request";
        var isGrant = kind == "grant_request";
        var identifier = RequestKey(request);
        var grantClient = String(request, "clientId");
        if (identifier.Length == 0 || (isGrant && grantClient.Length == 0)) { _ = FailAsync(L10n.T(Msg.StatusMissingIdentifier)); return; }
        ApprovalDetails details;
        if (isGrant)
        {
            var paths = request.TryGetProperty("appIds", out var current) && current.ValueKind == JsonValueKind.Array
                ? current.EnumerateArray().Select(value => SettingsForm.DisplayAppId(value.GetString() ?? "")).ToArray() : Array.Empty<string>();
            var currentAllApps = request.TryGetProperty("allApps", out var allAppsValue)
                ? allAppsValue.ValueKind == JsonValueKind.True : _clients.Any(client => client.Id == grantClient && client.AllApps);
            var scope = currentAllApps ? L10n.T(Msg.ClientsAllApps)
                : paths.Length == 0 ? L10n.T(Msg.ApprovalNone) : string.Join("\n", paths);
            var sections = new List<ApprovalSection>();
            var requestedApp = String(request, "requestedAppId");
            if (requestedApp.Length > 0)
                sections.Add(new ApprovalSection(L10n.T(Msg.ApprovalTarget), SettingsForm.DisplayAppId(requestedApp)));
            sections.Add(new ApprovalSection(L10n.T(Msg.ApprovalGrantCurrent), scope));
            sections.Add(new ApprovalSection(L10n.T(Msg.ApprovalDesktopScope), L10n.T(Msg.ClientsAllApps), L10n.T(Msg.ApprovalAllAppsDetail)));
            sections.Add(new ApprovalSection(L10n.T(Msg.ApprovalForeground), L10n.T(Msg.ApprovalForegroundAllowed)));
            sections.Add(new ApprovalSection(L10n.T(Msg.ApprovalBehavior), L10n.T(Msg.ApprovalGrantOrigin)));
            details = new ApprovalDetails(L10n.T(Msg.ApprovalGrantTitle), String(request, "name"),
                L10n.T(Msg.ApprovalClientId), ShortId(grantClient), sections);
        }
        else if (isPair)
        {
            // 全应用权限单独说明；受限授权列出全部路径，由授权窗口换行和滚动展示。
            var allApps = Flag(request, "allApps");
            var paths = request.TryGetProperty("appIds", out var appIds) && appIds.ValueKind == JsonValueKind.Array
                ? appIds.EnumerateArray().Select(value => value.GetString() ?? "").ToArray() : Array.Empty<string>();
            var apps = string.Join("\n", paths);
            var foreground = request.TryGetProperty("foreground", out var foregroundValue) && foregroundValue.ValueKind == JsonValueKind.False
                ? L10n.T(Msg.ApprovalNotAllowed) : L10n.T(Msg.ApprovalForegroundAllowed);
            details = new ApprovalDetails(L10n.T(Msg.ApprovalPairTitle), String(request, "name"),
                L10n.T(Msg.ApprovalClientId), identifier, new[]
                {
                    allApps
                        ? new ApprovalSection(L10n.T(Msg.ApprovalDesktopScope), L10n.T(Msg.ClientsAllApps), L10n.T(Msg.ApprovalAllAppsDetail))
                        : new ApprovalSection(L10n.F(Msg.ApprovalPathCount, paths.Length), apps.Length == 0 ? L10n.T(Msg.ApprovalNone) : apps),
                    new ApprovalSection(L10n.T(Msg.ApprovalBrowser), Flag(request, "browser") ? L10n.T(Msg.ApprovalAllowed) : L10n.T(Msg.ApprovalNotAllowed)),
                    new ApprovalSection(L10n.T(Msg.ApprovalForeground), foreground),
                    new ApprovalSection(L10n.T(Msg.ApprovalLifetime), L10n.T(Msg.ApprovalPairLifetime)),
                    new ApprovalSection(L10n.T(Msg.ApprovalBehavior), L10n.T(Msg.ApprovalPairBehavior)),
                });
        }
        else details = new ApprovalDetails(L10n.T(Msg.ApprovalForegroundTitle), String(request, "clientName"),
            L10n.T(Msg.ApprovalSessionId), identifier, new[]
            {
                new ApprovalSection(L10n.T(Msg.ApprovalTarget), String(request, "targetTitle")),
                new ApprovalSection(L10n.T(Msg.ApprovalForeground), L10n.T(Msg.ApprovalSessionScope)),
            });
        var dialog = new ApprovalDialog(identifier, details);
        _approvalDialog = dialog;
        dialog.FormClosed += async (_, _) =>
        {
            _approvalDialog = null;
            if (!dialog.Withdrawn && ReferenceEquals(_runtime, source) && _running && _pendingDecisions.Contains(identifier))
            {
                var allow = dialog.DialogResult == DialogResult.Yes;
                // A successful pipe write is not an authorization result.
                SetStatus(L10n.T(Msg.StatusDecisionSent));
                try
                {
                    if (isGrant)
                    {
                        // New runtimes bind grant_allow to a live task request. Older hosts used the manual grant command.
                        var approve = request.TryGetProperty("allApps", out _) ? "grant_allow" : "grant_all_apps";
                        await source.SendControlAsync(allow ? approve : "grant_deny", clientId: grantClient, requestId: identifier);
                    }
                    else
                        // 明确确认已展示全应用范围；旧宿主不会发送此字段，运行时据此拒绝扩权。
                        await source.SendControlAsync(isPair ? (allow ? "pair_allow" : "pair_deny") : (allow ? "foreground_allow" : "foreground_deny"),
                            clientId: isPair ? identifier : null, sessionId: isPair ? null : identifier,
                            allApps: isPair && allow && Flag(request, "allApps") ? true : null);
                }
                catch { if (ReferenceEquals(_runtime, source)) await FailAsync(L10n.T(Msg.StatusSendDecisionFailed)); }
            }
            PresentNextAlert();
        };
        dialog.Show(_window);
    }

    private static string String(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : "";

    private static bool Flag(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;

    private async Task ControlAsync(string command, string status, string? clientId = null, string? sessionId = null)
    {
        if (!_running || _runtime is null) return;
        var source = _runtime;
        var revision = _controlRevision;
        try
        {
            await source.SendControlAsync(command, clientId, sessionId);
            if (ReferenceEquals(_runtime, source) && IsRunning && revision == _controlRevision) SetStatus(status);
        }
        catch { if (ReferenceEquals(_runtime, source)) await FailAsync(L10n.T(Msg.StatusSendControlFailed)); }
    }

    // MARK: 设置窗口与托盘菜单的操作

    public async Task TogglePauseAsync()
    {
        if (_busy || _exiting) return;
        if (!IsRunning && _paused && _autoStartBlocked)
        {
            await RestartAsync();
            return;
        }
        if (!IsRunning) return;
        var source = _runtime;
        var revision = ++_controlRevision;
        var resume = _paused;
        if (!resume)
        {
            _autoStartBlocked = true;
            try { PublishStartupState("paused"); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                await FailAsync(L10n.T(Msg.StatusSendControlFailed));
                return;
            }
        }
        await ControlAsync(resume ? "resume" : "pause", L10n.T(resume ? Msg.StatusReady : Msg.StatusPaused));
        if (IsRunning && ReferenceEquals(_runtime, source) && revision == _controlRevision)
        {
            _paused = !resume;
            _autoStartBlocked = !resume;
            try { PublishStartupState(resume ? "ready" : "paused"); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            { await FailAsync(L10n.T(Msg.StatusSendControlFailed)); }
        }
        StateChanged();
    }

    public Task EmergencyStopAsync()
    {
        _controlRevision++;
        _autoStartBlocked = true;
        // Persist before waiting for an in-flight start/stop. Failure to persist
        // must never prevent the actual emergency stop.
        try { PublishStartupState("stopped"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        return StopAsync(L10n.T(Msg.StatusEmergencyStopped));
    }
    public Task RestartServicesAsync() => RestartAsync();
    public Task RevokeAsync(string clientId)
    {
        if (!IsRunning || _exiting) return Task.CompletedTask;
        // Invalidate before sending: a grant acknowledgement already in flight
        // must not restore a revoked row or its successful-upgrade feedback.
        _revokedClients.Add(clientId);
        CancelGrant(clientId);
        _grantStates.Remove(clientId);
        _clients = _clients.Where(client => client.Id != clientId).ToArray();
        StateChanged();
        return ControlAsync("revoke", L10n.T(Msg.StatusRevoked), clientId: clientId);
    }

    public async Task GrantAllAppsAsync(string clientId, long revision)
    {
        if (revision != GrantRevision || !IsRunning || _busy || _exiting || _grantOperations.ContainsKey(clientId)) return;
        var client = _clients.FirstOrDefault(value => value.Id == clientId);
        if (client is null || (!client.AllApps && client.AppIds.Count == 0) || (client.AllApps && client.Foreground)) return;
        var operation = new GrantOperation(Guid.NewGuid().ToString(), _runtime!, new CancellationTokenSource());
        _grantOperations[clientId] = operation;
        _grantStates[clientId] = ClientGrantState.Pending;
        StateChanged();
        _ = WaitForGrantAllAppsAsync(clientId, operation);
        try { await operation.Source.SendControlAsync("grant_all_apps", clientId: clientId, requestId: operation.RequestId); }
        catch
        {
            // A partial pipe write has an unknown outcome. Only the persisted
            // runtime acknowledgement can prove that the grant was changed.
            if (CurrentGrant(clientId, operation)) CompleteGrant(clientId, ClientGrantState.Unconfirmed);
        }
    }

    private bool CurrentGrant(string clientId, GrantOperation operation) => IsRunning && !_exiting
        && ReferenceEquals(_runtime, operation.Source) && _grantOperations.GetValueOrDefault(clientId) == operation;

    private async Task WaitForGrantAllAppsAsync(string clientId, GrantOperation operation)
    {
        try { await Task.Delay(TimeSpan.FromSeconds(15), operation.Timeout.Token); }
        catch (OperationCanceledException) { return; }
        if (CurrentGrant(clientId, operation)) CompleteGrant(clientId, ClientGrantState.Unconfirmed);
    }

    private void FinishGrantAllApps(JsonElement message)
    {
        if (!message.TryGetProperty("operation", out var result) || result.ValueKind != JsonValueKind.Object
            || String(result, "command") != "grant_all_apps") return;
        var clientId = String(result, "clientId");
        if (!_grantOperations.TryGetValue(clientId, out var operation) || !CurrentGrant(clientId, operation)
            || String(result, "requestId") != operation.RequestId
            || !result.TryGetProperty("ok", out var ok) || ok.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return;
        var saved = _clients.Any(client => client.Id == clientId && client.AllApps && client.Foreground);
        var failed = result.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object
            ? String(error, "code") switch
            {
                "not_found" => ClientGrantState.Missing,
                "unavailable" => ClientGrantState.SaveFailed,
                _ => ClientGrantState.Failed
            } : ClientGrantState.Failed;
        CompleteGrant(clientId, ok.ValueKind == JsonValueKind.False ? failed
            : saved ? ClientGrantState.Succeeded : ClientGrantState.Unconfirmed);
    }

    private void CompleteGrant(string clientId, ClientGrantState state)
    {
        CancelGrant(clientId);
        _grantStates[clientId] = state;
        StateChanged();
    }

    private void CancelGrant(string clientId)
    {
        if (_grantOperations.Remove(clientId, out var operation))
        {
            operation.Timeout.Cancel();
            operation.Timeout.Dispose();
        }
    }

    private void ClearGrantOperations()
    {
        foreach (var operation in _grantOperations.Values)
        {
            operation.Timeout.Cancel();
            operation.Timeout.Dispose();
        }
        _grantOperations.Clear();
        _grantStates.Clear();
        _revokedClients.Clear();
    }

    public async Task SetHttpAsync(bool enabled)
    {
        if (!IsRunning || enabled == _httpEnabled)
        {
            StateChanged();
            return;
        }
        try
        {
            await _runtime!.SendControlAsync(enabled ? "http_enable" : "http_disable");
            _httpEnabled = enabled;
            _httpStatus = null;
            StateChanged();
        }
        catch { await FailAsync(L10n.T(Msg.StatusHttpFailed)); }
    }

    private async Task RestartAsync()
    {
        if (_busy || _exiting) return;
        _controlRevision++;
        // A later emergency stop must win while disposal is awaiting the worker.
        _autoStartBlocked = false;
        await StopAsync(L10n.T(Msg.StatusRestarting));
        if (_autoStartBlocked || _exiting) return;
        await StartAsync();
    }

    // An Agent may recover a fault, but only the local controls above can clear
    // a user hold. This entry never sends resume, approve, revoke, or an RPC.
    private async Task RecoverFaultAsync()
    {
        if (_recovering || _exiting || _autoStartBlocked || _startupState != "failed") return;
        _recovering = true;
        var revision = ++_controlRevision;
        try
        {
            var waiting = Stopwatch.StartNew();
            while (_busy && waiting.Elapsed < TimeSpan.FromSeconds(30) && !_exiting && !_autoStartBlocked && revision == _controlRevision)
                await Task.Delay(25);
            if (_busy || _exiting || _autoStartBlocked || revision != _controlRevision || _startupState != "failed") return;
            if (_runtime is not null || _retiringRuntime is not null) await StopAsync(L10n.T(Msg.StatusRestarting));
            if (_retiringRuntime is not null || _exiting || _autoStartBlocked || revision != _controlRevision) return;
            await StartAsync();
        }
        finally { _recovering = false; }
    }

    private Task FailAsync(string status)
    {
        if (!_autoStartBlocked) _startupState = "failed";
        return StopAsync(status);
    }

    private async Task RetireRuntimeAsync(HostRuntime runtime)
    {
        _retiringRuntime = runtime;
        try
        {
            await runtime.DisposeAsync();
            _retiringRuntime = null;
        }
        catch
        {
            // Keep the old runtime until a later attempt proves its process tree
            // has exited. An uncertain teardown must never overlap a new worker.
            if (!_autoStartBlocked) _startupState = "failed";
            SetStatus(L10n.F(Msg.StatusRuntimeFault, "Runtime processes have not exited; recovery is blocked."));
        }
    }

    private async Task StopAsync(string status)
    {
        GrantRevision++;
        ClearGrantOperations();
        if (_busy) { _stopAfterStart = status; return; }
        _busy = true;
        if (!_exiting)
        {
            try { PublishStartupState(_autoStartBlocked && _startupState == "paused" ? "paused"
                : _startupState == "failed" ? "failed" : "stopped"); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
        _running = false;
        _paused = false;
        _httpEnabled = false;
        _httpStatus = null;
        _clients = Array.Empty<ClientInfo>();
        _alerts.Clear();
        _pendingDecisions.Clear();
        _approvalDialog?.Withdraw();
        SetStatus(status);
        var current = _runtime ?? _retiringRuntime;
        _runtime = null;
        try { if (current is not null) await RetireRuntimeAsync(current); }
        finally
        {
            _busy = false;
            if (_retiringRuntime is not null && !_exiting)
            {
                try { PublishStartupState(_autoStartBlocked ? (_startupState == "paused" ? "paused" : "stopped") : "failed"); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            }
            if (_stopAfterStart is { } stopStatus)
            {
                _stopAfterStart = null;
                SetStatus(stopStatus);
            }
            StateChanged();
        }
    }

    private void BeginExit()
    {
        _controlRevision++;
        _exiting = true;
        PublishExitState();
        _showRegistration?.Unregister(null);
        _quitRegistration?.Unregister(null);
        _recoverRegistration?.Unregister(null);
        Updates.Dispose();
    }

    private async Task ExitAsync()
    {
        if (_exiting) return;
        BeginExit();
        await StopAsync(L10n.T(Msg.StatusQuitting));
        _tray.Dispose();
        _window.Dispose();
        ExitThread();
    }
}
