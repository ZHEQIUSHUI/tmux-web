// Checks the tunnel against a real server, on Linux or a Mac:
//   HOST=… PORT=22 SSH_USER=… KEY_FILE=… PASSWORD=… REMOTE_PORT=8080 LOCAL_PORT=18080 swift run tunnel-check
// Logs in, forwards, fetches http://127.0.0.1:LOCAL_PORT/ through it several times in parallel, checks
// the connection, then closes.
import Foundation
import TunnelCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

let env = ProcessInfo.processInfo.environment
func need(_ k: String) -> String {
  guard let v = env[k], !v.isEmpty else { fatalError("set \(k)") }
  return v
}

let config = TunnelConfig(
  host: need("HOST"), port: Int(env["PORT"] ?? "22") ?? 22, user: need("SSH_USER"),
  privateKey: env["KEY_FILE"].map { (try? String(contentsOfFile: $0, encoding: .utf8)) ?? "" } ?? "",
  password: env["PASSWORD"] ?? "", remotePort: Int(env["REMOTE_PORT"] ?? "8080") ?? 8080,
  localPort: Int(env["LOCAL_PORT"] ?? "18080") ?? 18080, knownHostKey: env["KNOWN_HOST_KEY"])

let tunnel = Tunnel(config)
let t0 = Date()
do {
  try await tunnel.start()
} catch {
  print("FAIL start:", error.localizedDescription, error)
  exit(1)
}
print(String(format: "logged in + listening in %.2fs, host key: %@", Date().timeIntervalSince(t0), tunnel.hostKey ?? "?"))

if let hold = env["HOLD"].flatMap(Double.init) { try? await Task.sleep(nanoseconds: UInt64(hold * 1e9)) }
let url = URL(string: "http://127.0.0.1:\(config.localPort)/")!
var ok = 0
await withTaskGroup(of: Bool.self) { g in
  for _ in 0..<8 {
    g.addTask {
      guard let (data, resp) = try? await URLSession.shared.data(from: url) else { return false }
      return (resp as? HTTPURLResponse)?.statusCode == 200 && data.count > 100
    }
  }
  for await r in g where r { ok += 1 }
}
print("parallel fetches ok: \(ok)/8")
print("check():", await tunnel.check())
await tunnel.close()
print("closed; check():", await tunnel.check())
exit(ok == 8 ? 0 : 1)
