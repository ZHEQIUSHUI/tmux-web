import CryptoKit
import Foundation
import Security

// Sharing servers between devices over the LAN, the same format as the Mac, Android and Windows
// apps: a sender serves one bundle encrypted with a password (AES-256-GCM, key by PBKDF2), shown
// as a QR code tmuxweb://share?h=…&p=…&k=…; a receiver fetches it with the password and merges.
// A computer without a camera shows tmuxweb://receive?… instead, and the phone sends to it.

struct ShareError: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

struct SharedKey: Codable {
  var id: String
  var name: String
  var privateKey: String
  var passphrase: String = ""

  init(id: String, name: String, privateKey: String, passphrase: String) {
    self.id = id
    self.name = name
    self.privateKey = privateKey
    self.passphrase = passphrase
  }

  init(from d: Decoder) throws {
    let c = try d.container(keyedBy: CodingKeys.self)
    id = try c.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
    name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
    privateKey = try c.decodeIfPresent(String.self, forKey: .privateKey) ?? ""
    passphrase = try c.decodeIfPresent(String.self, forKey: .passphrase) ?? ""
  }
}

struct SharedProfile: Codable {
  var name = ""
  var mode = "ssh"
  var directUrl = ""
  var easyTierNetwork = ""
  var easyTierSecret = ""
  var easyTierPeers = ""
  var easyTierServerIP = ""
  var target = ""
  var sshPort = 22
  var remoteHost = "127.0.0.1"
  var remotePort = 8080
  var keyId = ""
  var password = ""
  var extraArgs = ""

  init(_ p: Profile, keyId: String) {
    name = p.name
    mode = p.mode.rawValue
    directUrl = p.directURL
    target = p.target
    sshPort = p.sshPort
    remoteHost = p.remoteHost
    remotePort = p.remotePort
    self.keyId = keyId
    password = p.mode == .ssh ? p.password : ""
  }

  init(from d: Decoder) throws {
    let c = try d.container(keyedBy: CodingKeys.self)
    name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
    mode = try c.decodeIfPresent(String.self, forKey: .mode) ?? "ssh"
    directUrl = try c.decodeIfPresent(String.self, forKey: .directUrl) ?? ""
    easyTierNetwork = try c.decodeIfPresent(String.self, forKey: .easyTierNetwork) ?? ""
    easyTierSecret = try c.decodeIfPresent(String.self, forKey: .easyTierSecret) ?? ""
    easyTierPeers = try c.decodeIfPresent(String.self, forKey: .easyTierPeers) ?? ""
    easyTierServerIP = try c.decodeIfPresent(String.self, forKey: .easyTierServerIP) ?? ""
    target = try c.decodeIfPresent(String.self, forKey: .target) ?? ""
    sshPort = try c.decodeIfPresent(Int.self, forKey: .sshPort) ?? 22
    remoteHost = try c.decodeIfPresent(String.self, forKey: .remoteHost) ?? "127.0.0.1"
    remotePort = try c.decodeIfPresent(Int.self, forKey: .remotePort) ?? 8080
    keyId = try c.decodeIfPresent(String.self, forKey: .keyId) ?? ""
    password = try c.decodeIfPresent(String.self, forKey: .password) ?? ""
    extraArgs = try c.decodeIfPresent(String.self, forKey: .extraArgs) ?? ""
  }
}

struct SharedPayload: Codable {
  var format = ShareProtocol.format
  var version = ShareProtocol.version
  var exportedAt = Int64(Date().timeIntervalSince1970 * 1000)
  var sender = "tmux-web iOS"
  var keys: [SharedKey]
  var profiles: [SharedProfile]

  init(keys: [SharedKey], profiles: [SharedProfile]) {
    self.keys = keys
    self.profiles = profiles
  }

  init(from d: Decoder) throws {
    let c = try d.container(keyedBy: CodingKeys.self)
    guard try c.decodeIfPresent(String.self, forKey: .format) == ShareProtocol.format,
          try c.decodeIfPresent(Int.self, forKey: .version) == ShareProtocol.version else {
      throw ShareError("这不是受支持的 tmux-web 共享配置")
    }
    exportedAt = try c.decodeIfPresent(Int64.self, forKey: .exportedAt) ?? 0
    sender = try c.decodeIfPresent(String.self, forKey: .sender) ?? ""
    keys = try c.decodeIfPresent([SharedKey].self, forKey: .keys) ?? []
    profiles = try c.decodeIfPresent([SharedProfile].self, forKey: .profiles) ?? []
  }

  /// The chosen servers; each distinct private key goes once, with its passphrase.
  static func from(_ profiles: [Profile]) -> SharedPayload {
    var keys: [SharedKey] = []
    var idByFingerprint: [String: String] = [:]
    var shared: [SharedProfile] = []
    for p in profiles {
      var keyId = ""
      if p.mode == .ssh, !p.privateKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let fp = ShareIdentity.keyFingerprint(p.privateKey)
        if let id = idByFingerprint[fp] {
          keyId = id
        } else {
          keyId = UUID().uuidString
          idByFingerprint[fp] = keyId
          keys.append(SharedKey(id: keyId, name: "\(p.title) 的私钥", privateKey: p.privateKey, passphrase: p.keyPassphrase))
        }
      }
      shared.append(SharedProfile(p, keyId: keyId))
    }
    return SharedPayload(keys: keys, profiles: shared)
  }
}

/// Everything the other side needs in one line, for the QR code: scanning it is enough.
/// tmuxweb://share?h=192.168.1.23,10.126.126.5&p=48620&k=<password>   a device sharing: fetch from it
/// tmuxweb://receive?h=…&p=…&k=…   a device waiting to be sent to: send to it
struct ShareLink: Equatable {
  static let prefix = "tmuxweb://share"
  static let receivePrefix = "tmuxweb://receive"
  var hosts: [String]
  var port: Int
  var password: String
  var receive = false

  init(hosts: [String], port: Int, password: String, receive: Bool = false) {
    self.hosts = hosts
    self.port = port
    self.password = password
    self.receive = receive
  }

  init?(_ text: String) {
    let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let receive = s.hasPrefix(Self.receivePrefix + "?")
    guard receive || s.hasPrefix(Self.prefix + "?"), let q0 = s.firstIndex(of: "?") else { return nil }
    var q: [String: String] = [:]
    for pair in s[s.index(after: q0)...].split(separator: "&") {
      let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      // "+" is a space, as Java's URLEncoder writes it
      guard kv.count == 2, let v = String(kv[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding else { return nil }
      q[String(kv[0])] = v
    }
    let hosts = (q["h"] ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    guard !hosts.isEmpty, let port = q["p"].flatMap({ Int($0) }), (1024...65535).contains(port),
          let password = q["k"], password.count >= ShareProtocol.minPassword else { return nil }
    self.init(hosts: hosts, port: port, password: password, receive: receive)
  }

  var text: String {
    let k = password.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
    return "\(receive ? Self.receivePrefix : Self.prefix)?h=\(hosts.joined(separator: ","))&p=\(port)&k=\(k)"
  }
}

enum ShareProtocol {
  static let format = "tmux-web-config-share"
  static let version = 1
  static let iterations = 120_000
  static let defaultPort = 48620
  static let minPassword = 6
  static let aad = Data("tmux-web-config-share:v1".utf8)
  private static let authLabel = Data("tmux-web-config-share-auth-v1".utf8)

  struct Sealed {
    let envelopeJson: String
    let salt: Data
    let iterations: Int
    let authCode: Data
  }

  private struct Envelope: Codable {
    struct KDF: Codable { var algorithm = ""; var iterations = 0; var salt = "" }
    struct Cipher: Codable { var algorithm = ""; var nonce = "" }
    var format = ""
    var version = 0
    var kdf = KDF()
    var cipher = Cipher()
    var payload = ""
  }

  static func checkPassword(_ password: String) throws {
    guard password.count >= minPassword else { throw ShareError("密码至少 \(minPassword) 位") }
  }

  static func randomPassword() -> String {
    let alphabet = Array("abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789")
    return String((0..<12).map { _ in alphabet.randomElement()! })
  }

  static func seal(_ payload: SharedPayload, password: String) throws -> Sealed {
    try checkPassword(password)
    var salt = Data(count: 16)
    var nonce = Data(count: 12)
    salt.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
    nonce.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, 12, $0.baseAddress!) }
    let keyData = deriveKey(password: password, salt: salt, iterations: iterations)
    let plain = try JSONEncoder().encode(payload)
    let box = try AES.GCM.seal(plain, using: SymmetricKey(data: keyData), nonce: AES.GCM.Nonce(data: nonce), authenticating: aad)
    let envelope = Envelope(
      format: format,
      version: version,
      kdf: Envelope.KDF(algorithm: "PBKDF2-HMAC-SHA256", iterations: iterations, salt: salt.base64EncodedString()),
      cipher: Envelope.Cipher(algorithm: "AES-256-GCM", nonce: nonce.base64EncodedString()),
      payload: (box.ciphertext + box.tag).base64EncodedString()
    )
    let json = String(decoding: try JSONEncoder().encode(envelope), as: UTF8.self)
    return Sealed(envelopeJson: json, salt: salt, iterations: iterations, authCode: authCode(keyData))
  }

  static func open(_ envelopeJson: String, password: String) throws -> SharedPayload {
    guard envelopeJson.utf8.count <= 8 * 1024 * 1024 else { throw ShareError("共享配置太大") }
    let env: Envelope
    do { env = try JSONDecoder().decode(Envelope.self, from: Data(envelopeJson.utf8)) }
    catch { throw ShareError("共享配置格式不对") }
    guard env.format == format, env.version == version else { throw ShareError("这不是受支持的 tmux-web 共享配置") }
    guard env.kdf.algorithm == "PBKDF2-HMAC-SHA256" else { throw ShareError("不支持的密钥算法") }
    guard (10_000...600_000).contains(env.kdf.iterations) else { throw ShareError("共享配置的密钥参数不对") }
    guard env.cipher.algorithm == "AES-256-GCM" else { throw ShareError("不支持的加密算法") }
    guard let salt = Data(base64Encoded: env.kdf.salt), (16...64).contains(salt.count) else { throw ShareError("共享配置的盐不对") }
    guard let nonceData = Data(base64Encoded: env.cipher.nonce), nonceData.count == 12 else { throw ShareError("共享配置的随机数不对") }
    guard let encrypted = Data(base64Encoded: env.payload), encrypted.count >= 16 else { throw ShareError("共享配置的加密内容不对") }
    let key = SymmetricKey(data: deriveKey(password: password, salt: salt, iterations: env.kdf.iterations))
    do {
      let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonceData), ciphertext: encrypted.dropLast(16), tag: encrypted.suffix(16))
      let plain = try AES.GCM.open(box, using: key, authenticating: aad)
      return try JSONDecoder().decode(SharedPayload.self, from: plain)
    } catch let e as ShareError {
      throw e
    } catch {
      throw ShareError("密码不对，或者共享内容已损坏")
    }
  }

  static func verify(password: String, salt: Data, iterations: Int, expected: Data) -> Bool {
    constantTimeEqual(authCode(deriveKey(password: password, salt: salt, iterations: iterations)), expected)
  }

  static func authCode(_ key: Data) -> Data {
    Data(HMAC<SHA256>.authenticationCode(for: authLabel, using: SymmetricKey(data: key)))
  }

  /// PBKDF2-HMAC-SHA256 over the password's UTF-8 bytes, the same as the other apps.
  static func deriveKey(password: String, salt: Data, iterations: Int, length: Int = 32) -> Data {
    let prfKey = SymmetricKey(data: Data(password.utf8))
    func prf(_ data: Data) -> Data { Data(HMAC<SHA256>.authenticationCode(for: data, using: prfKey)) }
    var result = Data()
    var block: UInt32 = 1
    while result.count < length {
      var input = salt
      var be = block.bigEndian
      withUnsafeBytes(of: &be) { input.append(contentsOf: $0) }
      var u = prf(input)
      var acc = [UInt8](u)
      if iterations > 1 {
        for _ in 1..<iterations {
          u = prf(u)
          let next = [UInt8](u)
          for i in acc.indices { acc[i] ^= next[i] }
        }
      }
      result.append(contentsOf: acc)
      block += 1
    }
    return Data(result.prefix(length))
  }

  static func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var difference: UInt8 = 0
    for i in a.indices { difference |= a[i] ^ b[i] }
    return difference == 0
  }
}

/// How a receiver tells "already have it" (the same rules as the other apps).
enum ShareIdentity {
  static func canonicalKey(_ text: String) -> String {
    var lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
      .components(separatedBy: "\n")
      .map { line in
        var line = line
        while line.last == " " || line.last == "\t" { line.removeLast() }
        return line
      }
    while lines.first?.isEmpty == true { lines.removeFirst() }
    while lines.last?.isEmpty == true { lines.removeLast() }
    return lines.joined(separator: "\n")
  }

  static func keyFingerprint(_ text: String) -> String {
    SHA256.hash(data: Data(canonicalKey(text).utf8)).map { String(format: "%02x", $0) }.joined()
  }

  static func directIdentity(_ url: String) -> String {
    var s = url.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty { return "" }
    if !s.contains("://") { s = "http://" + s }
    guard var c = URLComponents(string: s), let host = c.host, let scheme = c.scheme?.lowercased() else { return s.lowercased() }
    c.scheme = scheme
    c.host = host.lowercased()
    if c.port == (scheme == "https" ? 443 : 80) { c.port = nil }
    var path = c.percentEncodedPath
    while path.hasSuffix("/") { path.removeLast() }
    c.percentEncodedPath = path
    c.fragment = nil
    return c.string ?? s.lowercased()
  }

  static func of(_ p: Profile) -> String {
    p.mode == .direct ? "direct|" + directIdentity(p.directURL)
      : ssh(p.target, sshPort: p.sshPort, remoteHost: p.remoteHost, remotePort: p.remotePort, password: p.password, keyText: p.privateKey)
  }

  static func of(_ p: SharedProfile, keyText: String) -> String {
    p.mode == "direct" ? "direct|" + directIdentity(p.directUrl)
      : ssh(p.target, sshPort: p.sshPort, remoteHost: p.remoteHost, remotePort: p.remotePort, password: p.password, keyText: keyText)
  }

  private static func ssh(_ target: String, sshPort: Int, remoteHost: String, remotePort: Int, password: String, keyText: String) -> String {
    let t = target.trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = t.split(separator: "@", omittingEmptySubsequences: false)
    let user = parts.count > 1 ? parts.dropLast().joined(separator: "@") : ""
    let host = (parts.last.map(String.init) ?? t).lowercased()
    let fingerprint = keyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : keyFingerprint(keyText)
    return ["ssh", user, host, String(sshPort), remoteHost.trimmingCharacters(in: .whitespaces).lowercased(), String(remotePort), password, fingerprint]
      .joined(separator: "\u{0}")
  }
}

struct ShareImportSummary {
  var added = 0
  var skipped = 0
  /// EasyTier servers: this app doesn't connect that way (yet)
  var unsupported = 0

  var text: String {
    var s = "新增 \(added) 个服务器"
    if skipped > 0 { s += "，跳过 \(skipped) 个重复配置" }
    if unsupported > 0 { s += "；\(unsupported) 个 EasyTier 服务器 iOS 版暂不支持，没有导入" }
    return s
  }
}

extension Store {
  /// Merge a received bundle: servers already here (every connection detail the same) are skipped.
  func importShared(_ payload: SharedPayload) -> ShareImportSummary {
    var keys: [String: SharedKey] = [:]
    for k in payload.keys { keys[k.id] = k }
    var known = Set(profiles.map(ShareIdentity.of))
    var summary = ShareImportSummary()
    for shared in payload.profiles {
      guard shared.mode == "ssh" || shared.mode == "direct" else { summary.unsupported += 1; continue }
      let key = shared.keyId.isEmpty ? nil : keys[shared.keyId]
      let identity = ShareIdentity.of(shared, keyText: key?.privateKey ?? "")
      guard !known.contains(identity) else { summary.skipped += 1; continue }
      known.insert(identity)
      var p = Profile()
      p.name = shared.name
      p.mode = shared.mode == "direct" ? .direct : .ssh
      p.directURL = shared.directUrl
      p.target = shared.target
      p.sshPort = shared.sshPort
      p.remoteHost = shared.remoteHost
      p.remotePort = shared.remotePort
      p.password = shared.password
      if let key {
        // ssh calls a key without the line break after its last line "invalid format"
        p.privateKey = key.privateKey.hasSuffix("\n") ? key.privateKey : key.privateKey + "\n"
        p.keyPassphrase = key.passphrase
      }
      p.localPort = nextLocalPort()
      save(p)
      summary.added += 1
    }
    return summary
  }
}

/// The other side of a share, over plain http on the LAN.
enum ShareClient {
  /// Fetch the bundle from a sharing device: its addresses in turn, the first that answers.
  static func fetch(_ link: ShareLink) async throws -> SharedPayload {
    var last: Error = ShareError("二维码里没有地址")
    for h in link.hosts {
      do {
        return try await fetch(host: h, port: link.port, password: link.password, timeout: link.hosts.count > 1 ? 4 : 12)
      } catch let e as URLError {
        last = ShareError("连不上 \(h):\(link.port)：\(e.localizedDescription)")
      }
    }
    throw last
  }

  static func fetch(host: String, port: Int, password: String, timeout: TimeInterval = 12) async throws -> SharedPayload {
    guard let url = URL(string: "http://\(bracket(host)):\(port)/api/bundle") else { throw ShareError("地址不对") }
    var request = URLRequest(url: url)
    request.timeoutInterval = timeout
    request.setValue(Data(password.utf8).base64EncodedString(), forHTTPHeaderField: "X-Share-Password-B64")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw ShareError("对方没有返回配置") }
    if http.statusCode == 401 { throw ShareError("密码不对") }
    if http.statusCode == 429 { throw ShareError("尝试次数太多，请等一分钟再试") }
    guard (200..<300).contains(http.statusCode) else { throw ShareError("对方拒绝连接（HTTP \(http.statusCode)）") }
    let text = String(decoding: data, as: UTF8.self)
    return try await Task.detached { try ShareProtocol.open(text, password: password) }.value
  }

  /// Send to a device waiting for a bundle (it showed a tmuxweb://receive code). Answers what it took.
  static func push(_ link: ShareLink, payload: SharedPayload) async throws -> String {
    let sealed = try await Task.detached { try ShareProtocol.seal(payload, password: link.password) }.value
    var last: Error = ShareError("二维码里没有地址")
    for h in link.hosts {
      guard let url = URL(string: "http://\(bracket(h)):\(link.port)/api/push") else { continue }
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      // the other side derives the key and merges before it answers
      request.timeoutInterval = link.hosts.count > 1 ? 6 : 30
      request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      request.setValue(Data(link.password.utf8).base64EncodedString(), forHTTPHeaderField: "X-Share-Password-B64")
      request.httpBody = Data(sealed.envelopeJson.utf8)
      do {
        let (data, response) = try await URLSession.shared.data(for: request)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        let answer = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let message = (answer?[(200..<300).contains(code) ? "text" : "error"] as? String) ?? ""
        switch code {
        case 200..<300: return message.isEmpty ? "对方已收到" : message
        case 401: throw ShareError("密码不对（二维码不完整？）")
        case 429: throw ShareError("尝试次数太多，请等一分钟再试")
        case 410: throw ShareError("对方已经收到过一份了：让对方重新点「等对方发过来」")
        default: throw ShareError(message.isEmpty ? "对方拒绝了（HTTP \(code)）" : message)
        }
      } catch let e as URLError {
        last = ShareError("连不上 \(h):\(link.port)：\(e.localizedDescription)")
      }
    }
    throw last
  }

  /// "1.2.3.4", "1.2.3.4:48620" or "http://1.2.3.4:48620/" → host and port
  static func parseTarget(_ input: String, fallback: Int) -> (String, Int) {
    let s = input.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.contains("://"), let c = URLComponents(string: s), let host = c.host { return (host, c.port ?? fallback) }
    let clean = s.split(separator: "/").first.map(String.init) ?? s
    let parts = clean.split(separator: ":", omittingEmptySubsequences: false)
    if parts.count == 2, let p = Int(parts[1]), !parts[0].isEmpty { return (String(parts[0]), p) }
    return (clean, fallback)
  }

  private static func bracket(_ host: String) -> String {
    host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
  }
}
