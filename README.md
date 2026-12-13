# ferry

A no-login shared clipboard. Open the page on two devices and what you type or drop on one shows up on the other.

- Text and files move between devices on the same network, or between devices linked by a code or QR link.
- Everything is end-to-end encrypted: the browser holds the key, the server only sees ciphertext. The one opt-in exception is a local transfer with "Encrypt local transfers" off; see [Local transfers](#local-transfers).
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

Open `http://<your-computer-ip>:8080` on two devices on the same network. The first device creates the key. The second gets it from the first by itself, with no click; see [Who can see your clipboard](#who-can-see-your-clipboard) for what that trusts and how to approve each device instead.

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
| `ferry:ask-join` | `1` when "Ask before new devices join" is on | This device shows Approve for every new device. "Forget this device" keeps it. |

While a device is in its home room it keeps a second, quiet connection to the network room so a new device on the same network can join without a code. It sends and shows nothing there except the key exchange, the "<name> joined your devices" notice, and, with "Ask before new devices join" on, the Approve prompt. It closes after the tab has been hidden for 5 minutes.

To forget: open the Devices sheet (tap the device count) and press "Forget this device". That deletes the home, all room keys and the history, then reloads into the network room. Clearing site data does the same. Joining another room by code or QR link asks first, because it replaces the home.

Other buttons on the clipboard bar: Paste reads your system clipboard (the browser may ask permission; if it refuses, long-press the box and paste), and History restores an earlier text. Images up to 8 MiB show a small preview in the file list; tap it for the full image.

Cmd+V / Ctrl+V with an image (a screenshot) or a copied file in the clipboard shares it as a file. A paste that also has text stays a text paste.

## Device names

Each device has a name, stored in the browser as `ferry:name`. It starts as a guess from the browser ("iPhone", "iPad", "Android phone", "Android tablet", "Mac", "Windows PC", "Linux PC", or "This device"). Click the device count in the header to open the Devices sheet. There you can edit the name (1 to 32 characters) and see the other devices by name.

## Local transfers

When two devices of the same room are on the same Wi-Fi, a dropped file can go straight from one browser to the other over a WebRTC data channel. The server never gets the file. It only relays the handshake.

What happens:

- You drop a file on a device that has the room key and sees at least one other device in the room. The file stays on that device and shows in the list "On this network" on the other devices, with a Download button. Nothing is uploaded.
- When another device presses Download, the two browsers connect directly and the file streams across, one 8 MiB chunk at a time.
- The two browsers connect only on the same local network. Ferry gives WebRTC no STUN or TURN servers, so only local addresses are tried and no one is asked for your public IP.

Settings (Devices sheet, stored per device in `localStorage`):

| Setting | Key | Default | Meaning |
| --- | --- | --- | --- |
| Send over local network | `ferry:local` | On | Off: files you drop always go through the server. |
| Encrypt local transfers | `ferry:local-enc` | On | Off: Ferry skips its own AES-GCM layer for files you send locally. The sender's setting decides. |

The sender must keep the page open. The file lives in that tab. If the tab closes, the list entry goes away on the other devices and a download in progress stops. "Stop sharing" removes the entry by hand.

When a file still goes through the server (encrypted, kept 24 hours):

- "Send over local network" is off on the sending device.
- No other device is in the room when you drop the file, or the device has no key yet.
- The device already shares 50 files locally.
- You press "Upload to server" on a local file.
- A direct download could not connect, for example the two devices are on different networks or a firewall blocks the link. The receiver then asks the sender to upload the file, and the sender does so by itself while its page is open, but only if that device really tried: it asked for the file over a direct channel in the last 2 minutes, or its connection attempt failed or timed out in that time. Any other request is ignored. A cancel, a decrypt error, a refusal by the sender, or a disk or quota error on the receiver does not trigger this.

Security with local transfers:

- With "Encrypt local transfers" on, each chunk is sealed with the room key before it is sent, as for server uploads.
- With it off, the bytes are protected by WebRTC's DTLS between the two browsers, not by Ferry's room key. A device on your Wi-Fi cannot read the stream, but Ferry's end-to-end layer is not there.
- The handshake (offer, answer and candidates) is sealed with the room key, and each message is bound to the room, the sender and the receiver. The server cannot swap the DTLS fingerprint, so it cannot sit in the middle.
- The file name, type and size in the "On this network" list are sealed with the room key too.
- Server uploads and clipboard text are always end-to-end encrypted, whatever these settings say.
- The hub accepts `rtc` up to 16 KiB, `local-file` up to 4 KiB and `local-gone` up to 512 B, and at most 20 of these messages a second per device (burst 60). It never opens them.

## Who can see your clipboard

Everything is encrypted in the browser, but who may get the key depends on how a device joins:

- Same network (default): a new device that opens the page on your Wi-Fi gets the key from a device that has it, with no click on either side. The device that has the key says "<name> joined your devices". This trusts everyone the server groups with you: everyone on your public IP address (with IPv6, your /64), which behind carrier-grade NAT, a hotel, an office or a cafe can include strangers, and the server itself, which decides who counts as "same network".
- At most one device joins this way every 10 seconds per device; more requests in that time get the Approve prompt.
- To approve each device yourself, open the Devices sheet (tap the device count) and turn on "Ask before new devices join". It is stored per device, so turn it on for every device that has the key. Then a new device shows a 4-digit code, and you press Approve on a device that shows the same code.
- Code and QR link: always ask. A device that joins with a pairing code or a room link without its key gets the Approve prompt on the other side and a "Same code on the other screen?" check on its own side. A QR link that carries the key needs no exchange at all.
- A device that only knows the room id (for example from an old link) is not on the same network to the server, so it always gets the Approve prompt.

- A brand-new device trusts the first device on the network that answers. Someone on your address who runs Ferry could answer first and give your new device their own room, and the new device would then send its clipboard there. "Ask" on your other devices does not prevent this; only a code or QR pairing does, because it checks the code on both screens.
- A remembered device keeps a quiet connection to the network room of wherever it is now, and hands its key to new devices there. A laptop or phone you carry to a cafe does this in the cafe too, unless "Ask" is on for it.

On a network you do not trust, pair new devices by code or QR link, and turn on "Ask" on the devices you carry around.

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
- Any key, while "Ask" is on and for code and QR joins (with "Ask" off, see [Who can see your clipboard](#who-can-see-your-clipboard))

How keys travel:

- The first device in a room makes a 256-bit AES-GCM key in the browser.
- A new device asks for it with commit-then-reveal. It sends only a hash (a commitment) of a one-time public key. A device that has the key answers with its own fresh one-time public key, but only one request at a time: while an offer is outstanding it ignores other requests. The offer expires after 30 seconds without a reveal, and after a Deny or an expiry the device waits 3 seconds. The new device reveals its key to the first answer only. It queues up to 5 more answers from other devices, and if no grant comes within 20 seconds it tries the next one with a new code.
- The approving device checks the revealed key against the hash and drops it if it does not match. Both screens then show a 4-digit confirm code made from both keys. The approver can press "Approve" and the key travels as a locked box that only the new device can open. The new device accepts it only from the device it revealed to.
- Same-network join skips the two clicks, not the exchange. The server marks a key request with `via: "net"` only when the requester connected by its address, not by a room id or a pairing code, and it replaces any `via` a client sends. With "Ask" off, the key holder grants such a request without the prompt (one per 10 seconds), and the new device, having asked from the network room, accepts the grant without the code check. The confirm code then protects nothing: the server, or anyone on your address, can get the key. This is the trade-off for joining with no clicks; "Ask" turns it off.
- Why the order matters: a server in the middle must fix the key it shows the approver before it sees the approver's key, and must answer before it learns the new device's key. It cannot try many key pairs until the codes match. Each attempt succeeds about 1 time in 10,000. Because a holder runs one exchange at a time, this bound holds per join attempt: the server cannot collect many offers first and pick one whose code matches. For a code or link join, or with "Ask" on, compare the codes before you press "Yes, join" or "Approve".
- A device that joined a room by code or link, and has no key, never makes a new key. It waits for a device that has one, so a room cannot split into two keys.
- Each file has a random id inside its encrypted metadata, and the file body is bound to it, so one file's metadata cannot be paired with another file's body. Each text carries a timestamp, and a device ignores a text older than the newest one it took, so an old message cannot be replayed over a newer one during a session.
- A QR link puts the key after the `#`. Browsers never send that part to the server.

Known limits:

- Rooms are grouped by public IP (IPv6 by /64). Behind CGNAT or a shared office network, strangers land in one network room. They can see the room id and fetch ciphertext, and with "Ask" off they get the key by themselves (see [Who can see your clipboard](#who-can-see-your-clipboard)).
- Anyone who has a room link (QR or copied URL) has the key. Share it like a password.
- With "Ask" off, a remembered device gives its key to new devices on any network it visits, and a new device joining with no click can be handed a stranger's room instead of yours (see [Who can see your clipboard](#who-can-see-your-clipboard)).
- A stranger in the same network room can slow down a join: it can answer first and never grant, so the new device waits up to 20 seconds per such offer, and a fake request can keep a holder busy for 30 seconds. Pairing by QR link avoids the exchange entirely.
- The 4-digit confirm code is short, and it only counts when "Ask" is on or for a code or link join. A malicious server gets one guess per such join attempt, about 1 in 10,000, and you may see a failed join. A server can also replay an old text after you reload the page, because the newest-timestamp check lives in memory.
- State is in memory. A restart forgets rooms, codes and the file list, and clears uploaded files. Browsers keep their keys and their home room in `localStorage`. Anyone who can read that storage (a shared computer, a browser extension) has the key, so use "Forget this device" on a computer that is not yours.
- Files expire after 24 hours. Limits: 10 GB per file, 20 files and 20 GB per room, 50 GB per server (flags `-max-file` and `-max-storage`). Text is capped at 64 KiB.
