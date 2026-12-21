import NIOCore

/// Joins two channels on the same event loop: what one reads the other writes, with backpressure
/// (a side that can't take more stops the other reading) and half-close passed along.
/// After the GlueHandler in SwiftNIO's examples (Apache-2.0).
final class GlueHandler: ChannelDuplexHandler, @unchecked Sendable {
  typealias InboundIn = NIOAny
  typealias OutboundIn = NIOAny
  typealias OutboundOut = NIOAny

  private var partner: GlueHandler?
  private var context: ChannelHandlerContext?
  private var pendingRead = false

  private init() {}

  static func matchedPair() -> (GlueHandler, GlueHandler) {
    let a = GlueHandler()
    let b = GlueHandler()
    a.partner = b
    b.partner = a
    return (a, b)
  }

  private func partnerWrite(_ data: NIOAny) { context?.write(data, promise: nil) }
  private func partnerFlush() { context?.flush() }
  private func partnerWriteEOF() { context?.close(mode: .output, promise: nil) }
  private func partnerCloseFull() { context?.close(promise: nil) }
  private func partnerBecameWritable() {
    if pendingRead {
      pendingRead = false
      context?.read()
    }
  }
  private var partnerWritable: Bool { context?.channel.isWritable ?? false }

  func handlerAdded(context: ChannelHandlerContext) {
    self.context = context
    // the partner may have wanted to read before this side was there to write to
    if context.channel.isWritable { partner?.partnerBecameWritable() }
  }

  func channelActive(context: ChannelHandlerContext) {
    partner?.partnerBecameWritable()
    context.fireChannelActive()
  }

  func handlerRemoved(context: ChannelHandlerContext) {
    self.context = nil
    partner = nil
  }

  func channelRead(context: ChannelHandlerContext, data: NIOAny) {
    partner?.partnerWrite(data)
  }

  func channelReadComplete(context: ChannelHandlerContext) { partner?.partnerFlush() }

  func channelInactive(context: ChannelHandlerContext) { partner?.partnerCloseFull() }

  func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
    if let e = event as? ChannelEvent, case .inputClosed = e {
      partner?.partnerWriteEOF()
    }
    context.fireUserInboundEventTriggered(event)
  }

  func errorCaught(context: ChannelHandlerContext, error: Error) { partner?.partnerCloseFull() }

  func channelWritabilityChanged(context: ChannelHandlerContext) {
    if context.channel.isWritable { partner?.partnerBecameWritable() }
  }

  func read(context: ChannelHandlerContext) {
    if let partner, partner.partnerWritable {
      context.read()
    } else {
      pendingRead = true
    }
  }
}
