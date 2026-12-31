import SwiftUI
import UIKit
import UserNotifications
import WebKit

/// The page of one server: a WKWebView kept alive while the server is open, so going to the
/// server list and back doesn't reload it.
@MainActor
final class WebPage: NSObject, ObservableObject {
  let web: WKWebView
  let serverID: UUID
  private(set) var loaded: URL?
  @Published var title = ""

  init(serverID: UUID) {
    self.serverID = serverID
    let config = WKWebViewConfiguration()
    // Each server keeps its own login and settings: cookies don't tell ports apart, and every
    // forwarded server is 127.0.0.1, so two tmux-webs would log each other out (both use tw_sid).
    config.websiteDataStore = WKWebsiteDataStore(forIdentifier: serverID)
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    config.defaultWebpagePreferences.preferredContentMode = .mobile
    web = WKWebView(frame: .zero, configuration: config)
    super.init()
    web.allowsBackForwardNavigationGestures = true
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.isOpaque = false
    web.backgroundColor = .systemBackground
    web.navigationDelegate = self
    web.uiDelegate = self
    // the page posts its alerts here (as in the Mac app); shown as notifications when you're not in the app
    config.userContentController.add(WeakHandler(self), name: "twNotify")
    if #available(iOS 16.4, *) { web.isInspectable = true }
    config.websiteDataStore.httpCookieStore.add(self)
  }

  /// The first load puts back the login saved by the app (WebKit writes cookies to disk only now
  /// and then: an app closed soon after logging in came back logged out).
  func load(_ url: URL) {
    loaded = url
    let store = web.configuration.websiteDataStore.httpCookieStore
    let saved = SavedLogin.read(serverID)
    guard !restored, !saved.isEmpty else {
      web.load(URLRequest(url: url))
      return
    }
    restored = true
    Task {
      let have = Set(await store.allCookies().map(\.name))
      for c in saved where !have.contains(c.name) { await store.setCookie(c) }
      web.load(URLRequest(url: url))
    }
  }

  private var restored = false

  func reload() {
    if web.url == nil, let loaded { web.load(URLRequest(url: loaded)) } else { web.reload() }
  }

  fileprivate func notify(_ n: [String: Any]) {
    guard UIApplication.shared.applicationState != .active else { return }
    let content = UNMutableNotificationContent()
    content.title = (n["title"] as? String) ?? "Banyan"
    content.body = (n["text"] as? String) ?? ""
    content.subtitle = (n["session"] as? String) ?? ""
    if let id = n["sessionId"] as? Int { content.userInfo = ["sessionId": id] }
    content.sound = (n["kind"] as? String) == "waiting" ? .default : nil
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
  }
}

extension WebPage: WKHTTPCookieStoreObserver {
  /// logged in or out: keep the login in the app's own file right away
  nonisolated func cookiesDidChange(in store: WKHTTPCookieStore) {
    Task { @MainActor in
      let cookies = await store.allCookies()
      SavedLogin.write(serverID, cookies.filter { $0.expiresDate != nil })
    }
  }
}

/// A server's lasting cookies (the login, tw_sid), in a file only this app can read.
enum SavedLogin {
  private static func file(_ id: UUID) -> URL {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("logins")
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent(id.uuidString + ".plist")
  }

  static func read(_ id: UUID) -> [HTTPCookie] {
    guard let data = try? Data(contentsOf: file(id)),
          let list = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [[String: Any]] else { return [] }
    return list.compactMap { HTTPCookie(properties: Dictionary(uniqueKeysWithValues: $0.map { (HTTPCookiePropertyKey($0.key), $0.value) })) }
      .filter { ($0.expiresDate ?? .distantPast) > Date() }
  }

  static func write(_ id: UUID, _ cookies: [HTTPCookie]) {
    let list = cookies.compactMap { c -> [String: Any]? in
      guard var p = c.properties else { return nil }
      // HttpOnly isn't one of the standard keys; HTTPCookie(properties:) reads it back from this
      if c.isHTTPOnly { p[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
      return Dictionary(uniqueKeysWithValues: p.map { ($0.key.rawValue, $0.value) })
    }
    guard let data = try? PropertyListSerialization.data(fromPropertyList: list, format: .binary, options: 0) else { return }
    try? data.write(to: file(id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  static func forget(_ id: UUID) { try? FileManager.default.removeItem(at: file(id)) }
}

/// WKUserContentController keeps its handlers strongly; this breaks the cycle.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
  weak var page: WebPage?
  init(_ page: WebPage) { self.page = page }
  func userContentController(_ uc: WKUserContentController, didReceive m: WKScriptMessage) {
    guard let n = m.body as? [String: Any] else { return }
    MainActor.assumeIsolated { page?.notify(n) }
  }
}

extension WebPage: WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
  // MARK: links

  func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if a.shouldPerformDownload { return decisionHandler(.download) }
    // other sites open in Safari
    if let url = a.request.url, let host = url.host, host != loaded?.host, ["http", "https"].contains(url.scheme ?? "") {
      UIApplication.shared.open(url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webView(_ w: WKWebView, decidePolicyFor r: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    let disposition = (r.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
    if disposition.lowercased().hasPrefix("attachment") || !r.canShowMIMEType {
      return decisionHandler(.download)
    }
    decisionHandler(.allow)
  }

  func webView(_ w: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ w: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
    title = w.title ?? ""
  }

  /// target=_blank (the original image, a file): open it here; back gesture returns
  func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = a.request.url {
      if url.host == loaded?.host { w.load(a.request) } else { UIApplication.shared.open(url) }
    }
    return nil
  }

  /// The page went blank (iOS ended its process, often while in the background): load it again.
  func webViewWebContentProcessDidTerminate(_ w: WKWebView) {
    reload()
  }

  // MARK: alert / confirm / prompt (without these they'd silently do nothing)

  func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
    present(a) { completionHandler() }
  }

  func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
    a.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
    present(a) { completionHandler(false) }
  }

  func webView(_ w: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    let a = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
    a.addTextField { $0.text = defaultText }
    a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
    a.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(a.textFields?.first?.text) })
    present(a) { completionHandler(nil) }
  }

  // MARK: downloads → the share sheet (save to Files, Photos, send …)

  func download(_ d: WKDownload, decideDestinationUsing r: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
    // the server's error isn't the file (gone, or logged out)
    if let code = (r as? HTTPURLResponse)?.statusCode, code >= 400 {
      d.delegate = nil
      completionHandler(nil)
      return downloadFailed(code == 404 ? "文件不在了" : code == 401 ? "请先登录" : "服务器返回错误 \(code)")
    }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("downloads", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let name = suggestedFilename.isEmpty ? "download" : suggestedFilename
    let dest = dir.appendingPathComponent(name)
    try? FileManager.default.removeItem(at: dest)
    pendingDownloads[ObjectIdentifier(d)] = dest
    completionHandler(dest)
  }

  func downloadDidFinish(_ d: WKDownload) {
    guard let file = pendingDownloads.removeValue(forKey: ObjectIdentifier(d)) else { return }
    let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    sheet.popoverPresentationController?.sourceView = web
    sheet.popoverPresentationController?.sourceRect = CGRect(x: web.bounds.midX, y: web.bounds.midY, width: 1, height: 1)
    present(sheet) {}
  }

  func download(_ d: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    pendingDownloads.removeValue(forKey: ObjectIdentifier(d))
    downloadFailed(error.localizedDescription)
  }

  private func downloadFailed(_ why: String) {
    let a = UIAlertController(title: "下载失败", message: why, preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "好", style: .default))
    present(a) {}
  }

  /// Shows a controller over whatever is on screen; `orElse` runs if nothing can show it.
  private func present(_ vc: UIViewController, orElse: () -> Void) {
    guard var top = web.window?.rootViewController else { return orElse() }
    while let next = top.presentedViewController { top = next }
    top.present(vc, animated: true)
  }
}

private var pendingDownloads: [ObjectIdentifier: URL] = [:]

/// SwiftUI host for a page's web view.
struct WebPageView: UIViewRepresentable {
  let page: WebPage

  func makeUIView(context: Context) -> UIView {
    let box = UIView()
    box.backgroundColor = .systemBackground
    attach(page.web, to: box)
    return box
  }

  func updateUIView(_ box: UIView, context: Context) {
    if page.web.superview !== box { attach(page.web, to: box) }
  }

  /// (switching servers: the other server's page leaves the box, and lives on in Pages)
  private func attach(_ web: WKWebView, to box: UIView) {
    box.subviews.forEach { $0.removeFromSuperview() }
    web.removeFromSuperview()
    web.translatesAutoresizingMaskIntoConstraints = false
    box.addSubview(web)
    NSLayoutConstraint.activate([
      web.leadingAnchor.constraint(equalTo: box.leadingAnchor),
      web.trailingAnchor.constraint(equalTo: box.trailingAnchor),
      web.topAnchor.constraint(equalTo: box.topAnchor),
      web.bottomAnchor.constraint(equalTo: box.bottomAnchor),
    ])
  }
}
