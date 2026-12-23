import XCTest
@testable import TmuxWeb

final class WallpaperTests: XCTestCase {
  let screen = CGRect(x: 0, y: 0, width: 1280, height: 832)

  func testDesktopInSight() {
    XCTAssertFalse(Wallpaper.covered(screen, by: []))
    XCTAssertFalse(Wallpaper.covered(screen, by: [CGRect(x: 0, y: 0, width: 640, height: 832)]))
    // a window on another display covers nothing here
    XCTAssertFalse(Wallpaper.covered(screen, by: [CGRect(x: 1280, y: 0, width: 1920, height: 1080)]))
  }

  func testCovered() {
    XCTAssertTrue(Wallpaper.covered(screen, by: [screen]))
    // a small gap all round
    XCTAssertTrue(Wallpaper.covered(screen, by: [screen.insetBy(dx: 8, dy: 8)]))
    XCTAssertTrue(Wallpaper.covered(screen, by: [CGRect(x: 0, y: 0, width: 640, height: 832), CGRect(x: 640, y: 0, width: 640, height: 832)]))
  }
}
