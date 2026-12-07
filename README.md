# ferry

A no-login shared clipboard. Open the page on two devices and what you type or drop on one shows up on the other.

- Text and files move between devices on the same network, or between devices linked by a code or QR link.
- Everything is end-to-end encrypted: the browser holds the key, the server only sees ciphertext.
- No accounts. One Go binary serves the page and the relay.

New to the code? Start with the [architecture tour](docs/ARCHITECTURE.md).

## Quick start

You need:

- Go 1.26 (to build and run)
- Node.js and npm, only if you change the TypeScript in `web/src/` (the compiled page is committed)

```sh
make build
./bin/ferry -addr :8080
```

Open `http://<your-computer-ip>:8080` on two devices on the same network. The first device creates the key. The second asks to join, and you approve it on the first.

The page uses WebCrypto, which browsers only allow on `localhost` or HTTPS. For other devices, put the binary behind an HTTPS reverse proxy and start it with `-trust-proxy`.

## Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `-addr` | `:8080` | Address to listen on. |
| `-trust-proxy` | `false` | Take the client IP from the last `X-Forwarded-For` entry. Turn on only behind your own reverse proxy. |
| `-data-dir` | empty (a new temp folder, removed on exit) | Folder for uploaded ciphertext. Old blobs in it are deleted at start. |
| `-max-storage` | `50G` | Cap on all stored uploads together. Accepts a size like `512M` or `50G`. Uploads over the cap get 507. At most 1000 rooms may hold files. |
| `-max-file` | `10G` | Largest single file (plaintext). Accepts a size like `512M` or `10G`. A larger file gets 413. |

## Hosting

Run the binary on a local port and put Caddy in front for HTTPS. Caddyfile:

```
clip.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

Start ferry with `-trust-proxy` so rooms follow the visitor's address, not the proxy's. Bind it to the loopback address so nobody can reach it without the proxy and spoof `X-Forwarded-For`:

```sh
./bin/ferry -addr 127.0.0.1:8080 -trust-proxy -max-storage 50G
```

systemd unit, `/etc/systemd/system/ferry.service`:

```
[Unit]
Description=ferry
After=network.target

[Service]
ExecStart=/usr/local/bin/ferry -addr 127.0.0.1:8080 -trust-proxy
Restart=on-failure
DynamicUser=yes
PrivateTmp=yes
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
```

Publish only an A record (IPv4) for the domain. A phone on IPv6 and a laptop on IPv4 behind the same router reach the server with different addresses, so they would land in different network rooms. Without an AAAA record, every device connects over IPv4.

A host behind Cloudflare (or any proxy that caps a request body at 100 MB) works, because the page sends and fetches files in 8 MiB chunks and no request is larger than that.

Server limits for public use: uploads and chunks only go to rooms with a connected device, every chunk needs a `Content-Length`, 20 WebSockets per network, 5 pairing codes per room per minute (the page shows "too many codes, wait a minute"), 4 open uploads per network, 20 GiB reserved by one network's open uploads, 8 chunk bodies at once per network and 16 on the server, 200 open uploads on the server (503 beyond), and a session that lives at most 12 hours. The 20-WebSocket limit is per network, not per person, so a big office behind one IP can hit it. Stop the service with SIGTERM: clients get a close frame and the temp folder is removed.

## Make targets

| Target | What it does |
| --- | --- |
| `make fmt` | Fails and lists files if `gofmt -l .` is not empty. |
| `make vet` | `go vet ./...` |
| `make test` | `go test -race ./...` |
| `make test-web` | Compiles the TypeScript, then runs the Node tests in `web/test/`. |
| `make build` | Builds `bin/ferry`. |
| `make web` | `npm run build:web`: compiles `web/src/*.ts` into `web/static/js/`. |
| `make run` | `make build`, then starts `./bin/ferry` with default flags. |

## What a device remembers

Everything is in the browser's `localStorage`. Nothing here goes to the server.

| Key | What | Why |
| --- | --- | --- |
| `ferry:home` | Room id and room key of your devices | The next visit opens that room at once, with no code or approval. The header shows "Your devices". |
| `ferry:key:<rid>` | The key of each room this browser joined | Decrypts that room. |
| `ferry:history` | The last 10 distinct texts, with times (under 200 KB) | The History button on the clipboard bar. |
| `ferry:name` | This device's name | Shown to your other devices. |

While a device is in its home room it keeps a second, quiet connection to the network room so a new device on the same network can ask to join without a code. It sends and shows nothing there except the Approve prompt. It closes after the tab has been hidden for 5 minutes.

To forget: open the Devices sheet (tap the device count) and press "Forget this device". That deletes the home, all room keys and the history, then reloads into the network room. Clearing site data does the same. Joining another room by code or QR link asks first, because it replaces the home.

Other buttons on the clipboard bar: Paste reads your system clipboard (the browser may ask permission; if it refuses, long-press the box and paste), and History restores an earlier text. Images up to 8 MiB show a small preview in the file list; tap it for the full image.

## Device names

Each device has a name, stored in the browser as `ferry:name`. It starts as a guess from the browser ("iPhone", "iPad", "Android phone", "Android tablet", "Mac", "Windows PC", "Linux PC", or "This device"). Click the device count in the header to open the Devices sheet. There you can edit the name (1 to 32 characters) and see the other devices by name.

## Security model

What the server can see:

- IP addresses of connected devices
- Room ids (random, 22 characters)
- Sizes of messages and files, and when they were sent
- How many devices are in a room, and when a pairing code is made or used
- The approval label: when a device asks to join, it sends its device name in the key request, so the server can read that one name. The approver sees it as untrusted text, capped at 32 characters. Do not put anything private in a device name.

What the server cannot see:

- Text you send
- File contents
- File names and types (they are encrypted too)
- Device names inside a room (sent as encrypted "presence" messages, except the approval label above)
- Any key

How keys travel:

- The first device in a room makes a 256-bit AES-GCM key in the browser.
- A new device asks for it with commit-then-reveal. It sends only a hash (a commitment) of a one-time public key. A device that has the key answers with its own fresh one-time public key, but only one request at a time: while an offer is outstanding it ignores other requests. The offer expires after 30 seconds without a reveal, and after a Deny or an expiry the device waits 3 seconds. The new device reveals its key to the first answer only. It queues up to 5 more answers from other devices, and if no grant comes within 20 seconds it tries the next one with a new code.
- The approving device checks the revealed key against the hash and drops it if it does not match. Both screens then show a 4-digit confirm code made from both keys. The approver can press "Approve" and the key travels as a locked box that only the new device can open. The new device accepts it only from the device it revealed to.
- Why the order matters: a server in the middle must fix the key it shows the approver before it sees the approver's key, and must answer before it learns the new device's key. It cannot try many key pairs until the codes match. Each attempt succeeds about 1 time in 10,000. Because a holder runs one exchange at a time, this bound holds per join attempt: the server cannot collect many offers first and pick one whose code matches. Compare the codes before you press "Yes, join".
- A device that joined a room by code or link, and has no key, never makes a new key. It waits for a device that has one, so a room cannot split into two keys.
- Each file has a random id inside its encrypted metadata, and the file body is bound to it, so one file's metadata cannot be paired with another file's body. Each text carries a timestamp, and a device ignores a text older than the newest one it took, so an old message cannot be replayed over a newer one during a session.
- A QR link puts the key after the `#`. Browsers never send that part to the server.

Known limits:

- Rooms are grouped by public IP (IPv6 by /64). Behind CGNAT or a shared office network, strangers land in one network room. They can see the room id and fetch ciphertext, but they need your approval to get the key.
- Anyone who has a room link (QR or copied URL) has the key. Share it like a password.
- A stranger in the same network room can slow down a join: it can answer first and never grant, so the new device waits up to 20 seconds per such offer, and a fake request can keep a holder busy for 30 seconds. Pairing by QR link avoids the exchange entirely.
- The 4-digit confirm code is short. A malicious server gets one guess per join attempt, about 1 in 10,000, and you may see a failed join. A server can also replay an old text after you reload the page, because the newest-timestamp check lives in memory.
- State is in memory. A restart forgets rooms, codes and the file list, and clears uploaded files. Browsers keep their keys and their home room in `localStorage`. Anyone who can read that storage (a shared computer, a browser extension) has the key, so use "Forget this device" on a computer that is not yours.
- Files expire after 24 hours. Limits: 10 GB per file, 20 files and 20 GB per room, 50 GB per server (flags `-max-file` and `-max-storage`). Text is capped at 64 KiB.
