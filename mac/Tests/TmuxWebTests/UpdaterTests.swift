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
}
