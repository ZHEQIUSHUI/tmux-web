import SwiftUI

/// Light or dark, for the app and the pages in it (a page set to 跟随系统 follows the app).
enum Look: String, CaseIterable {
  case auto, system, light, dark

  static let key = "look"

  var label: String {
    switch self {
    case .auto: return "自动（天黑后深色）"
    case .system: return "跟随系统"
    case .light: return "浅色"
    case .dark: return "深色"
    }
  }

  /// nil: as the phone is set
  func scheme(at now: Date) -> ColorScheme? {
    switch self {
    case .auto: return Look.isNight(now) ? .dark : nil
    case .system: return nil
    case .light: return .light
    case .dark: return .dark
    }
  }

  /// Between sunset and sunrise, by the season: the same sun as in the picture under the server list
  /// (halfDay in src/web/login-scene.ts).
  static func isNight(_ now: Date, calendar: Calendar = .current) -> Bool {
    let day = Double(calendar.ordinality(of: .day, in: .year, for: now) ?? 80)
    let t = calendar.dateComponents([.hour, .minute], from: now)
    let hour = Double(t.hour ?? 12) + Double(t.minute ?? 0) / 60
    let halfDay = 6.1 + 1.1 * cos((day - 172) / 365 * 2 * .pi)
    return abs(hour - 12) > halfDay
  }
}
