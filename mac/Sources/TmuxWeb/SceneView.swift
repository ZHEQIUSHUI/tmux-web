import AppKit
import SwiftUI
import WebKit

/// The tree and its three suns from the login page, under the server list: a page carried in the
/// app (app-scene/scene.html), so it needs no server. Its edges dissolve into the home screen's
/// background, and two small rows show it in another season or at another hour.
struct SceneView: NSViewRepresentable {
  static let page = Bundle.main.url(forResource: "scene", withExtension: "html")
  @Environment(\.colorScheme) private var scheme

  /// Home's background. Not the window's own: that one takes on the wallpaper's color, and the
  /// picture has to end in exactly this.
  static func background(_ scheme: ColorScheme) -> String { scheme == .dark ? "#1e1e1e" : "#ececec" }
  static func backgroundColor(_ scheme: ColorScheme) -> Color {
    let v = scheme == .dark ? 30.0 : 236.0
    return Color(.sRGB, red: v / 255, green: v / 255, blue: v / 255)
  }

  func makeNSView(context: Context) -> NSView { Holder() }

  func updateNSView(_ view: NSView, context: Context) {
    Scene.shared.background = Self.background(scheme)
  }

  /// Home comes and goes with every server opened; the page stays, and draws only while home shows.
  private final class Holder: NSView {
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      let web = Scene.shared.web
      if window != nil {
        web.frame = bounds
        web.autoresizingMask = [.width, .height]
        addSubview(web)
        Scene.shared.playing = true
      } else if web.superview === self {
        web.removeFromSuperview()
        Scene.shared.playing = false
      }
    }
  }

  private final class Scene: NSObject, WKNavigationDelegate {
    static let shared = Scene()
    let web: WKWebView
    var playing = false { didSet { if playing != oldValue { apply() } } }
    var background = "" {
      didSet {
        if oldValue.isEmpty { load() } else if background != oldValue { apply() }
      }
    }

    override init() {
      let config = WKWebViewConfiguration()
      config.websiteDataStore = .nonPersistent()
      web = WKWebView(frame: .zero, configuration: config)
      // no white before the page is there
      web.setValue(false, forKey: "drawsBackground")
      super.init()
      web.navigationDelegate = self
    }

    private func load() {
      guard let page = SceneView.page else { return }
      web.loadFileURL(page, allowingReadAccessTo: page)
    }

    private func apply() {
      web.evaluateJavaScript("window.scenePause && (scenePause(\(!playing)), sceneBackground('\(background)'))")
    }

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) { apply() }
    func webViewWebContentProcessDidTerminate(_ web: WKWebView) { load() }
  }
}
