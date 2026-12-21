import _CryptoExtras
import Crypto
import Foundation
import NIOCore
import NIOSSH

// A server's RSA host key, checked with rsa-sha2-512 or rsa-sha2-256 signatures (RFC 8332), the only
// ones OpenSSH 8.8+ still makes. SwiftNIO SSH has no RSA; its key exchange is patched to offer these
// (Vendor/swift-nio-ssh/PATCHES.md). For logging in with an RSA key we still use Citadel's.

/// "ssh-rsa" key: e and n as mpints
struct RSAHostKey: NIOSSHPublicKeyProtocol {
  static let publicKeyPrefix = "ssh-rsa"
  let e: Data
  let n: Data

  /// once, before the first connection
  static let registered: Void = {
    NIOSSHAlgorithms.register(publicKey: RSAHostKey.self, signature: RSASHA512Signature.self)
    NIOSSHAlgorithms.register(publicKey: RSAHostKey.self, signature: RSASHA256Signature.self)
  }()

  var rawRepresentation: Data {
    var buffer = ByteBuffer()
    _ = write(to: &buffer)
    return Data(buffer.readableBytesView)
  }

  func isValidSignature<D: DataProtocol>(_ signature: NIOSSHSignatureProtocol, for data: D) -> Bool {
    // mpints carry a leading zero byte when the top bit is set
    guard let key = try? _RSA.Signing.PublicKey(n: Data(n.drop { $0 == 0 }), e: Data(e.drop { $0 == 0 })) else { return false }
    switch signature {
    case let s as RSASHA512Signature:
      return key.isValidSignature(_RSA.Signing.RSASignature(rawRepresentation: s.rawRepresentation), for: SHA512.hash(data: data), padding: .insecurePKCS1v1_5)
    case let s as RSASHA256Signature:
      return key.isValidSignature(_RSA.Signing.RSASignature(rawRepresentation: s.rawRepresentation), for: SHA256.hash(data: data), padding: .insecurePKCS1v1_5)
    default:
      return false
    }
  }

  func write(to buffer: inout ByteBuffer) -> Int {
    writeString(e, to: &buffer) + writeString(n, to: &buffer)
  }

  static func read(from buffer: inout ByteBuffer) throws -> RSAHostKey {
    guard let e = readString(&buffer), let n = readString(&buffer) else { throw TunnelError.forwardFailed("服务器的 RSA 主机密钥格式不对") }
    return RSAHostKey(e: e, n: n)
  }
}

struct RSASHA512Signature: NIOSSHSignatureProtocol {
  static let signaturePrefix = "rsa-sha2-512"
  let rawRepresentation: Data
  func write(to buffer: inout ByteBuffer) -> Int { writeString(rawRepresentation, to: &buffer) }
  static func read(from buffer: inout ByteBuffer) throws -> Self {
    guard let raw = readString(&buffer) else { throw TunnelError.forwardFailed("服务器的 RSA 签名格式不对") }
    return Self(rawRepresentation: raw)
  }
}

struct RSASHA256Signature: NIOSSHSignatureProtocol {
  static let signaturePrefix = "rsa-sha2-256"
  let rawRepresentation: Data
  func write(to buffer: inout ByteBuffer) -> Int { writeString(rawRepresentation, to: &buffer) }
  static func read(from buffer: inout ByteBuffer) throws -> Self {
    guard let raw = readString(&buffer) else { throw TunnelError.forwardFailed("服务器的 RSA 签名格式不对") }
    return Self(rawRepresentation: raw)
  }
}

/// SSH "string": a 4-byte length, then the bytes
private func writeString(_ data: Data, to buffer: inout ByteBuffer) -> Int {
  buffer.writeInteger(UInt32(data.count)) + buffer.writeBytes(data)
}

private func readString(_ buffer: inout ByteBuffer) -> Data? {
  guard let length = buffer.getInteger(at: buffer.readerIndex, as: UInt32.self),
        let bytes = buffer.getBytes(at: buffer.readerIndex + 4, length: Int(length)) else { return nil }
  buffer.moveReaderIndex(forwardBy: 4 + Int(length))
  return Data(bytes)
}
