# Changes from upstream

NIOSSH copied from https://github.com/Wellz26/swift-nio-ssh at 0.3.8 (053c2aa), the fork Citadel
depends on; Apache 2.0, see LICENSE.txt. Only `Sources/NIOSSH` is kept, with a smaller Package.swift.
Every change is marked `PATCH(tmux-web)`:

- `Key Exchange/SSHKeyExchangeStateMachine.swift`: a registered `ssh-rsa` key type also offers the
  `rsa-sha2-512` and `rsa-sha2-256` host key algorithms (RFC 8332), and an `ssh-rsa` host key is
  accepted for them. Without it a server with only an RSA host key (OpenSSH 8.8+ no longer allows
  `ssh-rsa` signatures) fails with `keyExchangeNegotiationFailure`.
- `Keys And Signatures/NIOSSHPublicKey.swift`: `register(publicKey:signature:)` keeps each new
  signature type even when the key type is already registered.

The RSA key and signature types themselves are in TunnelCore (`RSAHostKey.swift`).
