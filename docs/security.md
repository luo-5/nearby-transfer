# Nearby Transfer Security Architecture & Threat Model

> **Scope Notice (Path × Security Guarantees)**
>
> The default desktop direct-transfer path currently uses **protocol v1 (`src/core/`)**, NOT protocol v2 (`@luo-5/core`). Check the matrix below before relying on a specific security property:
>
> | Path | Identity / Auth | Key Exchange & Forward Secrecy | Payload Integrity | Metadata Confidentiality |
> | :--- | :--- | :--- | :--- | :--- |
> | **Desktop default v1 (`src/core/`)** | Signed UDP v1 announcements (Ed25519 + ±60s window) & signed transfer requests; **no SAS pairing trust pinning** — manual receiver confirmation is required | **Semi-ephemeral**: sender ephemeral X25519 + receiver **static** X25519 key (not dual-ephemeral forward secrecy) | AES-256-GCM frames + final SHA-256 | Cleartext UDP discovery & request metadata |
> | **Protocol v2 (`@luo-5/core`)** | Persistent Ed25519 + 6-digit SAS pairing + trusted-peer store | **Semi-ephemeral** in current receiver handshake (sender ephemeral X25519 + receiver static X25519) | AES-256-GCM + AAD-bound chunk sequences | Encrypted stream frames; discovery visible on LAN |
> | **HTTPS / WebDAV shared folder** | Self-signed TLS + client pin (TOFU) + Bearer session tokens | TLS (depends on peer cert pin) | HTTPS + atomic temp uploads | Encrypted transport; share names/metadata visible to authorized peers |
> | **LocalSend adapter (preview)** | Optional approval hook; no Nearby SAS identity binding | Optional TLS (verify enabled by default) | Upload SHA-256 / unique non-overwrite filenames | LAN multicast discovery visible |

## 1. Security Principles

Nearby Transfer is engineered around a **Zero-Trust LAN Model**:
* **Untrusted Network**: We assume the local Wi-Fi / Ethernet is hostile, unencrypted, and subject to packet eavesdropping, ARP spoofing, and malicious broadcast injection.
* **Mutual Authentication**: Protocol v2 peers authenticate each other using persistent Ed25519 identity keypairs.
* **Session Key Derivation (Semi-Ephemeral Forward Secrecy)**: Transfer sessions currently combine a freshly generated **sender ephemeral** X25519 keypair with the **receiver static** X25519 keypair. Compromising the receiver's long-term encryption private key can retroactively decrypt captured sessions; full dual-ephemeral PFS is planned for a future protocol revision.
* **Authenticated Encryption**: All chunk payloads use AES-256-GCM with position-bound Additional Authenticated Data (AAD) in protocol v2.

---

## 2. Threat Model & Mitigations

| Threat | Attack Scenario | Mitigation |
| :--- | :--- | :--- |
| **Eavesdropping** | Attacker sniffs Wi-Fi packets to read files | AES-256-GCM payload encryption with 256-bit ECDH session keys |
| **Man-in-the-Middle (MitM)** | Attacker intercepts initial pairing exchange | 6-digit Short Authentication String (SAS) out-of-band visual verification |
| **Replay Attacks** | Attacker replays previous control messages or chunks | Monotonic sequence counters, 30s TTL limits, and task/session/offset AAD binding |
| **Chunk Swapping / Truncation** | Attacker reorders or truncates file chunks | AAD binds `(taskId, path, offset, sequence, plainLength)` to each chunk authentication tag |
| **Path Traversal / Escape** | Malicious sender sends `../../etc/shadow` | Mandatory POSIX relative path validation, prohibition of `..`, `\`, and absolute root escapes |
| **Resource Exhaustion DoS** | Flood of fake discovery datagrams or TCP connections | Connection limits (max 16 global, 4 per IP) and sliding-window rate limiters |

---

## 3. Cryptographic Key Lifecycle

1. **Ed25519 Identity Keypair**:
   * *Purpose*: Device identity, announcement signatures, pairing verification, control message authentication.
   * *Storage*: Stored in user data directory (`device.json` with 0600 permissions).
2. **X25519 Identity Keypair**:
   * *Purpose*: Persistent device identity encryption capability.
3. **Sender Ephemeral X25519 Keypair**:
   * *Purpose*: Generated per transfer task on the sender side and combined with the receiver's static X25519 key in ECDH (semi-ephemeral forward secrecy; full dual-ephemeral PFS requires a future handshake revision).
4. **AES-256-GCM Session Key**:
   * *Derivation*: `HKDF-SHA256(sharedSecret, salt=manifestSha256, info=contextBinding)`.
   * *Lifecycle*: Erased via `sessionKey.fill(0)` immediately upon transfer completion or cancellation.
5. **Chunk Nonce**:
   * 96-bit (12-byte) cryptographically secure random nonce per chunk.
