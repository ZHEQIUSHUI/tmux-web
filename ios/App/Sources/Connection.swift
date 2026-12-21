import Foundation
import TunnelCore

/// The servers that are open: each keeps its own SSH forward (if any) and page, so switching
/// between them is instant. Connections stay up while the app is in front; iOS stops the app's
/// network soon after it goes to the background, so coming back checks each one and replaces the
/// ones that are gone; a page keeps its local address, so it just carries on.
@MainActor
final class Connection: ObservableObject {
  enum State: Equatable {
    case idle
    case connecting(String)
    case ready(URL)
    case reconnecting(URL, String)
    case failed(String, hostKeyChanged: Bool)

    var pageURL: URL? {
      switch self {
      case .ready(let u), .reconnecting(let u, _): return u
      default: return nil
      }
    }
  }

  /// every open server's state (absent: not open)
  @Published private(set) var states: [UUID: State] = [:]
  /// the server whose page is shown (or was, before going back to the list)
  @Published private(set) var currentID: UUID?
  /// showing the page (else the server list); connections stay when you go back to the list
  @Published var showingPage = false

  let store: Store
  private var links: [UUID: Link] = [:]
  private var active = true

  init(store: Store) { self.store = store }

  // the shown server

  var profile: Profile? { currentID.flatMap(store.profile) }
  var state: State { currentID.flatMap { states[$0] } ?? .idle }
  var pageURL: URL? { state.pageURL }

  /// open servers, in the list's order
  var openIDs: [UUID] { store.sorted.map(\.id).filter { states[$0] != nil } }

  func isConnected(_ id: UUID) -> Bool { states[id]?.pageURL != nil }

  /// Shows a server, connecting it if it isn't already (one already open just shows again).
  func open(_ p: Profile) {
    store.update(p.id) { $0.lastUsed = Date() }
    currentID = p.id
    showingPage = true
    // already up, or on its way; a failed one is tried again
    if links[p.id] != nil, !isFailed(p.id) { return }
    close(p.id, keepShown: true)
    start(p.id)
  }

  /// Reconnects the shown server (after its settings changed, or it failed).
  func retryNow() {
    guard let id = currentID else { return }
    retry(id)
  }

  func retry(_ id: UUID) {
    close(id, keepShown: true)
    start(id)
  }

  /// Back to the list, connections kept.
  func showList() { showingPage = false }

  /// Disconnects the shown server.
  func close() {
    guard let id = currentID else { return }
    close(id)
  }

  /// Disconnects a server and forgets its page state here.
  func close(_ id: UUID, keepShown: Bool = false) {
    links.removeValue(forKey: id)?.stop()
    states[id] = nil
    if !keepShown, currentID == id {
      currentID = nil
      showingPage = false
    }
  }

  /// The server was reinstalled: forget its host key and try again.
  func forgetHostKey() {
    guard let id = currentID else { return }
    store.update(id) { $0.hostKey = "" }
    retry(id)
  }

  /// The app came to the front again (or went away): check every connection.
  func setActive(_ isActive: Bool) {
    active = isActive
    for link in links.values { link.setActive(isActive) }
  }

  private func isFailed(_ id: UUID) -> Bool {
    if case .failed = states[id] { return true }
    return false
  }

  private func start(_ id: UUID) {
    guard let p = store.profile(id) else { return }
    guard p.pageURL != nil else {
      states[id] = .failed("地址不对，去编辑页改一下。", hostKeyChanged: false)
      return
    }
    let link = Link(id: id, store: store) { [weak self] state in
      // a late report from a link that's been replaced
      guard let self, self.links[id] != nil else { return }
      self.states[id] = state
    }
    links[id] = link
    link.setActive(active)
    link.start()
  }
}

/// One server's connection: kept up, replaced when it drops while the app is in front.
@MainActor
private final class Link {
  let id: UUID
  let store: Store
  var report: (Connection.State) -> Void
  private var tunnel: Tunnel?
  /// bumped whenever what's wanted changes, so late results of an old attempt are dropped
  private var generation = 0
  private var active = true
  private var retry: Task<Void, Never>?
  private var url: URL?
  private var stopped = false

  /// what it last reported
  private var state: Connection.State = .idle

  init(id: UUID, store: Store, report: @escaping (Connection.State) -> Void) {
    self.id = id
    self.store = store
    self.report = { _ in }
    self.report = { [weak self] s in
      self?.state = s
      report(s)
    }
  }

  func start() {
    guard let p = store.profile(id), let url = p.pageURL else { return }
    self.url = url
    if p.mode == .direct {
      // the page itself shows nothing useful when the address can't be reached (not on that LAN)
      report(.connecting("正在连接 \(url.host ?? "")…"))
      let g = generation
      Task {
        let why = await Self.probe(url)
        guard g == generation, !stopped else { return }
        report(why.map { .failed($0, hostKeyChanged: false) } ?? .ready(url))
      }
      return
    }
    report(.connecting("正在登录 SSH…"))
    let g = generation
    Task { await connect(g, first: true) }
  }

  func stop() {
    stopped = true
    generation += 1
    retry?.cancel()
    retry = nil
    let t = tunnel
    tunnel = nil
    Task { await t?.close() }
  }

  func setActive(_ isActive: Bool) {
    active = isActive
    // only one that was up: a failed one waits for a retry by hand
    guard isActive, !stopped, store.profile(id)?.mode == .ssh, state.pageURL != nil else { return }
    let g = generation
    Task {
      if let t = tunnel, await t.check() { return }
      guard g == generation else { return }
      lost(g)
    }
  }

  /// Whether a direct server answers: nil, or why not.
  private static func probe(_ url: URL) async -> String? {
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
    request.httpMethod = "HEAD"
    do {
      // any HTTP answer will do (a login page, a redirect)
      _ = try await URLSession.shared.data(for: request)
      return nil
    } catch let e as URLError where e.code == .timedOut {
      return "\(url.host ?? "") 没有响应：不在这个局域网，或者服务器没开。"
    } catch {
      return "连不上 \(url.host ?? "")：\(error.localizedDescription)"
    }
  }

  private func connect(_ g: Int, first: Bool) async {
    guard let p = store.profile(id), let url = p.pageURL else { return }
    let t = Tunnel(TunnelConfig(
      host: p.host, port: p.sshPort, user: p.user, privateKey: p.privateKey, keyPassphrase: p.keyPassphrase,
      password: p.password, remoteHost: p.remoteHost, remotePort: p.remotePort, localPort: p.localPort,
      knownHostKey: p.hostKey.isEmpty ? nil : p.hostKey))
    do {
      try await t.start()
    } catch {
      await t.close()
      guard g == generation else { return }
      let changed: Bool
      if case TunnelError.hostKeyChanged = error { changed = true } else { changed = false }
      let why = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
      if first || changed {
        report(.failed(why, hostKeyChanged: changed))
      } else {
        // it worked before: keep trying while the app is in front
        report(.reconnecting(url, "连接断了，正在重连…（\(why)）"))
        scheduleRetry(g)
      }
      return
    }
    guard g == generation else {
      await t.close()
      return
    }
    if p.hostKey.isEmpty, let key = t.hostKey { store.update(p.id) { $0.hostKey = key } }
    tunnel = t
    t.onDisconnect = { [weak self] in
      Task { @MainActor in self?.lost(g) }
    }
    report(.ready(url))
  }

  /// The connection went away: replace it now if the app is in front, else when it comes back.
  private func lost(_ g: Int) {
    guard g == generation, !stopped, let url else { return }
    let old = tunnel
    tunnel = nil
    Task { await old?.close() }
    report(.reconnecting(url, "正在重新连接…"))
    guard active else { return }
    generation += 1
    let next = generation
    Task { await connect(next, first: false) }
  }

  private func scheduleRetry(_ g: Int) {
    retry?.cancel()
    retry = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 3_000_000_000)
      guard let self, !Task.isCancelled, g == self.generation, self.active else { return }
      self.retry = nil
      self.generation += 1
      let next = self.generation
      await self.connect(next, first: false)
    }
  }
}
