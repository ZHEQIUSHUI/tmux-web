import CryptoKit
import XCTest
@testable import TmuxWeb

final class UpdaterTests: XCTestCase {
  func testOnlyTheMacsOwnVersionCounts() {
    // released for Android alone: the outer version moves on, the Mac's doesn't
    var info: [String: Any] = [
      "version": "2027.1.2.60", "notes": "- 安卓的改动",
      "mac": ["version": "2027.1.1.59", "notes": "- Mac 的改动", "file": "tmux-web-mac.zip"],
      "android": ["version": "2027.1.2.60", "notes": "- 安卓的改动"],
    ]
    XCTAssertNil(Updater.update(in: info, over: "2027.1.1.59"))
    let u = Updater.update(in: info, over: "2027.1.1.58")
    XCTAssertEqual(u?.version, "2027.1.1.59")
    XCTAssertEqual(u?.notes, "- Mac 的改动")
    info["mac"] = nil
    XCTAssertNil(Updater.update(in: info, over: "1.0"))
  }

  // ---- where the release comes from; Fake answers in the servers' place

  private let good = Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0) })
  private var sha: String { SHA256.hash(data: good).map { String(format: "%02x", $0) }.joined() }
  private let real = Data(#"{"version":"2.0"}"#.utf8)
  private let fake = Data(#"{"version":"9999.0"}"#.utf8)
  private let manifest = Data(#"{"annotations":{"tw.version":"{\"version\":\"2.0\"}"}}"#.utf8)

  override func setUp() {
    let c = URLSessionConfiguration.ephemeral
    c.protocolClasses = [Fake.self]
    Updater.session = URLSession(configuration: c)
    Fake.reset { _ in nil }
  }

  override func tearDown() { Updater.session = .shared }

  private func get(_ ids: [String], sum: String? = nil) async -> Data? {
    await Updater.get(ids.map { id in Updater.mirrors.first { $0.id == id }! }, "a.zip", sum ?? sha, -1)
  }

  func testAProxysVersionIsNeverAskedFor() async {
    Fake.reset { [real, fake] r in Updater.proxies.contains(r.url!.host!) ? (200, fake) : r.url!.host == "github.com" ? (200, real) : nil }
    let v = await Updater.raceVersion()
    XCTAssertEqual(v?.0["version"] as? String, "2.0")
    // nothing but the proxies answers: no version, rather than theirs
    Fake.reset { [fake] r in Updater.proxies.contains(r.url!.host!) ? (200, fake) : nil }
    let none = await Updater.raceVersion()
    XCTAssertNil(none)
    XCTAssertFalse(Fake.asked.contains { Updater.proxies.contains($0.url!.host!) })
  }

  func testAWrongFileIsPassedOver() async {
    Fake.reset { [good] r in r.url!.host == "gh-proxy.com" ? (200, Data(count: good.count)) : r.url!.host == "gh.idayer.com" ? (200, good) : nil }
    let d = await get(["gh-proxy.com", "cdn.gh-proxy.org", "gh.idayer.com"])
    XCTAssertEqual(d, good)
    let bad = await get(["gh-proxy.com"])
    XCTAssertNil(bad)
  }

  func testNoChecksumNoProxy() async {
    Fake.reset { [good] _ in (200, good) }
    let d = await get(Updater.proxies + ["nju", "ghcr"], sum: "")
    XCTAssertNil(d)
    XCTAssertTrue(Fake.asked.isEmpty)
    let direct = await get(["github"], sum: "")
    XCTAssertEqual(direct, good)
  }

  func testTheMirrorWorksWithoutGhcr() async {
    Fake.reset { [good, manifest] r in r.url!.host == "ghcr.nju.edu.cn" ? (200, r.url!.path.contains("manifests") ? manifest : good) : nil }
    let v = await Updater.raceVersion()
    XCTAssertEqual(v?.0["version"] as? String, "2.0")
    let d = await get(["nju"])
    XCTAssertEqual(d, good)
    XCTAssertFalse(Fake.asked.contains { $0.value(forHTTPHeaderField: "Authorization") != nil })
  }

  func testATokenIsFetchedWhenAskedFor() async {
    Fake.reset { [good, manifest] r in
      if r.url!.path == "/token" { return (200, Data(#"{"token":"t1"}"#.utf8)) }
      guard r.url!.host == "ghcr.io" else { return nil }
      guard r.value(forHTTPHeaderField: "Authorization") == "Bearer t1" else { return (401, Data()) }
      return (200, r.url!.path.contains("manifests") ? manifest : good)
    }
    let v = await Updater.raceVersion()
    XCTAssertEqual(v?.0["version"] as? String, "2.0")
    let d = await get(["ghcr"])
    XCTAssertEqual(d, good)
  }

  func testAChannelThatIsGoneBecomesAuto() {
    let ids = ["auto"] + Updater.mirrors.map(\.id)
    for old in ["ghfast", "ghproxy", "llkk", "ghproxynet", "server", nil] { XCTAssertEqual(Updater.channel(old, in: ids), "auto") }
    for id in ids { XCTAssertEqual(Updater.channel(id, in: ids), id) }
  }
}

/// nil: can't be reached
private final class Fake: URLProtocol {
  typealias Answer = (URLRequest) -> (Int, Data)?
  private static let lock = NSLock()
  private static var answer: Answer = { _ in nil }
  private static var seen: [URLRequest] = []
  static var asked: [URLRequest] { lock.withLock { seen } }
  static func reset(_ a: @escaping Answer) { lock.withLock { answer = a; seen = [] } }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let a = Self.lock.withLock { () -> Answer in Self.seen.append(request); return Self.answer }
    guard let (code, body) = a(request) else { client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost)); return }
    let r = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
    client?.urlProtocol(self, didReceive: r, cacheStoragePolicy: .notAllowed)
    if request.httpMethod != "HEAD" { client?.urlProtocol(self, didLoad: body) }
    client?.urlProtocolDidFinishLoading(self)
  }
}
