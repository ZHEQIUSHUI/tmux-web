import AppKit
import IOKit.ps
import WebKit

/// The tree and its three suns as the desktop background: a window on each display, under the icons
/// and every other window, showing the page of the home screen (app-scene/scene.html) in full.
/// It moves only on mains power while the desktop can be seen; otherwise it's a still picture that
/// follows the hour. The system's own wallpaper stays as it is underneath.
final class Wallpaper: NSObject, NSMenuDelegate {
  static let shared = Wallpaper()
  static var available: Bool { SceneView.page != nil }
  /// the choices, in the order of SEASONS and HOURS in src/web/moments.ts
  static let seasons = ["自动", "春", "夏", "秋", "冬"]
  static let hours = ["自动", "日出", "正午", "日落", "夜晚"]
  private static let movingPace = 30

  private let defaults = UserDefaults.standard
  private var screens: [Desktop] = []
  private var timer: Timer?

  private var on: Bool {
    get { defaults.bool(forKey: "wallpaper") }
    set { defaults.set(newValue, forKey: "wallpaper") }
  }
  private var season: Int { Self.pick(defaults.integer(forKey: "wallpaperSeason"), of: Self.seasons) }
  private var hour: Int { Self.pick(defaults.integer(forKey: "wallpaperHour"), of: Self.hours) }
  private static func pick(_ i: Int, of list: [String]) -> Int { list.indices.contains(i) ? i : 0 }

  /// at launch: as it was left
  func start() {
    NotificationCenter.default.addObserver(self, selector: #selector(rebuild), name: NSApplication.didChangeScreenParametersNotification, object: nil)
    let ws = NSWorkspace.shared.notificationCenter
    for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification, NSWorkspace.screensDidWakeNotification] {
      ws.addObserver(self, selector: #selector(setPace), name: name, object: nil)
    }
    rebuild()
  }

  @objc private func rebuild() {
    let wanted = on && Self.available ? NSScreen.screens : []
    // this comes for the Dock and the menu bar too: nothing to do for the picture then
    if wanted.map(\.frame) != screens.map(\.frame) {
      screens.forEach { $0.close() }
      screens = wanted.map { Desktop($0.frame) }
      screens.forEach { $0.pick(season, hour) }
    }
    timer?.invalidate()
    timer = nil
    guard !screens.isEmpty else { return }
    let t = Timer(timeInterval: 2, target: self, selector: #selector(setPace), userInfo: nil, repeats: true)
    t.tolerance = 1
    RunLoop.main.add(t, forMode: .common)
    timer = t
    setPace()
  }

  @objc private func setPace() {
    guard !screens.isEmpty else { return }
    let info = ProcessInfo.processInfo
    let saving = Self.onBattery() || info.isLowPowerModeEnabled || info.thermalState == .serious || info.thermalState == .critical
    let windows = saving ? [] : Self.windows()
    for s in screens {
      // without the menu bar and the Dock: a little always shines through those
      let area = NSScreen.screens.first { $0.frame == s.frame }?.visibleFrame ?? s.frame
      s.pace = saving || Self.covered(area, by: windows) ? 0 : Self.movingPace
    }
  }

  private static func onBattery() -> Bool {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(), let source = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() else { return false }
    return source as String == kIOPMBatteryPowerKey
  }

  /// Every ordinary window in sight, in the coordinates of NSScreen (these count from the main display's top).
  private static func windows() -> [CGRect] {
    guard let main = NSScreen.screens.first, let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return list.compactMap { w in
      guard w[kCGWindowLayer as String] as? Int == 0, (w[kCGWindowAlpha as String] as? Double ?? 1) > 0.9,
        let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return nil }
      return CGRect(x: r.minX, y: main.frame.maxY - r.maxY, width: r.width, height: r.height)
    }
  }

  /// Whether next to nothing of the desktop shows. The system itself never calls it hidden, with the menu
  /// bar see-through and the windows' corners round.
  static func covered(_ screen: CGRect, by windows: [CGRect]) -> Bool {
    let (across, down) = (32, 20)
    var open = 0
    for i in 0..<across {
      for j in 0..<down {
        let p = CGPoint(x: screen.minX + (CGFloat(i) + 0.5) / CGFloat(across) * screen.width, y: screen.minY + (CGFloat(j) + 0.5) / CGFloat(down) * screen.height)
        if !windows.contains(where: { $0.contains(p) }) { open += 1 }
      }
    }
    return open <= across * down / 25
  }

  // MARK: the menu

  func menuItem() -> NSMenuItem {
    let item = NSMenuItem(title: "桌面背景", action: nil, keyEquivalent: "")
    let menu = NSMenu(title: "桌面背景")
    menu.delegate = self
    menu.autoenablesItems = false
    item.submenu = menu
    return item
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    func add(_ title: String, _ action: Selector?, _ tag: Int = 0, checked: Bool = false, enabled: Bool = true) {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: "")
      i.target = self
      i.tag = tag
      i.state = checked ? .on : .off
      i.isEnabled = enabled
      menu.addItem(i)
    }
    add("使用动画背景", #selector(toggle), checked: on)
    menu.addItem(.separator())
    add("季节", nil, enabled: false)
    for (i, name) in Self.seasons.enumerated() { add(name, #selector(pickSeason(_:)), i, checked: i == season, enabled: on) }
    menu.addItem(.separator())
    add("时间", nil, enabled: false)
    for (i, name) in Self.hours.enumerated() { add(name, #selector(pickHour(_:)), i, checked: i == hour, enabled: on) }
    menu.addItem(.separator())
    add("用电池时画面静止，省电", nil, enabled: false)
  }

  @objc private func toggle() {
    on.toggle()
    rebuild()
  }
  @objc private func pickSeason(_ item: NSMenuItem) { choose("wallpaperSeason", item.tag) }
  @objc private func pickHour(_ item: NSMenuItem) { choose("wallpaperHour", item.tag) }
  private func choose(_ key: String, _ i: Int) {
    defaults.set(i, forKey: key)
    screens.forEach { $0.pick(season, hour) }
  }
}

/// One display's background.
private final class Desktop: NSObject, WKNavigationDelegate {
  let frame: CGRect
  private let window: NSWindow
  private let web: WKWebView
  private var choice = (0, 0)
  private var ready = false
  var pace = 0 { didSet { if pace != oldValue { run("scenePace(\(pace))") } } }

  init(_ frame: CGRect) {
    self.frame = frame
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    web = WKWebView(frame: CGRect(origin: .zero, size: frame.size), configuration: config)
    web.setValue(false, forKey: "drawsBackground")
    window = DesktopWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
    super.init()
    window.isReleasedWhenClosed = false
    window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)))
    window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
    window.ignoresMouseEvents = true
    window.isExcludedFromWindowsMenu = true
    window.canHide = false
    window.hasShadow = false
    window.isOpaque = false
    window.backgroundColor = .clear
    window.animationBehavior = .none
    window.setAccessibilityElement(false)
    window.contentView = web
    // the system's wallpaper until the picture is there
    window.alphaValue = 0
    window.setFrame(frame, display: false)
    window.orderFrontRegardless()
    web.navigationDelegate = self
    load()
  }

  func pick(_ season: Int, _ hour: Int) {
    choice = (season, hour)
    run("scenePick(\(season), \(hour))")
  }

  func close() {
    web.navigationDelegate = nil
    web.stopLoading()
    window.close()
  }

  private func load() {
    guard let page = SceneView.page, let wall = URL(string: "#wall", relativeTo: page) else { return }
    web.loadFileURL(wall.absoluteURL, allowingReadAccessTo: page)
  }

  private func run(_ js: String) {
    if ready { web.evaluateJavaScript("window.scenePace && (\(js), 0)") }
  }

  func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
    ready = true
    run("scenePick(\(choice.0), \(choice.1)), scenePace(\(pace))")
    NSAnimationContext.runAnimationGroup { $0.duration = 1; window.animator().alphaValue = 1 }
    // (no animation runs while the screen is locked)
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [window] in window.alphaValue = 1 }
  }

  func webViewWebContentProcessDidTerminate(_ web: WKWebView) {
    ready = false
    load()
  }
}

/// Stays where it's put, under the menu bar too, and never takes the keyboard.
private final class DesktopWindow: NSWindow {
  override func constrainFrameRect(_ rect: NSRect, to screen: NSScreen?) -> NSRect { rect }
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}
