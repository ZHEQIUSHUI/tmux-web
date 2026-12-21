import Foundation
import WebKit

/// One server: reached directly by URL, or through an SSH port forward (like `ssh -L`).
struct Profile: Codable, Identifiable, Hashable {
  enum Mode: String, Codable { case ssh, direct }

  var id = UUID()
  var name = ""
  var mode: Mode = .ssh
  var directURL = ""
  /// user@host
  var target = ""
  var sshPort = 22
  var remoteHost = "127.0.0.1"
  var remotePort = 8080
  /// fixed per server, so the page's login (a cookie for 127.0.0.1:port) is kept
  var localPort = 18080
  var privateKey = ""
  var keyPassphrase = ""
  var password = ""
  /// the server's host key from the first login ("ssh-ed25519 AAAA…"); a different one is refused
  var hostKey = ""
  var lastUsed: Date?

  var user: String { target.contains("@") ? String(target[..<target.lastIndex(of: "@")!]) : "" }
  var host: String {
    let h = target.contains("@") ? String(target[target.index(after: target.lastIndex(of: "@")!)...]) : target
    // [::1] → ::1
    return h.hasPrefix("[") && h.hasSuffix("]") ? String(h.dropFirst().dropLast()) : h
  }

  var title: String {
    if !name.trimmingCharacters(in: .whitespaces).isEmpty { return name }
    return mode == .ssh ? target : directURL
  }

  var subtitle: String {
    switch mode {
    case .ssh: return "SSH · \(target)\(sshPort == 22 ? "" : ":\(sshPort)")"
    case .direct: return "直接访问 · \(directURL)"
    }
  }

  /// what to open in the page
  var pageURL: URL? {
    switch mode {
    case .ssh: return URL(string: "http://127.0.0.1:\(localPort)/")
    case .direct:
      var s = directURL.trimmingCharacters(in: .whitespacesAndNewlines)
      if !s.contains("://") { s = "http://" + s }
      return URL(string: s)
    }
  }

  /// What's wrong with it, field by field (empty: good to go).
  func problems() -> [String: String] {
    var p: [String: String] = [:]
    switch mode {
    case .direct:
      if pageURL?.host == nil { p["directURL"] = "填服务器网址，比如 http://10.126.126.2:8080" }
    case .ssh:
      if user.isEmpty || host.isEmpty { p["target"] = "格式是 用户名@地址，比如 user@203.0.113.10" }
      if !(1...65535).contains(sshPort) { p["sshPort"] = "端口在 1–65535 之间" }
      if !(1...65535).contains(remotePort) { p["remotePort"] = "端口在 1–65535 之间" }
      if !(1024...65535).contains(localPort) { p["localPort"] = "本地端口在 1024–65535 之间" }
      if privateKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && password.isEmpty {
        p["auth"] = "私钥和密码至少填一个"
      }
    }
    return p
  }
}

/// The servers, kept in a file only this app can read, encrypted by iOS while the phone is locked.
/// (Not the keychain: an app re-signed with another certificate would lose its keychain items.)
@MainActor
final class Store: ObservableObject {
  @Published private(set) var profiles: [Profile] = []

  private let file: URL = {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("servers.json")
  }()

  init() {
    if let data = try? Data(contentsOf: file), let list = try? JSONDecoder().decode([Profile].self, from: data) {
      profiles = list
    }
  }

  /// most recently used first
  var sorted: [Profile] {
    profiles.sorted { ($0.lastUsed ?? .distantPast) > ($1.lastUsed ?? .distantPast) }
  }

  func profile(_ id: UUID) -> Profile? { profiles.first { $0.id == id } }

  func save(_ p: Profile) {
    if let i = profiles.firstIndex(where: { $0.id == p.id }) { profiles[i] = p } else { profiles.append(p) }
    write()
  }

  func delete(_ id: UUID) {
    profiles.removeAll { $0.id == id }
    write()
    // its page's login and storage (kept per server, see WebPage)
    WKWebsiteDataStore.remove(forIdentifier: id) { _ in }
    SavedLogin.forget(id)
  }

  func update(_ id: UUID, _ change: (inout Profile) -> Void) {
    guard let i = profiles.firstIndex(where: { $0.id == id }) else { return }
    change(&profiles[i])
    write()
  }

  /// A new server's local port: the first free one from 18080 on.
  func nextLocalPort() -> Int {
    let used = Set(profiles.map(\.localPort))
    var port = 18080
    while used.contains(port) { port += 1 }
    return port
  }

  private func write() {
    guard let data = try? JSONEncoder().encode(profiles) else { return }
    try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }
}
