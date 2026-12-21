// swift-tools-version:5.9
// The app's SSH port forward, kept apart from the UI so it builds and is checked on Linux too
// (`swift run tunnel-check`), not only in Xcode.
import PackageDescription

let package = Package(
  name: "TunnelCore",
  platforms: [.iOS(.v17), .macOS(.v14)],
  products: [.library(name: "TunnelCore", targets: ["TunnelCore"])],
  dependencies: [
    .package(url: "https://github.com/orlandos-nl/Citadel.git", .upToNextMinor(from: "0.12.1")),
  ],
  targets: [
    .target(name: "TunnelCore", dependencies: [.product(name: "Citadel", package: "Citadel")]),
    .executableTarget(name: "tunnel-check", dependencies: ["TunnelCore"]),
  ]
)
