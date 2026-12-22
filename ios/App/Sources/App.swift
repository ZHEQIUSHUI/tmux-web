import SwiftUI
import UserNotifications

@main
struct TmuxWebApp: App {
  @StateObject private var store: Store
  @StateObject private var conn: Connection
  @Environment(\.scenePhase) private var phase
  @AppStorage(Look.key) private var look = Look.auto

  init() {
    let store = Store()
    _store = StateObject(wrappedValue: store)
    _conn = StateObject(wrappedValue: Connection(store: store))
  }

  var body: some Scene {
    WindowGroup {
      // (every minute: dusk may have come meanwhile)
      TimelineView(.everyMinute) { now in
        RootView()
          .environmentObject(store)
          .environmentObject(conn)
          .preferredColorScheme(look.scheme(at: now.date))
      }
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
    .onChange(of: conn.states) { _, states in
      // each open server's page loads once its forward is up (and again if it never loaded);
      // a closed server's page goes
      for (id, state) in states {
        guard let url = state.pageURL else { continue }
        let page = pages.page(for: id)
        if page.loaded != url || page.web.url == nil { page.load(url) }
      }
      pages.keepOnly(Set(states.keys))
    }
    .task {
      // the page's alerts become notifications while the app is in the background
      _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }
  }
}

/// The open servers' pages, each kept while its server is open.
@MainActor
final class Pages: ObservableObject {
  private var pages: [UUID: WebPage] = [:]

  func page(for id: UUID) -> WebPage {
    if let p = pages[id] { return p }
    let p = WebPage(serverID: id)
    pages[id] = p
    return p
  }

  func keepOnly(_ ids: Set<UUID>) {
    pages = pages.filter { ids.contains($0.key) }
  }
}
