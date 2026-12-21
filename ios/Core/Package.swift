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
    // replaces the swift-nio-ssh Citadel pulls in (same identity): RSA host keys, see its PATCHES.md
    .package(path: "Vendor/swift-nio-ssh"),
    .package(url: "https://github.com/apple/swift-crypto.git", "3.0.0"..<"4.0.0"),
  ],
  targets: [
    .target(name: "TunnelCore", dependencies: [
      .product(name: "Citadel", package: "Citadel"),
      .product(name: "NIOSSH", package: "swift-nio-ssh"),
      .product(name: "_CryptoExtras", package: "swift-crypto"),
    ]),
    .executableTarget(name: "tunnel-check", dependencies: ["TunnelCore"]),
  ]
)
