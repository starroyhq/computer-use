import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import HostCore

/// 服务所处的阶段；决定菜单栏图标和设置窗口里的状态。
enum ServiceState {
    case stopped, starting, ready, paused, failed, needsPermissions, installing
}

/// 设置窗口读取的宿主状态与可以执行的操作。
protocol HostContext: AnyObject {
    var paths: HostPaths { get }
    var serviceState: ServiceState { get }
    var serviceStatus: String { get }
    var isRunning: Bool { get }
    var clients: [ClientRecord] { get }
    var clientGrantState: ClientGrantState { get }
    var httpEnabled: Bool { get }
    var httpStatus: String? { get }
    var controlledAppCount: Int { get }
    var permissionsGranted: Bool { get }
    var updates: UpdateController { get }
    func pauseActions()
    func resumeActions()
    func emergencyStop()
    func restartServices()
    func revokeClient(_ id: String)
    func grantAllApps(_ id: String)
    func setHTTPEnabled(_ enabled: Bool)
    func requestPermissions()
    func installCLI()
    func copyConfiguration()
    func quitForUpdate()
}

final class HostApplication: NSObject, NSApplicationDelegate, NSMenuDelegate, HostContext {
    let paths = HostPaths(resources: HostApplication.resourceDirectory())
    private(set) lazy var updates = UpdateController(paths: paths)
    private var item: NSStatusItem!
    private let statusLine = NSMenuItem(title: tr(.statusNotStarted), action: nil, keyEquivalent: "")
    private var pauseItem: NSMenuItem!
    private var stopItem: NSMenuItem!
    private var updateItem: NSMenuItem!
    private var settings: SettingsWindowController?
    private var lock: HostLock?
    private let backgroundLaunch: Bool
    private lazy var startupStore = HostStartupStore(directory: paths.data)
    private var startupLifecycle: HostStartupLifecycle?
    private var statePersistenceFailed = false
    private var terminating = false
    private var driver: Process?
    private var runtime: Process?
    private var liveness: FileHandle?
    private var input: FileHandle?
    private var output: FileHandle?
    private var startupTimer: Timer?
    private var generation = UUID()
    private var running = false
    private var stopping = false
    private var quittingForUpdate = false
    private var recoveryObserver: NSObjectProtocol?
    private var recoveryRequest: HostFaultRecoveryRequest?
    private var recoveryLimiter = HostFaultRecoveryLimiter()
    private var alertActive = false
    // 审批请求队列；运行时回报请求已结束时，据此撤回排队中或正在显示的弹窗。
    private var approvals = ApprovalQueue()
    private var activeAlert: NSAlert?
    private let readerQueue = DispatchQueue(label: "com.starroy.computeruse.events")
    private var controlLease = ControlLease()
    private var clientGrants = ClientGrantTracker()
    private var clientGrantTimer: Timer?
    private var statusText = tr(.statusNotStarted)
    private lazy var statusCursorImage: NSImage? = {
        guard let image = NSImage(contentsOf: paths.resources.appendingPathComponent("menu-bar-icon.png")) else { return nil }
        image.size = NSSize(width: 18, height: 18)
        // Let AppKit tint the cursor for the current menu bar appearance.
        image.isTemplate = true
        return image
    }()

    private(set) var serviceState = ServiceState.stopped
    private(set) var clients: [ClientRecord] = []
    private(set) var httpEnabled = false
    private(set) var httpStatus: String?
    var isRunning: Bool { running }
    var clientGrantState: ClientGrantState { clientGrants.state }
    var controlledAppCount: Int { controlLease.counts.count }
    var permissionsGranted: Bool { AXIsProcessTrusted() && CGPreflightScreenCaptureAccess() }
    var serviceStatus: String {
        if serviceState == .ready, !controlLease.counts.isEmpty { return tr(.statusControlling, controlLease.counts.count) }
        return statusText
    }

    init(background: Bool = false) {
        backgroundLaunch = background
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        NSApp.mainMenu = Self.mainMenu()
        buildMenu()
        do {
            lock = try HostLock(directory: paths.data)
            guard let process = HostProcessIdentity.read(), let session = HostStartup.session() else {
                throw StartupFailure.invalidState
            }
            let previous = try startupStore.read()
            guard HostStartupPolicy.oldWorkersExited(previous) else { throw StartupFailure.unsafeState }
            startupLifecycle = HostStartupLifecycle(process: process, sessionID: session.id, previous: previous)
            try startupStore.write(startupLifecycle!.state)
            recoveryObserver = HostFaultRecoveryIPC.observeRequests(current: process) { [weak self] in self?.recoverFault($0) }
        } catch {
            setStatus(error.localizedDescription, state: .failed)
            if !backgroundLaunch { Alerts.show(tr(.failureLaunchTitle), error.localizedDescription) }
            NSApp.terminate(nil)
            return
        }
        updates.host = self
        updates.onChange = { [weak self] in self?.stateChanged() }
        updates.start()
        if let blocked = startupLifecycle?.state.blockedReason {
            setStatus(tr(blocked == .paused ? .statusPausedPersistent : .statusStoppedPersistent), state: blocked == .paused ? .paused : .stopped)
        } else {
            startServices()
        }
        // 只在需要处理时打开设置窗口（首次安装或权限缺失）；平时只在菜单栏运行。
        if !backgroundLaunch && !HostStartup.isLoginItemLaunch && (!permissionsGranted || startupLifecycle?.state.autoStartBlocked == true) {
            showSettings(.status)
        }
    }

    // 发行版只使用 App 自带的资源：同一用户的其他进程可以用 launchctl setenv 注入环境变量，
    // 若仍接受覆盖，持有辅助功能和屏幕录制权限的宿主就会启动任意程序。
    private static func resourceDirectory() -> URL {
        #if CU_RESOURCES_OVERRIDE
        if let override = ProcessInfo.processInfo.environment["CU_RESOURCES_DIR"] {
            return URL(fileURLWithPath: override)
        }
        #endif
        return Bundle.main.resourceURL!
    }

    // MARK: 菜单与状态图标

    /// 菜单栏 App 没有自己的菜单栏，但设置窗口仍需要 ⌘W、⌘Q 和复制等快捷键。
    private static func mainMenu() -> NSMenu {
        let main = NSMenu()
        let app = NSMenu()
        app.addItem(withTitle: tr(.menuSettings), action: #selector(HostApplication.openSettings), keyEquivalent: ",")
        app.addItem(.separator())
        app.addItem(withTitle: tr(.menuQuit), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let window = NSMenu(title: "Window")
        window.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        for submenu in [app, edit, window] {
            let entry = NSMenuItem()
            entry.submenu = submenu
            main.addItem(entry)
        }
        return main
    }

    private func buildMenu() {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        statusLine.isEnabled = false
        menu.addItem(statusLine)
        menu.addItem(.separator())
        add(tr(.menuSettings), #selector(openSettings), to: menu, key: ",")
        pauseItem = add(tr(.menuPause), #selector(togglePause), to: menu)
        stopItem = add(tr(.menuEmergencyStop), #selector(emergencyStopFromMenu), to: menu, key: "!")
        add(tr(.menuRestart), #selector(restartFromMenu), to: menu)
        menu.addItem(.separator())
        updateItem = add("", #selector(showAvailableUpdate), to: menu)
        updateItem.isHidden = true
        add(tr(.menuCheckUpdates), #selector(checkForUpdates), to: menu)
        menu.addItem(.separator())
        add(tr(.menuQuit), #selector(quit), to: menu, key: "q")
        item.menu = menu
        refreshMenu()
    }

    @discardableResult private func add(_ title: String, _ action: Selector, to menu: NSMenu, key: String = "") -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: key)
        entry.target = self
        menu.addItem(entry)
        return entry
    }

    func menuNeedsUpdate(_ menu: NSMenu) { refreshMenu() }

    private func refreshMenu() {
        guard item != nil else { return }
        statusLine.title = serviceStatus
        pauseItem.title = serviceState == .paused ? tr(.menuResume) : tr(.menuPause)
        pauseItem.isEnabled = running || serviceState == .paused
        stopItem.isEnabled = running || serviceState == .starting
        if let check = updates.announced {
            updateItem.title = tr(.menuUpdateAvailable, check.latest)
            updateItem.isHidden = false
        } else {
            updateItem.isHidden = true
        }
        refreshIcon()
    }

    private func refreshIcon() {
        let symbol: String
        switch serviceState {
        case .starting, .installing: symbol = "hourglass"
        case .ready: symbol = controlLease.counts.isEmpty ? "cursorarrow.rays" : "cursorarrow.click.2"
        case .paused: symbol = "pause.circle"
        case .failed, .needsPermissions: symbol = "exclamationmark.triangle"
        case .stopped: symbol = "stop.circle"
        }
        let description = tr(.statusItemAccessibility, serviceStatus)
        guard let button = item.button else { return }
        if serviceState == .ready, let image = statusCursorImage {
            button.image = image
            button.title = ""
        } else if let image = NSImage(systemSymbolName: symbol, accessibilityDescription: description) {
            image.isTemplate = true
            button.image = image
            button.title = ""
        } else {
            button.image = nil
            button.title = "CU"
        }
        button.toolTip = description
        button.setAccessibilityLabel(description)
    }

    @discardableResult private func setStatus(_ text: String, state: ServiceState? = nil) -> Bool {
        if let state, startupLifecycle != nil, !statePersistenceFailed {
            let phase: StartupPhase
            switch state {
            case .starting: phase = .starting
            case .ready: phase = .ready
            case .paused: phase = .paused
            case .stopped: phase = .stopped
            case .failed: phase = .failed
            case .needsPermissions: phase = .permissionsRequired
            case .installing: phase = .exited
            }
            var workers: [HostProcessIdentity] = []
            for child in [driver, runtime].compactMap({ $0 }) where child.isRunning {
                if let identity = HostProcessIdentity.read(pid: child.processIdentifier) { workers.append(identity) }
                else if kill(child.processIdentifier, 0) == 0 || errno != ESRCH {
                    stateStoreFailed()
                    return false
                }
            }
            startupLifecycle?.trackWorkers(workers)
            guard startupLifecycle?.transition(phase) == true else { return false }
            do { try startupStore.write(startupLifecycle!.state) }
            catch { stateStoreFailed(); return false }
        }
        statusText = text
        if let state { serviceState = state }
        if let state, let request = recoveryRequest {
            let code: String?
            switch state {
            case .ready: code = "ready"
            case .paused: code = "paused"
            case .stopped: code = "stopped"
            case .failed: code = "recovery_failed"
            case .needsPermissions: code = "permissions_required"
            case .installing: code = "stopped"
            case .starting: code = nil
            }
            if let code { recoveryRequest = nil; HostFaultRecoveryIPC.reply(request, result: code) }
        }
        stateChanged()
        return true
    }

    private func stateStoreFailed() {
        statePersistenceFailed = true
        startupLifecycle?.cancelRestart()
        if !stopping { stopServices(message: tr(.failureStartupState), state: .failed) }
        else { statusText = tr(.failureStartupState); serviceState = .failed; stateChanged() }
    }

    private func persistBlock(_ reason: StartupBlock) -> Bool {
        startupLifecycle?.block(reason)
        guard let state = startupLifecycle?.state else { return false }
        do { try startupStore.write(state); return true }
        catch { stateStoreFailed(); return false }
    }

    /// Only local UI actions call this. A launch, Reopen, login item or updater cannot clear a user's stop.
    private func clearBlock() -> Bool {
        guard var next = startupLifecycle else { return false }
        next.resume()
        do {
            try startupStore.write(next.state)
            startupLifecycle = next
            statePersistenceFailed = false
            return true
        } catch { stateStoreFailed(); return false }
    }

    private func stateChanged() {
        refreshMenu()
        settings?.refresh()
    }

    // MARK: 设置窗口

    func showSettings(_ pane: SettingsPane? = nil) {
        if settings == nil { settings = SettingsWindowController(context: self) }
        settings?.show(pane)
    }

    @objc func openSettings() { showSettings() }
    @objc private func showAvailableUpdate() { showSettings(.updates) }
    @objc private func checkForUpdates() {
        showSettings(.updates)
        updates.check(manual: true)
    }

    // 再次打开 App 时回到设置窗口；菜单栏图标被隐藏或不可用时也能找到它。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showSettings()
        return false
    }

    // MARK: 系统权限

    func requestPermissions() {
        AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        _ = CGRequestScreenCaptureAccess()
        if !running { setStatus(tr(.statusReopenAfterGrant)) }
        Alerts.show(tr(.permissionsTitle), tr(.permissionsBody))
    }

    // MARK: 服务

    private func startServices() {
        guard driver == nil, runtime == nil, !stopping, !terminating,
              !statePersistenceFailed, startupLifecycle?.state.autoStartBlocked != true else { return }
        guard permissionsGranted else {
            setStatus(tr(.statusPermissionsNeeded), state: .needsPermissions)
            return
        }
        do {
            try paths.validateResources()
            // No unowned socket is unlinked: a live endpoint indicates another owner.
            for path in [paths.driverSocket, paths.runtimeSocket] {
                try LocalSocket.removeStale(path: path)
            }
            let token = UUID()
            clearClientGrant()
            generation = token
            let process = Process()
            process.executableURL = paths.driver
            process.arguments = paths.driverArguments
            process.environment = paths.childEnvironment(from: ProcessInfo.processInfo.environment)
            let parentLiveness = Pipe()
            process.standardInput = parentLiveness
            // Driver logs may contain UI content. Do not persist or relay them by default.
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { [weak self] _ in
                DispatchQueue.main.async { self?.childExited(token: token, child: tr(.childDriver)) }
            }
            try process.run()
            try? parentLiveness.fileHandleForReading.close()
            liveness = parentLiveness.fileHandleForWriting
            driver = process
            guard setStatus(tr(.statusStartingDriver), state: .starting) else { return }
            let deadline = Date().addingTimeInterval(15)
            startupTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] timer in
                guard let self, self.generation == token else { timer.invalidate(); return }
                do {
                    if try LocalSocket.acceptsConnections(path: self.paths.driverSocket) {
                        timer.invalidate(); self.startupTimer = nil
                        try self.startRuntime(token: token)
                    } else if Date() > deadline {
                        timer.invalidate(); self.fail(tr(.failureDriverTimeout))
                    }
                } catch { timer.invalidate(); self.fail(error.localizedDescription) }
            }
        } catch { fail(error.localizedDescription) }
    }

    private func startRuntime(token: UUID) throws {
        let process = Process()
        let incoming = Pipe(), outgoing = Pipe()
        process.executableURL = paths.node
        process.arguments = paths.runtimeArguments
        process.environment = paths.childEnvironment(from: ProcessInfo.processInfo.environment)
        process.standardInput = incoming
        process.standardOutput = outgoing
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { self?.childExited(token: token, child: tr(.childRuntime)) }
        }
        try process.run()
        runtime = process
        // The parent must not retain the worker's pipe ends, or EOF is hidden.
        try incoming.fileHandleForReading.close()
        try outgoing.fileHandleForWriting.close()
        input = incoming.fileHandleForWriting
        output = outgoing.fileHandleForReading
        // 先声明本宿主能显示的新审批弹窗：运行时只向声明过的宿主发送这些事件，开始读控制命令时第一条就是它。
        // 写入失败说明运行时已经退出，由退出处理停止服务。
        try? input?.write(contentsOf: HostControl.encode("host_features", features: HostControl.features))
        guard setStatus(tr(.statusStartingRuntime), state: .starting) else { return }
        let handle = outgoing.fileHandleForReading
        readerQueue.async { [weak self] in
            var framer = LineFramer()
            do {
                while true {
                    let chunk = try HostEventReader.readChunk(from: handle)
                    if chunk.isEmpty { break }
                    for line in try framer.consume(chunk) {
                        let event = try HostEvent.parse(line)
                        DispatchQueue.main.async {
                            guard let self, self.generation == token, !self.stopping else { return }
                            self.handle(event)
                        }
                    }
                }
            } catch {
                DispatchQueue.main.async {
                    guard let self, self.generation == token, !self.stopping else { return }
                    self.fail(tr(.failureReadEvents, error.localizedDescription))
                }
            }
        }
        startupTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self] _ in
            guard let self, self.generation == token, !self.running else { return }
            self.fail(tr(.failureRuntimeTimeout))
        }
    }

    private func childExited(token: UUID, child: String) {
        guard generation == token, !stopping else { return }
        fail(tr(.failureChildExited, child))
    }

    private func handle(_ event: HostEvent) {
        switch event.event {
        case "ready":
            guard startupLifecycle?.state.autoStartBlocked != true, !statePersistenceFailed else { return }
            startupTimer?.invalidate(); startupTimer = nil
            running = true
            setStatus(tr(.statusReady), state: .ready)
        case "status":
            let message = String((event.message ?? "").prefix(200))
            // 运行时的状态消息目前只报告本机 HTTP 监听结果，显示在“接入”分区。
            if message.hasPrefix("Local MCP: ") || message.hasPrefix("HTTP listener") {
                httpStatus = message
                if message.hasPrefix("HTTP listener") { httpEnabled = false }
                stateChanged()
            } else {
                setStatus(String(message.prefix(120)))
            }
        case "fatal": fail(event.message ?? tr(.failureRuntime))
        case "clients":
            let snapshot = clientGrants.visibleClients(event.clients ?? [])
            if let operation = event.operation {
                // The event reader already rejects old generations. A late same-generation result may
                // refresh the authoritative list, but cannot turn a timed-out operation into success.
                if clientGrants.receive(operation, clients: snapshot, generation: generation) {
                    clientGrantTimer?.invalidate(); clientGrantTimer = nil
                }
            }
            clients = snapshot
            stateChanged()
        case "pair_request", "foreground_request", "grant_request":
            approvals.enqueue(event)
            presentNextAlert()
        case "decision_finished":
            // 请求已结束（批准、拒绝或 60 秒过期）：排队中的弹窗不再显示；正在显示的直接撤回，且不再发送决定。
            guard let id = event.requestId else { return }
            let showing = approvals.activeID == id
            let withdrawn = approvals.finish(id)
            if showing { abortActiveAlert() }
            if withdrawn && event.approved != true { setStatus(tr(.statusRequestExpired)) }
        case "control_begin":
            guard let pid = event.pid else { return }
            if controlLease.begin(pid) { registerComputerControl(Int32(pid), true) }
            send("control_ready", pid: pid)
            stateChanged()
        case "control_end":
            guard let pid = event.pid else { return }
            if controlLease.end(pid) { registerComputerControl(Int32(pid), false) }
            stateChanged()
        default: break
        }
    }

    // MARK: 审批

    private func presentNextAlert() {
        // 取出即登记为当前请求：弹窗真正显示前收到结束通知也能撤回。
        guard !alertActive, !stopping, let event = approvals.activateNext() else { return }
        alertActive = true
        let token = generation
        // runModal 不能放进 GCD 主队列块：主队列是串行的，弹窗期间撤回通知、fatal 和子进程退出
        // 都会排在这个块后面，直到用户关掉弹窗。改由 run loop 计时器回调显示，模态期间主队列照常执行。
        let timer = Timer(timeInterval: 0, repeats: false) { [weak self] _ in self?.showApproval(event, token: token) }
        RunLoop.main.add(timer, forMode: .default)
        RunLoop.main.add(timer, forMode: .modalPanel)
    }

    static func pairingMessage(_ event: HostEvent) -> String {
        let apps = event.allApps == true ? tr(.approvalAllApps) : (event.appIds ?? []).joined(separator: "\n")
        return tr(.approvalPairBody, event.name ?? "", event.clientId ?? "",
                  apps.isEmpty ? tr(.approvalNone) : apps,
                  event.browser == true ? tr(.approvalAllowed) : tr(.approvalNotAllowed),
                  event.foreground == false ? tr(.approvalNotAllowed) : tr(.approvalForegroundAllowed))
    }

    /// Agent 发起的全应用授权请求：显示客户端名称、与客户端页一致的短标识和现有范围。
    static func grantRequestMessage(_ event: HostEvent) -> String {
        let apps = event.allApps == true ? tr(.approvalAllApps) : (event.appIds ?? []).joined(separator: "\n")
        let target = event.requestedAppId.map { "\n" + tr(.approvalRequestedApp, $0) } ?? ""
        return tr(.approvalGrantBody, event.name ?? "", ClientRecord.shortID(event.clientId ?? ""), target,
                  apps.isEmpty ? tr(.approvalNone) : apps)
    }

    static func grantDecisionCommand(for event: HostEvent, allowed: Bool) -> String {
        guard allowed else { return "grant_deny" }
        // 旧运行时不带 allApps。新版 grant_allow 只对尚在等待的请求有效。
        return event.allApps == nil ? "grant_all_apps" : "grant_allow"
    }

    private func showApproval(_ event: HostEvent, token: UUID) {
        defer {
            alertActive = false
            activeAlert = nil
            approvals.deactivate()
            presentNextAlert()
        }
        guard generation == token, !stopping, !approvals.activeWithdrawn else { return }
        let alert = NSAlert()
        switch event.event {
        case "pair_request":
            alert.messageText = tr(.approvalPairTitle)
            alert.informativeText = Self.pairingMessage(event)
        case "grant_request":
            alert.messageText = tr(.approvalGrantTitle)
            alert.informativeText = Self.grantRequestMessage(event)
        default:
            alert.messageText = tr(.approvalForegroundTitle)
            alert.informativeText = tr(.approvalForegroundBody, event.clientName ?? "", event.targetTitle ?? "", event.sessionId ?? "")
        }
        // 第一个按钮是默认按钮（回车）：默认拒绝，批准必须明确点击。
        alert.addButton(withTitle: tr(.approvalDeny))
        alert.addButton(withTitle: tr(.approvalAllow))
        activeAlert = alert
        NSApp.activate(ignoringOtherApps: true)
        let allowed = alert.runModal() == .alertSecondButtonReturn
        // 弹窗被撤回（请求已过期或已处理）时，运行时不再接受决定。
        guard generation == token, !stopping, !approvals.activeWithdrawn else { return }
        if event.event == "grant_request" {
            send(Self.grantDecisionCommand(for: event, allowed: allowed), clientID: event.clientId, requestID: event.requestId)
            return
        }
        let prefix = event.event == "pair_request" ? "pair" : "foreground"
        // 确认宿主已展示全应用范围，避免忽略新字段的旧宿主误批扩大授权。
        let allApps: Bool? = allowed && event.event == "pair_request" && event.allApps == true ? true : nil
        send("\(prefix)_\(allowed ? "allow" : "deny")", clientID: event.clientId, sessionID: event.sessionId, allApps: allApps)
    }

    // 只结束审批弹窗自己的模态循环，不影响同时打开的其他提示框；
    // 弹窗尚未进入模态循环时，由 approvals.activeWithdrawn 或 generation 阻止它显示。
    private func abortActiveAlert() {
        if let alert = activeAlert, NSApp.modalWindow === alert.window { NSApp.abortModal() }
    }

    @discardableResult private func send(_ command: String, clientID: String? = nil, sessionID: String? = nil, pid: Int? = nil, allApps: Bool? = nil, requestID: String? = nil, features: [String]? = nil) -> Bool {
        guard let input else { return false }
        do {
            try input.write(contentsOf: HostControl.encode(command, clientID: clientID, sessionID: sessionID, pid: pid, allApps: allApps, requestID: requestID, features: features))
            return true
        } catch { if !stopping { fail(tr(.failureSendControl)) }; return false }
    }

    // MARK: 控制

    func pauseActions() {
        guard running, serviceState == .ready else { return }
        guard persistBlock(.paused), send("pause") else { return }
        setStatus(tr(.statusPaused), state: .paused)
    }

    func resumeActions() {
        guard serviceState == .paused, !stopping, !terminating, clearBlock() else { return }
        if running {
            if send("resume") { setStatus(tr(.statusReady), state: .ready) }
        } else { startServices() }
    }

    func emergencyStop() {
        startupLifecycle?.cancelRestart()
        guard persistBlock(.stopped) else { return }
        // A stop during the one-second restart shutdown also cancels the queued restart.
        if stopping { setStatus(tr(.statusEmergencyStopped), state: .stopped) }
        else { stopServices(message: tr(.statusEmergencyStopped), state: .stopped) }
    }
    func restartServices() {
        guard !terminating, clearBlock() else { return }
        startupLifecycle?.requestRestart()
        if !stopping { stopServices(message: tr(.statusRestarting), state: .starting) }
    }

    /// Unlike the local Restart button this does not clear persistent user intent.
    private func recoverFault(_ request: HostFaultRecoveryRequest) {
        if let reason = startupLifecycle?.state.blockedReason {
            HostFaultRecoveryIPC.reply(request, result: reason.rawValue)
            return
        }
        guard !terminating, !quittingForUpdate, !statePersistenceFailed else {
            HostFaultRecoveryIPC.reply(request, result: "recovery_failed")
            return
        }
        guard permissionsGranted else {
            HostFaultRecoveryIPC.reply(request, result: "permissions_required")
            return
        }
        guard serviceState == .failed, recoveryRequest == nil else {
            HostFaultRecoveryIPC.reply(request, result: serviceState == .ready ? "ready" : serviceState == .starting ? "starting" : "recovery_failed")
            return
        }
        guard recoveryLimiter.admit(now: ProcessInfo.processInfo.systemUptime) else {
            HostFaultRecoveryIPC.reply(request, result: "recovery_limited")
            return
        }
        guard startupLifecycle?.requestFaultRecovery() == true else {
            HostFaultRecoveryIPC.reply(request, result: "recovery_failed")
            return
        }
        recoveryRequest = request
        // A failure may still be draining its old workers. Queue exactly one restart
        // after that shutdown, preserving emergency-stop cancellation of the queue.
        if stopping { setStatus(tr(.statusRestarting), state: .starting) }
        else { stopServices(message: tr(.statusRestarting), state: .starting) }
    }
    func revokeClient(_ id: String) {
        guard send("revoke", clientID: id) else { return }
        if clientGrants.revoke(id) { clientGrantTimer?.invalidate(); clientGrantTimer = nil }
        clients.removeAll { $0.id == id }
        stateChanged()
    }

    func grantAllApps(_ id: String) {
        guard running, !stopping, !terminating, !clientGrants.state.isPending,
              let client = clients.first(where: { $0.id == id }), client.canGrantAllApps else { return }
        let token = generation
        guard Alerts.confirm(tr(.clientsGrantTitle, client.name), tr(.clientsGrantBody), confirm: tr(.clientsGrantConfirm), defaultCancel: true) else { return }
        // A modal runs a nested event loop: stop, revoke or restart may have happened while it was open.
        guard generation == token, running, !stopping, !terminating,
              let current = clients.first(where: { $0.id == id }), current.hasSameGrant(as: client),
              let request = clientGrants.begin(client: current, generation: token) else { return }
        stateChanged()
        guard send("grant_all_apps", clientID: id, requestID: request.requestID) else {
            clientGrants.timeout(request)
            stateChanged()
            return
        }
        clientGrantTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self] _ in
            guard let self, self.generation == token, self.clientGrants.timeout(request) else { return }
            self.clientGrantTimer = nil
            self.stateChanged()
        }
    }

    private func clearClientGrant() {
        clientGrantTimer?.invalidate(); clientGrantTimer = nil
        clientGrants.reset()
    }

    func setHTTPEnabled(_ enabled: Bool) {
        guard running, enabled != httpEnabled else { return }
        httpEnabled = enabled
        httpStatus = nil
        send(enabled ? "http_enable" : "http_disable")
        stateChanged()
    }

    @objc private func togglePause() { serviceState == .paused ? resumeActions() : pauseActions() }
    @objc private func emergencyStopFromMenu() { emergencyStop() }
    @objc private func restartFromMenu() { restartServices() }

    private func fail(_ message: String) { stopServices(message: String(message.prefix(200)), state: .failed) }

    private func stopServices(message: String, state: ServiceState, completion: (() -> Void)? = nil) {
        guard !stopping else { return }
        stopping = true; running = false
        clearClientGrant()
        for pid in controlLease.endAll() { registerComputerControl(Int32(pid), false) }
        startupTimer?.invalidate(); startupTimer = nil
        approvals.removeAll()
        abortActiveAlert()
        send("stop")
        generation = UUID()
        httpEnabled = false; httpStatus = nil
        clients = []
        setStatus(message, state: state)
        // Give the runtime a bounded opportunity to release keys and close sessions.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self else { return }
            let childrenExited = self.terminateChildren()
            self.stopping = false
            completion?()
            if !childrenExited {
                self.startupLifecycle?.cancelRestart()
                self.setStatus(tr(.failureRuntime), state: .failed)
            }
            if !self.terminating && self.startupLifecycle?.takeRestart(childrenExited: childrenExited) == true {
                self.startServices()
            }
        }
    }

    @discardableResult private func terminateChildren() -> Bool {
        try? liveness?.close(); liveness = nil
        try? input?.close(); input = nil
        for child in [runtime, driver].compactMap({ $0 }) where child.isRunning {
            child.terminate()
            let deadline = Date().addingTimeInterval(0.15)
            while child.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
            if child.isRunning {
                kill(child.processIdentifier, SIGKILL)
                let killDeadline = Date().addingTimeInterval(0.5)
                while child.isRunning && Date() < killDeadline { Thread.sleep(forTimeInterval: 0.01) }
            }
        }
        // Retain any survivor, so neither automatic nor local restart can create a
        // second execution layer after a failed kill or an uninterruptible worker.
        if runtime?.isRunning != true { runtime = nil }
        if driver?.isRunning != true { driver = nil }
        try? output?.close(); output = nil
        return runtime == nil && driver == nil
    }

    // MARK: 接入

    func installCLI() {
        let fm = FileManager.default
        let link = CLIInstallation.link
        let directory = link.deletingLastPathComponent()
        do {
            guard fm.isExecutableFile(atPath: paths.cli.path) else { throw HostFailure.resourcesUnavailable }
            guard Alerts.confirm(tr(.cliTitle), tr(.cliBody, link.path), confirm: tr(.cliInstall)) else { return }
            try fm.createDirectory(at: directory, withIntermediateDirectories: true)
            if CLIInstallation.state(paths: paths) == .installed {
                Alerts.show(tr(.cliDone), link.path)
                return
            }
            // Never overwrite an existing binary, directory, or another symlink.
            try fm.createSymbolicLink(at: link, withDestinationURL: paths.cli)
            stateChanged()
            Alerts.show(tr(.cliDone), tr(.cliDoneBody, link.path))
        } catch {
            stateChanged()
            Alerts.show(tr(.cliFailed), error.localizedDescription)
        }
    }

    func copyConfiguration() {
        do {
            let text = try paths.stdioConfiguration()
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            Alerts.show(tr(.connectCopied), tr(.connectCopiedBody))
        } catch { Alerts.show(tr(.connectCopyFailed), error.localizedDescription) }
    }

    // MARK: 退出与更新

    func quitForUpdate() {
        quittingForUpdate = true
        NSApp.terminate(nil)
    }

    @objc private func quit() { NSApp.terminate(nil) }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        terminating = true
        clearClientGrant()
        startupLifecycle?.cancelRestart()
        if driver == nil && runtime == nil { return .terminateNow }
        if stopping {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { NSApp.reply(toApplicationShouldTerminate: true) }
        } else {
            let message = quittingForUpdate ? tr(.statusInstallingUpdate) : tr(.statusQuitting)
            stopServices(message: message, state: quittingForUpdate ? .installing : .stopped) {
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let recoveryObserver { DistributedNotificationCenter.default().removeObserver(recoveryObserver) }
        updates.stop()
        for pid in controlLease.endAll() { registerComputerControl(Int32(pid), false) }
        terminateChildren()
        if var lifecycle = startupLifecycle {
            lifecycle.transition(.exited)
            // Keep the last successfully persisted pause/stop if the filesystem is unavailable while exiting.
            try? startupStore.write(lifecycle.state)
        }
    }
}

/// `~/.local/bin/computer-use` 的安装状态。
enum CLIInstallation {
    enum State { case installed, missing, other }

    static var link: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/computer-use")
    }

    static func state(paths: HostPaths) -> State {
        let fm = FileManager.default
        if let destination = try? fm.destinationOfSymbolicLink(atPath: link.path) {
            return destination == paths.cli.path ? .installed : .other
        }
        return fm.fileExists(atPath: link.path) ? .other : .missing
    }
}

/// 提示框。只在 run loop 回调（按钮、菜单、计时器）里调用，不要在 GCD 主队列块里调用。
enum Alerts {
    static func show(_ title: String, _ message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: tr(.commonOK))
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    static func confirm(_ title: String, _ message: String, confirm: String, destructive: Bool = false, defaultCancel: Bool = false) -> Bool {
        let alert = confirmation(title, message, confirm: confirm, destructive: destructive, defaultCancel: defaultCancel)
        return runConfirmation(alert)
    }

    static func runConfirmation(_ alert: NSAlert) -> Bool {
        // A button has only one key equivalent. Keep Escape cancelling when
        // Return is assigned to Cancel, scoped to this modal window only.
        let cancel = alert.buttons[1]
        let monitor = cancel.keyEquivalent == "\r" ? NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard event.window === alert.window, NSApp.modalWindow === alert.window, event.keyCode == 53,
                  event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty else { return event }
            cancel.performClick(nil)
            return nil
        } : nil
        defer { if let monitor { NSEvent.removeMonitor(monitor) } }
        NSApp.activate(ignoringOtherApps: true)
        return alert.runModal() == .alertFirstButtonReturn
    }

    static func confirmation(_ title: String, _ message: String, confirm: String, destructive: Bool = false, defaultCancel: Bool = false) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        let button = alert.addButton(withTitle: confirm)
        button.hasDestructiveAction = destructive
        let cancel = alert.addButton(withTitle: tr(.commonCancel))
        if defaultCancel {
            button.keyEquivalent = ""
            cancel.keyEquivalent = "\r"
            alert.window.initialFirstResponder = cancel
        }
        return alert
    }

    /// 在 run loop 计时器里执行，适合从 GCD 回调里弹出模态框；只在默认模式触发，不叠在其他模态框上。
    static func later(_ work: @escaping () -> Void) {
        RunLoop.main.add(Timer(timeInterval: 0, repeats: false) { _ in work() }, forMode: .default)
    }
}

// 向系统登记该进程正在被控制。1 为登记，其它值撤销。符号缺失时标记失败，会话仍然继续。
private let registerComputerControl: (Int32, Bool) -> Void = {
    let path = "/System/Library/Frameworks/ApplicationServices.framework/Frameworks/HIServices.framework/HIServices"
    guard let handle = dlopen(path, RTLD_LAZY),
          let symbol = dlsym(handle, "_AXRegisterControlComputerAccess") else { return { _, _ in } }
    let register = unsafeBitCast(symbol, to: (@convention(c) (Int32, Int32) -> Void).self)
    return { pid, enabled in register(pid, enabled ? 1 : 0) }
}()
