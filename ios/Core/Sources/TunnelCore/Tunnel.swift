import Citadel
import Crypto
import Foundation
import NIOCore
import NIOPosix
import NIOSSH

/// Where to log in and what to forward: like `ssh -p port -L 127.0.0.1:localPort:remoteHost:remotePort user@host`.
public struct TunnelConfig: Sendable {
  public var host: String
  public var port: Int
  public var user: String
  /// OpenSSH private key text (ed25519 or RSA), or empty
  public var privateKey: String
  public var keyPassphrase: String
  /// empty: no password
  public var password: String
  public var remoteHost: String
  public var remotePort: Int
  public var localPort: Int
  /// the server's key from an earlier login ("ssh-ed25519 AAAA…"), or nil the first time
  public var knownHostKey: String?

  public init(
    host: String, port: Int = 22, user: String, privateKey: String = "", keyPassphrase: String = "",
    password: String = "", remoteHost: String = "127.0.0.1", remotePort: Int = 8080, localPort: Int,
    knownHostKey: String? = nil
  ) {
    self.host = host
    self.port = port
    self.user = user
    self.privateKey = privateKey
    self.keyPassphrase = keyPassphrase
    self.password = password
    self.remoteHost = remoteHost
    self.remotePort = remotePort
    self.localPort = localPort
    self.knownHostKey = knownHostKey
  }
}

public enum TunnelError: LocalizedError {
  case badKey(String)
  case hostKeyChanged(seen: String)
  case loginFailed
  case portInUse(Int)
  case forwardFailed(String)

  public var errorDescription: String? {
    switch self {
    case .badKey(let why): return "私钥读不出来：\(why)"
    case .hostKeyChanged:
      return "服务器的主机密钥和上次不一样，为防止冒充已拒绝连接。如果服务器重装过，在编辑页「忘记主机密钥」后重试。"
    case .loginFailed: return "登录失败：私钥或密码不对，或者服务器不接受这种登录方式。"
    case .portInUse(let p): return "本地端口 \(p) 已被占用，换一个本地端口试试。"
    case .forwardFailed(let why): return "端口转发失败：\(why)"
    }
  }
}

/// Reads an OpenSSH private key into what NIOSSH signs with.
public func loadPrivateKey(_ text: String, passphrase: String) throws -> NIOSSHPrivateKey {
  let text = text.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
  let pass = passphrase.isEmpty ? nil : Data(passphrase.utf8)
  let type: SSHKeyType
  do {
    type = try SSHKeyDetection.detectPrivateKeyType(from: text)
  } catch {
    throw TunnelError.badKey("不是 OpenSSH 格式的私钥（-----BEGIN OPENSSH PRIVATE KEY-----）")
  }
  do {
    switch type.rawValue {
    case "ssh-ed25519":
      return NIOSSHPrivateKey(ed25519Key: try Curve25519.Signing.PrivateKey(sshEd25519: text, decryptionKey: pass))
    case "ssh-rsa":
      return NIOSSHPrivateKey(custom: try Insecure.RSA.PrivateKey(sshRsa: text, decryptionKey: pass))
    default:
      throw TunnelError.badKey("暂不支持 \(type.rawValue) 类型，请用 ed25519 或 RSA 私钥")
    }
  } catch let e as TunnelError {
    throw e
  } catch {
    throw TunnelError.badKey(pass == nil ? "私钥可能有口令，请填写私钥口令" : "口令不对或私钥已损坏")
  }
}

/// Offers the key, then the password, in whatever order the server asks: a server may want both
/// in turn (`AuthenticationMethods publickey,password`), which is a partial success after the first.
final class Credentials: NIOSSHClientUserAuthenticationDelegate, @unchecked Sendable {
  let user: String
  let key: NIOSSHPrivateKey?
  let password: String
  private var keyOffered = false
  private var passwordOffered = false

  init(user: String, key: NIOSSHPrivateKey?, password: String) {
    self.user = user
    self.key = key
    self.password = password
  }

  func nextAuthenticationType(
    availableMethods: NIOSSHAvailableUserAuthenticationMethods,
    nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
  ) {
    if ProcessInfo.processInfo.environment["TUNNEL_DEBUG"] != nil {
      print("auth: server allows publickey=\(availableMethods.contains(.publicKey)) password=\(availableMethods.contains(.password)) keyOffered=\(keyOffered) pwOffered=\(passwordOffered)")
    }
    if let key, !keyOffered, availableMethods.contains(.publicKey) {
      keyOffered = true
      nextChallengePromise.succeed(.init(username: user, serviceName: "", offer: .privateKey(.init(privateKey: key))))
    } else if !password.isEmpty, !passwordOffered, availableMethods.contains(.password) {
      passwordOffered = true
      nextChallengePromise.succeed(.init(username: user, serviceName: "", offer: .password(.init(password: password))))
    } else {
      nextChallengePromise.fail(TunnelError.loginFailed)
    }
  }
}

/// Trust on first use: the key seen the first time is kept by the app; a different one later is refused.
final class HostKeyCheck: NIOSSHClientServerAuthenticationDelegate, @unchecked Sendable {
  let known: String?
  private(set) var seen: String?

  init(known: String?) { self.known = known }

  func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
    let text = String(openSSHPublicKey: hostKey)
    seen = text
    if let known, !known.isEmpty, known != text {
      validationCompletePromise.fail(TunnelError.hostKeyChanged(seen: text))
    } else {
      validationCompletePromise.succeed(())
    }
  }
}

/// One SSH login with a local port forwarded through it. Everything runs on one event loop, so the
/// two halves of each forwarded connection can be glued together directly.
public final class Tunnel: @unchecked Sendable {
  public let config: TunnelConfig
  /// the server's host key as seen at login (to remember for next time)
  public private(set) var hostKey: String?
  /// called once when the SSH connection ends by itself (not after close())
  public var onDisconnect: (@Sendable () -> Void)?

  private let group = MultiThreadedEventLoopGroup(numberOfThreads: 1)
  private var loop: EventLoop { group.next() }
  private var ssh: Channel?
  private var server: Channel?
  private var closed = false

  public init(_ config: TunnelConfig) { self.config = config }

  deinit { group.shutdownGracefully { _ in } }

  public var isConnected: Bool { ssh?.isActive ?? false }

  /// Logs in and starts listening on 127.0.0.1:localPort. Throws a TunnelError (or a network error).
  public func start() async throws {
    _ = RSAHostKey.registered
    let key = config.privateKey.isEmpty ? nil : try loadPrivateKey(config.privateKey, passphrase: config.keyPassphrase)
    let credentials = Credentials(user: config.user, key: key, password: config.password)
    let check = HostKeyCheck(known: config.knownHostKey)
    let loop = self.loop
    let loggedIn = loop.makePromise(of: Void.self)

    let ssh: Channel
    do {
      ssh = try await ClientBootstrap(group: loop)
        .connectTimeout(.seconds(15))
        .channelOption(ChannelOptions.socketOption(.so_keepalive), value: 1)
        .channelInitializer { ch in
          ch.eventLoop.makeCompletedFuture {
            try ch.pipeline.syncOperations.addHandlers([
              NIOSSHHandler(
                role: .client(.init(userAuthDelegate: credentials, serverAuthDelegate: check)),
                allocator: ch.allocator, inboundChildChannelInitializer: nil),
              LoginWatcher(loggedIn),
            ])
          }
        }
        .connect(host: config.host, port: config.port).get()
    } catch {
      loggedIn.fail(error)
      throw TunnelError.forwardFailed("连不上 \(config.host):\(config.port)（\(describe(error))）")
    }
    do {
      try await loggedIn.futureResult.get()
    } catch {
      try? await ssh.close()
      if let e = error as? TunnelError { throw e }
      throw TunnelError.forwardFailed("登录时出错：\(error)")
    }
    hostKey = check.seen
    self.ssh = ssh
    ssh.closeFuture.whenComplete { [weak self] _ in
      guard let self, !self.closed else { return }
      self.server?.close(promise: nil)
      self.onDisconnect?()
    }

    let target = (config.remoteHost, config.remotePort)
    do {
      server = try await ServerBootstrap(group: loop)
        .serverChannelOption(ChannelOptions.socketOption(.so_reuseaddr), value: 1)
        .childChannelOption(ChannelOptions.autoRead, value: false)
        .childChannelInitializer { local in
          let (a, b) = GlueHandler.matchedPair()
          return Tunnel.openForward(on: ssh, to: target, from: local.remoteAddress, extra: [b])
            .flatMap { _ in local.pipeline.addHandler(a) }
            .map { local.setOption(ChannelOptions.autoRead, value: true).whenComplete { _ in } }
            .flatMapError { _ in local.close() }
        }
        .bind(host: "127.0.0.1", port: config.localPort).get()
    } catch {
      try? await ssh.close()
      if (error as? IOError)?.errnoCode == EADDRINUSE { throw TunnelError.portInUse(config.localPort) }
      throw TunnelError.forwardFailed(error.localizedDescription)
    }
  }

  /// Opens a direct-tcpip channel (what `ssh -L` uses for each connection) carrying plain bytes.
  private static func openForward(
    on ssh: Channel, to target: (String, Int), from: SocketAddress?, extra: [ChannelHandler]
  ) -> EventLoopFuture<Channel> {
    let promise = ssh.eventLoop.makePromise(of: Channel.self)
    do {
      let handler = try ssh.pipeline.syncOperations.handler(type: NIOSSHHandler.self)
      let origin = try from ?? SocketAddress(ipAddress: "127.0.0.1", port: 0)
      handler.createChannel(promise, channelType: .directTCPIP(.init(targetHost: target.0, targetPort: target.1, originatorAddress: origin))) { child, _ in
        child.eventLoop.makeCompletedFuture {
          try child.pipeline.syncOperations.addHandlers([BytesCodec()] + extra)
        }.flatMap { child.setOption(ChannelOptions.allowRemoteHalfClosure, value: true) }
      }
    } catch {
      promise.fail(error)
    }
    return promise.futureResult
  }

  /// Is the connection still good? Opens (and closes) one forwarded connection, within the timeout.
  public func check(timeout: TimeAmount = .seconds(6)) async -> Bool {
    guard let ssh, ssh.isActive else { return false }
    let attempt = ssh.eventLoop.flatSubmit {
      Tunnel.openForward(on: ssh, to: (self.config.remoteHost, self.config.remotePort), from: nil, extra: [])
    }.flatMap { $0.close() }
    let timer = ssh.eventLoop.scheduleTask(in: timeout) {}
    let result = ssh.eventLoop.makePromise(of: Bool.self)
    attempt.whenComplete { r in
      timer.cancel()
      if case .success = r { result.succeed(true) } else { result.succeed(false) }
    }
    timer.futureResult.whenSuccess { result.succeed(false) }
    return (try? await result.futureResult.get()) ?? false
  }

  public func close() async {
    closed = true
    try? await server?.close()
    try? await ssh?.close()
    server = nil
    ssh = nil
  }
}

/// Completes the promise when the login succeeds, or fails it with what went wrong.
final class LoginWatcher: ChannelInboundHandler, @unchecked Sendable {
  typealias InboundIn = Any
  private let promise: EventLoopPromise<Void>
  private var done = false

  init(_ promise: EventLoopPromise<Void>) { self.promise = promise }

  private func finish(_ error: Error?) {
    guard !done else { return }
    done = true
    if let error { promise.fail(error) } else { promise.succeed(()) }
  }

  func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
    if event is UserAuthSuccessEvent { finish(nil) }
    context.fireUserInboundEventTriggered(event)
  }

  func errorCaught(context: ChannelHandlerContext, error: Error) {
    finish(error)
    context.close(promise: nil)
  }

  func channelInactive(context: ChannelHandlerContext) {
    finish(TunnelError.forwardFailed("服务器断开了连接"))
    context.fireChannelInactive()
  }
}

/// SSH channel data ⇄ plain bytes.
final class BytesCodec: ChannelDuplexHandler, @unchecked Sendable {
  typealias InboundIn = SSHChannelData
  typealias InboundOut = ByteBuffer
  typealias OutboundIn = ByteBuffer
  typealias OutboundOut = SSHChannelData

  func channelRead(context: ChannelHandlerContext, data: NIOAny) {
    let data = unwrapInboundIn(data)
    guard case .channel = data.type, case .byteBuffer(let bytes) = data.data else { return }
    context.fireChannelRead(wrapInboundOut(bytes))
  }

  func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
    context.write(wrapOutboundOut(SSHChannelData(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))), promise: promise)
  }
}

/// A readable reason for a network error (NIO's own descriptions say little).
func describe(_ error: Error) -> String {
  if let e = error as? NIOConnectionError {
    if let dns = e.dnsAAAAError ?? e.dnsAError, e.connectionErrors.isEmpty { return "找不到这个地址：\(dns)" }
    if let first = e.connectionErrors.first { return describe(first.error) }
    return "连接失败"
  }
  if let e = error as? IOError {
    switch e.errnoCode {
    case ECONNREFUSED: return "对方拒绝连接，端口不对或 SSH 没开"
    case ETIMEDOUT, EHOSTUNREACH, ENETUNREACH: return "网络不通"
    default: return e.description
    }
  }
  if error is ChannelError, case .connectTimeout = error as! ChannelError { return "连接超时，网络不通或地址不对" }
  return String(describing: error)
}
