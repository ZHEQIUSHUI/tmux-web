import SwiftUI
import UniformTypeIdentifiers

// MARK: - the server list

struct HomeView: View {
  @EnvironmentObject var store: Store
  @EnvironmentObject var conn: Connection
  @State private var editing: Profile?
  @State private var deleting: Profile?
  @State private var sharing: ShareRequest?
  @AppStorage(Look.key) private var look = Look.auto
  @AppStorage("scene") private var showScene = true
  @Environment(\.scenePhase) private var phase

  /// The tree gets what the servers leave free, within limits; none on a screen too low for both.
  private func sceneHeight(_ size: CGSize) -> CGFloat? {
    guard showScene, size.height > 480 else { return nil }
    // (a phone: its upper third lies over the end of the list)
    if size.width < 600 { return min(size.height * 0.5, 350) }
    let servers = 50 + CGFloat(max(1, store.profiles.count)) * 84
    return min(max(size.height - servers, 290), size.height * 0.62, size.width * 1.1)
  }

  var body: some View {
    NavigationStack {
      GeometryReader { area in
      let scene = sceneHeight(area.size)
      let blend = area.size.width < 600 ? (scene ?? 0) / 3 : 0
      ZStack(alignment: .bottom) {
      if let scene {
        SceneView(playing: !conn.showingPage && phase != .background) { withAnimation { showScene = false } }
          .frame(height: scene)
      }
      List {
        if store.profiles.isEmpty {
          Section {
            VStack(alignment: .leading, spacing: 8) {
              Text("还没有服务器").font(.headline)
              Text("点右上角 ＋ 添加；或者点左上角扫码，从电脑或另一台手机的 tmux-web App 导入。")
                .font(.subheadline).foregroundStyle(.secondary)
            }
            .padding(.vertical, 6)
          }
        }
        ForEach(store.sorted) { p in
          Button { conn.open(p) } label: { row(p) }
            .foregroundStyle(.primary)
            .swipeActions {
              Button("删除", role: .destructive) { deleting = p }
              Button("编辑") { editing = p }.tint(.blue)
            }
            .contextMenu {
              Button { conn.open(p) } label: { Label("连接", systemImage: "play") }
              Button { editing = p } label: { Label("编辑", systemImage: "pencil") }
              Button { duplicate(p) } label: { Label("复制一份", systemImage: "plus.square.on.square") }
              if conn.states[p.id] != nil {
                Button { conn.close(p.id) } label: { Label("断开", systemImage: "xmark.circle") }
              }
              Button(role: .destructive) { deleting = p } label: { Label("删除", systemImage: "trash") }
            }
        }
      }
      .scrollContentBackground(.hidden)
      // on a phone the list goes out where the picture comes in; its last row can still be pulled clear of that
      .contentMargins(.bottom, blend > 0 ? blend : nil, for: .scrollContent)
      .mask {
        VStack(spacing: 0) {
          Color.black
          LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black.opacity(0.8), location: 0.3), .init(color: .black.opacity(0.3), location: 0.65), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
            .frame(height: blend)
        }
      }
      .padding(.bottom, (scene ?? 0) - blend)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
      .background(Color(.systemGroupedBackground))
      }
      // (no title: the servers start right at the top)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button { sharing = ShareRequest() } label: { Image(systemName: "qrcode.viewfinder") }
        }
        ToolbarItem(placement: .topBarTrailing) {
          Menu {
            Picker("外观", selection: $look) {
              ForEach(Look.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            Toggle("显示树和动画", isOn: $showScene)
          } label: { Image(systemName: "circle.lefthalf.filled") }
            .accessibilityLabel("外观")
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button { editing = Profile(localPort: store.nextLocalPort()) } label: { Image(systemName: "plus") }
        }
      }
      .sheet(item: $sharing) { request in
        ShareView(incoming: request.link)
      }
      // the camera app scanned a share code
      .onOpenURL { url in
        if let link = ShareLink(url.absoluteString) { sharing = ShareRequest(link: link) }
      }
      .sheet(item: $editing) { p in
        EditorView(profile: p, isNew: store.profile(p.id) == nil) { saved, connect in
          store.save(saved)
          editing = nil
          if connect {
            // new settings: reconnect it if it's open
            if conn.states[saved.id] != nil { conn.retry(saved.id) }
            conn.open(saved)
          }
        }
      }
      .confirmationDialog("删除「\(deleting?.title ?? "")」？", isPresented: .init(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible) {
        Button("删除", role: .destructive) {
          if let p = deleting {
            conn.close(p.id)
            store.delete(p.id)
          }
          deleting = nil
        }
      }
    }
  }

  private func row(_ p: Profile) -> some View {
    HStack(spacing: 12) {
      Image(systemName: p.mode == .ssh ? "lock.shield" : "globe")
        .font(.title3).foregroundStyle(.tint).frame(width: 30)
      VStack(alignment: .leading, spacing: 3) {
        Text(p.title).font(.body.weight(.medium)).lineLimit(1)
        Text(p.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        if let t = p.lastUsed {
          Text("上次使用 \(t.formatted(.relative(presentation: .named)))").font(.caption2).foregroundStyle(.tertiary)
        }
      }
      Spacer()
      if conn.isConnected(p.id) {
        Text("已连接").font(.caption).padding(.horizontal, 8).padding(.vertical, 3)
          .background(Capsule().fill(Color.green.opacity(0.18))).foregroundStyle(.green)
      }
    }
    .padding(.vertical, 4)
    .contentShape(Rectangle())
  }

  private func duplicate(_ p: Profile) {
    var copy = p
    copy.id = UUID()
    copy.name = p.title + " 副本"
    copy.localPort = store.nextLocalPort()
    copy.lastUsed = nil
    editing = copy
  }
}

// MARK: - adding / editing a server

struct EditorView: View {
  @State var profile: Profile
  let isNew: Bool
  let done: (Profile, _ connect: Bool) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var showPassword = false
  @State private var importingKey = false
  @State private var keyError: String?
  @State private var advanced = false

  init(profile: Profile, isNew: Bool, done: @escaping (Profile, Bool) -> Void) {
    _profile = State(initialValue: profile)
    self.isNew = isNew
    self.done = done
  }

  private var problems: [String: String] { profile.problems() }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("名称（可选）", text: $profile.name)
          Picker("连接方式", selection: $profile.mode) {
            Text("SSH 转发").tag(Profile.Mode.ssh)
            Text("直接访问").tag(Profile.Mode.direct)
          }
          .pickerStyle(.segmented)
        }

        if profile.mode == .direct {
          Section {
            field("网址", "http://10.126.126.2:8080", $profile.directURL, problem: problems["directURL"], keyboard: .URL)
          } footer: {
            Text("手机已经能直接访问服务器时用（比如在局域网里，或开着 EasyTier）。")
          }
        } else {
          Section {
            field("SSH 目标", "用户名@地址", $profile.target, problem: problems["target"], keyboard: .URL)
            number("SSH 端口", $profile.sshPort, problem: problems["sshPort"])
            number("tmux-web 端口", $profile.remotePort, problem: problems["remotePort"])
          } footer: {
            Text("相当于 ssh -L：登录服务器后，把它上面的 tmux-web 转到手机本地打开。")
          }

          Section {
            HStack {
              Group {
                if showPassword {
                  TextField("SSH 密码（可选）", text: $profile.password)
                } else {
                  SecureField("SSH 密码（可选）", text: $profile.password)
                }
              }
              .textInputAutocapitalization(.never).autocorrectionDisabled()
              Button { showPassword.toggle() } label: { Image(systemName: showPassword ? "eye.slash" : "eye") }
                .buttonStyle(.borderless).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 6) {
              Text("SSH 私钥（可选）").font(.subheadline)
              TextEditor(text: $profile.privateKey)
                .font(.system(.caption2, design: .monospaced))
                .frame(minHeight: 90)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .overlay(alignment: .topLeading) {
                  if profile.privateKey.isEmpty {
                    Text("粘贴 -----BEGIN OPENSSH PRIVATE KEY----- …").font(.caption2).foregroundStyle(.tertiary)
                      .padding(.top, 8).padding(.leading, 5).allowsHitTesting(false)
                  }
                }
              HStack {
                Button("从文件导入") { importingKey = true }.buttonStyle(.borderless)
                if !profile.privateKey.isEmpty {
                  Spacer()
                  Button("清除", role: .destructive) { profile.privateKey = "" }.buttonStyle(.borderless)
                }
              }
              if let keyError { Text(keyError).font(.caption).foregroundStyle(.red) }
            }
            if !profile.privateKey.isEmpty {
              SecureField("私钥口令（没有就留空）", text: $profile.keyPassphrase)
            }
            if let p = problems["auth"] { Text(p).font(.caption).foregroundStyle(.red) }
          } header: {
            Text("登录")
          } footer: {
            Text("服务器要求「先私钥、再密码」两步验证时两个都填。支持 ed25519 和 RSA 私钥。")
          }

          Section {
            DisclosureGroup("高级", isExpanded: $advanced) {
              field("远端地址", "127.0.0.1", $profile.remoteHost, problem: nil, keyboard: .URL)
              number("本地端口", $profile.localPort, problem: problems["localPort"])
              if !profile.hostKey.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                  Text("已记住的主机密钥").font(.caption).foregroundStyle(.secondary)
                  Text(profile.hostKey).font(.system(.caption2, design: .monospaced)).lineLimit(2).truncationMode(.middle)
                  Button("忘记主机密钥", role: .destructive) { profile.hostKey = "" }.buttonStyle(.borderless)
                }
              }
            }
          } footer: {
            Text("远端地址：tmux-web 在服务器看来的地址，一般不用改。本地端口每台服务器固定一个，网页的登录状态才能保留。")
          }
        }
      }
      .navigationTitle(isNew ? "添加服务器" : "编辑服务器")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Menu {
            Button("保存") { finish(connect: false) }
            Button("保存并连接") { finish(connect: true) }
          } label: {
            Text("保存").bold()
          } primaryAction: {
            finish(connect: true)
          }
          .disabled(!problems.isEmpty)
        }
      }
      .fileImporter(isPresented: $importingKey, allowedContentTypes: [.data, .text, .item]) { result in
        keyError = nil
        guard case .success(let url) = result else { return }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let text = try? String(contentsOf: url, encoding: .utf8), text.contains("PRIVATE KEY") else {
          keyError = "这个文件不是私钥（应以 -----BEGIN … PRIVATE KEY----- 开头）"
          return
        }
        profile.privateKey = text.trimmingCharacters(in: .whitespacesAndNewlines)
      }
    }
  }

  private func finish(connect: Bool) {
    profile.target = profile.target.trimmingCharacters(in: .whitespacesAndNewlines)
    profile.directURL = profile.directURL.trimmingCharacters(in: .whitespacesAndNewlines)
    profile.remoteHost = profile.remoteHost.trimmingCharacters(in: .whitespacesAndNewlines)
    if profile.remoteHost.isEmpty { profile.remoteHost = "127.0.0.1" }
    done(profile, connect)
  }

  private func field(_ title: String, _ hint: String, _ text: Binding<String>, problem: String?, keyboard: UIKeyboardType) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      LabeledContent(title) {
        TextField(hint, text: text)
          .multilineTextAlignment(.trailing)
          .keyboardType(keyboard)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
      }
      if let problem, !text.wrappedValue.isEmpty { Text(problem).font(.caption).foregroundStyle(.red) }
    }
  }

  private func number(_ title: String, _ value: Binding<Int>, problem: String?) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      LabeledContent(title) {
        TextField("", value: value, format: .number.grouping(.never))
          .multilineTextAlignment(.trailing)
          .keyboardType(.numberPad)
      }
      if let problem { Text(problem).font(.caption).foregroundStyle(.red) }
    }
  }
}

// MARK: - the page, with connecting / reconnecting / failure over it

struct PageScreen: View {
  @EnvironmentObject var store: Store
  @EnvironmentObject var conn: Connection
  @ObservedObject var page: WebPage

  var body: some View {
    VStack(spacing: 0) {
      bar
      ZStack {
        WebPageView(page: page)
          .opacity(conn.pageURL == nil ? 0 : 1)
        overlay
      }
    }
    .background(Color(.systemBackground))
  }

  private var bar: some View {
    HStack(spacing: 4) {
      Button { conn.showList() } label: {
        Image(systemName: "chevron.left").font(.body.weight(.semibold)).frame(width: 40, height: 36)
      }
      Menu {
        ForEach(store.sorted) { p in
          Button {
            conn.open(p)
          } label: {
            if p.id == conn.profile?.id {
              Label(p.title, systemImage: "checkmark")
            } else if conn.isConnected(p.id) {
              Label(p.title, systemImage: "circle.fill")
            } else {
              Text(p.title)
            }
          }
        }
      } label: {
        HStack(spacing: 6) {
          Circle().fill(dotColor).frame(width: 7, height: 7)
          Text(conn.profile?.title ?? "").font(.subheadline.weight(.semibold)).lineLimit(1)
          Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
        }
        .foregroundStyle(.primary)
      }
      Spacer()
      Button { page.reload() } label: { Image(systemName: "arrow.clockwise").frame(width: 40, height: 36) }
      Menu {
        Button { conn.retryNow() } label: { Label("重新连接", systemImage: "arrow.triangle.2.circlepath") }
        Button(role: .destructive) { conn.close() } label: { Label("断开", systemImage: "xmark.circle") }
      } label: {
        Image(systemName: "ellipsis.circle").frame(width: 40, height: 36)
      }
    }
    .padding(.horizontal, 4)
    .frame(height: 40)
    .background(.bar)
  }

  private var dotColor: Color {
    switch conn.state {
    case .ready: return .green
    case .reconnecting, .connecting: return .orange
    case .failed: return .red
    case .idle: return .gray
    }
  }

  @ViewBuilder private var overlay: some View {
    switch conn.state {
    case .connecting(let what):
      VStack(spacing: 14) {
        ProgressView()
        Text(what).foregroundStyle(.secondary)
      }
    case .reconnecting(_, let what):
      VStack {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(what).font(.caption).lineLimit(2)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(.regularMaterial, in: Capsule())
        .padding(.top, 8)
        Spacer()
      }
    case .failed(let why, let hostKeyChanged):
      VStack(spacing: 16) {
        Image(systemName: "exclamationmark.triangle").font(.largeTitle).foregroundStyle(.orange)
        Text("连不上").font(.headline)
        Text(why).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        HStack(spacing: 12) {
          Button("重试") { conn.retryNow() }.buttonStyle(.borderedProminent)
          if hostKeyChanged {
            Button("忘记主机密钥并重试", role: .destructive) { conn.forgetHostKey() }.buttonStyle(.bordered)
          }
          Button("返回") { conn.showList() }.buttonStyle(.bordered)
        }
      }
      .padding(28)
    default:
      EmptyView()
    }
  }
}

/// opens the share screen, with a scanned code to act on
struct ShareRequest: Identifiable {
  let id = UUID()
  var link: ShareLink?
}
