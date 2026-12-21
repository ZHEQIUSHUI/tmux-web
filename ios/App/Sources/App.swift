import SwiftUI
import UserNotifications

@main
struct TmuxWebApp: App {
  @StateObject private var store: Store
  @StateObject private var conn: Connection
  @Environment(\.scenePhase) private var phase

  init() {
    let store = Store()
    _store = StateObject(wrappedValue: store)
    _conn = StateObject(wrappedValue: Connection(store: store))
  }

  var body: some Scene {
    WindowGroup {
      RootView()
        .environmentObject(store)
        .environmentObject(conn)
    }
    .onChange(of: phase) { _, now in
      conn.setActive(now == .active)
    }
  }
}

/// The server list, or the open server's page over it.
struct RootView: View {
  @EnvironmentObject var conn: Connection
  @StateObject private var pages = Pages()

  var body: some View {
    ZStack {
      HomeView()
      if conn.showingPage, let p = conn.profile {
        PageScreen(page: pages.page(for: p.id))
          .transition(.move(edge: .trailing))
          .zIndex(1)
      }
    }
    .animation(.easeOut(duration: 0.22), value: conn.showingPage)
    .onChange(of: conn.pageURL) { _, url in
      // load once the forward is up (and again if the page never loaded)
      guard let url, let id = conn.profile?.id else { return }
      let page = pages.page(for: id)
      if page.loaded != url || page.web.url == nil { page.load(url) }
    }
    .onChange(of: conn.profile?.id) { _, id in
      pages.keepOnly(id)
    }
    .task {
      // the page's alerts become notifications while the app is in the background
      _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }
  }
}

/// The open server's page (only one kept: one server at a time, like the Android app).
@MainActor
final class Pages: ObservableObject {
  private var pages: [UUID: WebPage] = [:]

  func page(for id: UUID) -> WebPage {
    if let p = pages[id] { return p }
    let p = WebPage(serverID: id)
    pages[id] = p
    return p
  }

  func keepOnly(_ id: UUID?) {
    pages = pages.filter { $0.key == id }
  }
}
