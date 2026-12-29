import SwiftUI
import WebKit

/// The tree and its three suns from the login page, under the server list: a page carried in the
/// app (app-scene/scene.html), so it needs no server,
/// with two small rows to see it in another season or at another hour. It draws only while `playing`.
struct SceneView: UIViewRepresentable {
  let playing: Bool
  /// its small x was tapped
  let onClose: () -> Void

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let web = WKWebView(frame: .zero, configuration: config)
    web.isOpaque = false
    web.backgroundColor = .clear
    web.scrollView.isScrollEnabled = false
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.scrollView.bounces = false
    web.scrollView.pinchGestureRecognizer?.isEnabled = false
    web.navigationDelegate = context.coordinator
    context.coordinator.load(web)
    return web
  }

  func updateUIView(_ web: WKWebView, context: Context) {
    context.coordinator.playing = playing
    context.coordinator.onClose = onClose
    context.coordinator.apply(web)
  }

  final class Coordinator: NSObject, WKNavigationDelegate {
    var playing = true
    var onClose: () -> Void = {}

    func load(_ web: WKWebView) {
      guard let page = Bundle.main.url(forResource: "scene", withExtension: "html") else { return }
      web.loadFileURL(page, allowingReadAccessTo: page)
    }

    func apply(_ web: WKWebView) {
      web.evaluateJavaScript("window.scenePause && (scenePause(\(!playing)), sceneClosable())")
    }

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) { apply(web) }

    func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
      guard action.request.url?.scheme == "scene" else { return decisionHandler(.allow) }
      decisionHandler(.cancel)
      onClose()
    }

    // iOS ended its process while the app was in the background
    func webViewWebContentProcessDidTerminate(_ web: WKWebView) { load(web) }
  }
}
