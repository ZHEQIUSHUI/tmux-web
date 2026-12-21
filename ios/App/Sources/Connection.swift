import Foundation
import TunnelCore

/// The open server: its SSH forward (if any), kept up while the app is in front. iOS stops the
/// app's network soon after it goes to the background, so coming back checks the connection and
/// replaces it if it's gone; the page keeps its local address, so it just carries on.
@MainActor
final class Connection: ObservableObject {
  enum State: Equatable {
    case idle
    case connecting(String)
    case ready(URL)
    case reconnecting(URL, String)
    case failed(String, hostKeyChanged: Bool)
  }

  @Published private(set) var state: State = .idle
  @Published private(set) var profile: Profile?
  /// showing the page (else the server list); the connection stays when you go back to the list
  @Published var showingPage = false

  let store: Store
  private var tunnel: Tunnel?
  /// bumped whenever what's wanted changes, so late results of an old attempt are dropped
  private var generation = 0
  private var active = true
  private var retry: Task<Void, Never>?

  init(store: Store) { self.store = store }

  var pageURL: URL? {
    switch state {
    case .ready(let u), .reconnecting(let u, _): return u
    default: return nil
    }
  }

  /// Opens a server (the one already open just shows again).
  func open(_ p: Profile) {
    store.update(p.id) { $0.lastUsed = Date() }
    showingPage = true
    if profile?.id == p.id, pageURL != nil { return }
    stop()
    profile = store.profile(p.id) ?? p
    guard let url = profile!.pageURL else {
      state = .failed("地址不对，去编辑页改一下。", hostKeyChanged: false)
      return
    }
    if p.mode == .direct {
      state = .ready(url)
      return
    }
    state = .connecting("正在登录 SSH…")
    let g = generation
    Task { await connect(g, first: true) }
  }

  func retryNow() {
    guard let p = profile else { return }
    let wasShowing = showingPage
    stop()
    open(store.profile(p.id) ?? p)
    showingPage = wasShowing
  }

  /// Back to the list, connection kept.
  func showList() { showingPage = false }

  /// Disconnects and forgets the open server.
  func close() {
    stop()
    profile = nil
    state = .idle
    showingPage = false
  }

  /// The server was reinstalled: forget its host key and try again.
  func forgetHostKey() {
    guard let p = profile else { return }
    store.update(p.id) { $0.hostKey = "" }
    retryNow()
  }

  /// The app came to the front again (or went away).
  func setActive(_ isActive: Bool) {
    active = isActive
    guard isActive, let p = profile, p.mode == .ssh, pageURL != nil else { return }
    let g = generation
    Task {
      if let t = tunnel, await t.check() { return }
      guard g == generation else { return }
      lost(g)
    }
  }

  private func stop() {
    generation += 1
    retry?.cancel()
    retry = nil
    let t = tunnel
    tunnel = nil
    Task { await t?.close() }
  }

  private func connect(_ g: Int, first: Bool) async {
    guard let p = profile.flatMap({ store.profile($0.id) }), let url = p.pageURL else { return }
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
        state = .failed(why, hostKeyChanged: changed)
      } else {
        // it worked before: keep trying while the app is in front
        state = .reconnecting(url, "连接断了，正在重连…（\(why)）")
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
    state = .ready(url)
  }

  /// The connection went away: replace it now if the app is in front, else when it comes back.
  private func lost(_ g: Int) {
    guard g == generation, let p = profile, p.mode == .ssh, let url = p.pageURL else { return }
    let old = tunnel
    tunnel = nil
    Task { await old?.close() }
    state = .reconnecting(url, "正在重新连接…")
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
      self.generation += 1
      let next = self.generation
      await self.connect(next, first: false)
    }
  }
}
