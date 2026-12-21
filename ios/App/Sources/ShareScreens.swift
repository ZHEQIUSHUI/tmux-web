import AVFoundation
import CoreImage.CIFilterBuiltins
import SwiftUI

/// Share servers with another device over the LAN, or take them from one. Opened from the list's
/// toolbar, or by a scanned tmuxweb:// code (`incoming`).
struct ShareView: View {
  @EnvironmentObject var store: Store
  @Environment(\.dismiss) private var dismiss
  @StateObject private var service = ShareService()
  var incoming: ShareLink?

  @State private var tab = 1
  @State private var scanning = false
  @State private var busy = false
  @State private var result: String?
  @State private var failure: String?

  // send
  @State private var selected: Set<UUID> = []
  @State private var password = ShareProtocol.randomPassword()
  @State private var port = String(ShareProtocol.defaultPort)
  /// a computer's tmuxweb://receive code: send the chosen servers to it
  @State private var pushTarget: ShareLink?

  // receive by hand
  @State private var host = ""
  @State private var receivePort = String(ShareProtocol.defaultPort)
  @State private var receivePassword = ""

  var body: some View {
    NavigationStack {
      Form {
        Picker("", selection: $tab) {
          Text("从其他设备获取").tag(1)
          Text("共享给其他设备").tag(0)
        }
        .pickerStyle(.segmented)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets())

        if let result {
          Section {
            Label(result, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
          }
        }
        if let message = failure ?? service.error {
          Section {
            Label(message, systemImage: "exclamationmark.circle.fill").foregroundStyle(.red)
          }
        }
        if tab == 1 { receiver } else { sender }
      }
      .navigationTitle("共享配置")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
      }
      .disabled(busy)
      .overlay { if busy { ProgressView().controlSize(.large) } }
      .fullScreenCover(isPresented: $scanning) {
        ScannerScreen { text in
          scanning = false
          handle(text)
        }
      }
      .onAppear {
        selected = Set(store.profiles.map(\.id))
        if let incoming { handle(incoming.text) }
      }
      .onDisappear { service.stop() }
      .onChange(of: tab) { _, _ in failure = nil; result = nil }
    }
  }

  // MARK: - receive

  @ViewBuilder private var receiver: some View {
    Section {
      Button { failure = nil; result = nil; scanning = true } label: {
        Label("扫码导入", systemImage: "qrcode.viewfinder").font(.headline)
      }
      Button {
        failure = nil
        result = nil
        guard let text = UIPasteboard.general.string, ShareLink(text) != nil else {
          failure = "剪贴板里没有 tmuxweb:// 共享链接"
          return
        }
        handle(text)
      } label: {
        Label("粘贴共享链接", systemImage: "doc.on.clipboard")
      }
    } footer: {
      Text("在电脑或另一台手机的 tmux-web App 里打开「共享配置 → 共享给其他设备」，扫它显示的二维码。电脑上显示的「等对方发过来」二维码也可以扫，会把这里选中的服务器发过去。")
    }
    Section {
      TextField("对方 IP，比如 192.168.1.23", text: $host)
        .keyboardType(.numbersAndPunctuation).textInputAutocapitalization(.never).autocorrectionDisabled()
      TextField("端口", text: $receivePort).keyboardType(.numberPad)
      SecureField("访问密码", text: $receivePassword)
      Button("获取并导入") { receiveByHand() }
        .disabled(host.trimmingCharacters(in: .whitespaces).isEmpty || receivePassword.isEmpty || Int(receivePort) == nil)
    } header: {
      Text("或者手动填写")
    }
  }

  private func receiveByHand() {
    let (h, p) = ShareClient.parseTarget(host, fallback: Int(receivePort) ?? ShareProtocol.defaultPort)
    run {
      let payload = try await ShareClient.fetch(host: h, port: p, password: receivePassword)
      receivePassword = ""
      return store.importShared(payload).text
    }
  }

  /// a scanned or pasted code: take from a sharing device, or send to a waiting one
  private func handle(_ text: String) {
    guard let link = ShareLink(text) else {
      failure = "这不是 tmux-web 的共享二维码"
      return
    }
    if link.receive {
      tab = 0
      pushTarget = link
      return
    }
    tab = 1
    run { store.importShared(try await ShareClient.fetch(link)).text }
  }

  private func run(_ work: @escaping () async throws -> String) {
    failure = nil
    result = nil
    busy = true
    Task {
      do { result = try await work() } catch { failure = error.localizedDescription }
      busy = false
    }
  }

  // MARK: - send

  @ViewBuilder private var sender: some View {
    if let target = pushTarget {
      Section {
        Text("发送到 \(target.hosts.joined(separator: " / "))").font(.headline)
        Button("发送选中的 \(selected.count) 个服务器") {
          let payload = SharedPayload.from(store.sorted.filter { selected.contains($0.id) })
          run {
            let text = try await ShareClient.push(target, payload: payload)
            pushTarget = nil
            return text
          }
        }
        .disabled(selected.isEmpty)
        Button("取消", role: .cancel) { pushTarget = nil }
      } footer: {
        Text("对方的二维码里带着密码，内容加密后发送。")
      }
      serverPicker
    } else if let running = service.running {
      Section {
        if let link = service.link, let qr = qrImage(link.text) {
          HStack {
            Spacer()
            Image(uiImage: qr).interpolation(.none).resizable()
              .frame(width: 230, height: 230)
              .padding(12)
              .background(RoundedRectangle(cornerRadius: 12).fill(Color.white))
            Spacer()
          }
          .listRowBackground(Color.clear)
          Button { UIPasteboard.general.string = link.text } label: {
            Label("复制共享链接（含密码）", systemImage: "doc.on.doc")
          }
        }
        ForEach(running.addresses, id: \.self) { ip in
          LabeledContent("地址", value: "\(ip):\(running.port)").textSelection(.enabled)
        }
        if running.addresses.isEmpty {
          Text("没有找到局域网地址：连上 Wi-Fi 再试").foregroundStyle(.red)
        }
        Button("停止共享", role: .destructive) { service.stop() }
      } header: {
        Text("正在共享 \(running.profileCount) 个服务器")
      } footer: {
        Text("在另一台设备的 tmux-web App 里选「从其他设备获取 → 扫码导入」扫这个二维码，两台设备要在同一个局域网。离开这个页面或 App 切到后台，共享就停了。")
      }
    } else {
      serverPicker
      Section {
        HStack {
          SecureField("至少 \(ShareProtocol.minPassword) 位", text: $password)
          Button("随机") { password = ShareProtocol.randomPassword() }.buttonStyle(.borderless)
        }
        TextField("端口", text: $port).keyboardType(.numberPad)
        Button(service.starting ? "正在启动…" : "开始共享") {
          let payload = SharedPayload.from(store.sorted.filter { selected.contains($0.id) })
          service.start(payload: payload, password: password, port: Int(port) ?? ShareProtocol.defaultPort)
        }
        .disabled(service.starting || selected.isEmpty || password.count < ShareProtocol.minPassword)
      } header: {
        Text("访问密码和端口")
      } footer: {
        Text("会带上地址、账号、密码和私钥，用访问密码加密。二维码里含密码，扫码即可导入，只给信任的人扫。")
      }
    }
  }

  private var serverPicker: some View {
    Section {
      if store.profiles.isEmpty {
        Text("还没有服务器").foregroundStyle(.secondary)
      }
      ForEach(store.sorted) { p in
        Button {
          if selected.contains(p.id) { selected.remove(p.id) } else { selected.insert(p.id) }
        } label: {
          HStack {
            Image(systemName: selected.contains(p.id) ? "checkmark.circle.fill" : "circle")
              .foregroundStyle(selected.contains(p.id) ? Color.accentColor : .secondary)
            VStack(alignment: .leading) {
              Text(p.title).foregroundStyle(.primary)
              Text(p.subtitle).font(.caption).foregroundStyle(.secondary)
            }
          }
        }
      }
    } header: {
      HStack {
        Text("选择要共享的服务器")
        Spacer()
        Button(selected.count == store.profiles.count ? "全不选" : "全选") {
          selected = selected.count == store.profiles.count ? [] : Set(store.profiles.map(\.id))
        }
        .font(.caption)
      }
    }
  }
}

func qrImage(_ text: String) -> UIImage? {
  let f = CIFilter.qrCodeGenerator()
  f.message = Data(text.utf8)
  f.correctionLevel = "M"
  guard let out = f.outputImage, let cg = CIContext().createCGImage(out, from: out.extent) else { return nil }
  return UIImage(cgImage: cg)
}

// MARK: - the QR scanner

struct ScannerScreen: View {
  @Environment(\.dismiss) private var dismiss
  var onCode: (String) -> Void
  @State private var denied = false

  var body: some View {
    ZStack(alignment: .top) {
      Color.black.ignoresSafeArea()
      if denied {
        VStack(spacing: 14) {
          Text("没有相机权限").font(.headline)
          Text("在「设置 → tmux-web」里打开相机，或者回去用「粘贴共享链接」。").multilineTextAlignment(.center)
          Button("打开设置") {
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
          }
          .buttonStyle(.borderedProminent)
        }
        .foregroundStyle(.white).padding(30).frame(maxHeight: .infinity)
      } else {
        QRScanner(onCode: onCode).ignoresSafeArea()
        RoundedRectangle(cornerRadius: 18).strokeBorder(.white.opacity(0.85), lineWidth: 3)
          .frame(width: 250, height: 250).frame(maxHeight: .infinity)
      }
      HStack {
        Text("对准 tmux-web 的共享二维码").foregroundStyle(.white)
        Spacer()
        Button { dismiss() } label: {
          Image(systemName: "xmark.circle.fill").font(.title).foregroundStyle(.white.opacity(0.9))
        }
      }
      .padding()
    }
    .task {
      switch AVCaptureDevice.authorizationStatus(for: .video) {
      case .authorized: break
      case .notDetermined: denied = !(await AVCaptureDevice.requestAccess(for: .video))
      default: denied = true
      }
    }
  }
}

private struct QRScanner: UIViewRepresentable {
  var onCode: (String) -> Void

  func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

  func makeUIView(context: Context) -> Preview {
    let view = Preview()
    let session = context.coordinator.session
    view.layer.session = session
    view.layer.videoGravity = .resizeAspectFill
    if let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) {
      session.addInput(input)
      let output = AVCaptureMetadataOutput()
      if session.canAddOutput(output) {
        session.addOutput(output)
        output.setMetadataObjectsDelegate(context.coordinator, queue: .main)
        output.metadataObjectTypes = [.qr]
      }
      DispatchQueue.global(qos: .userInitiated).async { session.startRunning() }
    }
    return view
  }

  func updateUIView(_ view: Preview, context: Context) {}

  static func dismantleUIView(_ view: Preview, coordinator: Coordinator) {
    let session = coordinator.session
    DispatchQueue.global(qos: .userInitiated).async { session.stopRunning() }
  }

  final class Preview: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    override var layer: AVCaptureVideoPreviewLayer { super.layer as! AVCaptureVideoPreviewLayer }
  }

  final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
    let session = AVCaptureSession()
    let onCode: (String) -> Void
    private var done = false

    init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
      guard !done, let code = objects.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first,
            ShareLink(code) != nil else { return }
      done = true
      UINotificationFeedbackGenerator().notificationOccurred(.success)
      onCode(code)
    }
  }
}
