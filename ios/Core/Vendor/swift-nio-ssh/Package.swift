// swift-tools-version:5.9
// NIOSSH from https://github.com/Wellz26/swift-nio-ssh 0.3.8 (the fork Citadel uses), patched so a
// client can take an RSA host key signed with rsa-sha2-256/512 (OpenSSH's default; servers with
// only an RSA host key failed with keyExchangeNegotiationFailure). See PATCHES.md.
// The package's identity is "swift-nio-ssh", so this local copy replaces Citadel's remote one.
import PackageDescription

let package = Package(
  name: "swift-nio-ssh",
  platforms: [.macOS(.v10_15), .iOS(.v13)],
  products: [.library(name: "NIOSSH", targets: ["NIOSSH"])],
  dependencies: [
    .package(url: "https://github.com/apple/swift-nio.git", from: "2.81.0"),
    .package(url: "https://github.com/apple/swift-crypto.git", "1.0.0"..<"4.0.0"),
    .package(url: "https://github.com/apple/swift-atomics.git", from: "1.0.2"),
  ],
  targets: [
    .target(
      name: "NIOSSH",
      dependencies: [
        .product(name: "NIO", package: "swift-nio"),
        .product(name: "NIOCore", package: "swift-nio"),
        .product(name: "NIOConcurrencyHelpers", package: "swift-nio"),
        .product(name: "NIOFoundationCompat", package: "swift-nio"),
        .product(name: "Crypto", package: "swift-crypto"),
        .product(name: "Atomics", package: "swift-atomics"),
      ]
    ),
  ]
)
