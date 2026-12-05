# wifi-clip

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
./bin/wifi-clip -addr :8080
```

Open `http://<your-computer-ip>:8080` on two devices on the same network. The first device creates the key. The second asks to join, and you approve it on the first.

The page uses WebCrypto, which browsers only allow on `localhost` or HTTPS. For other devices, put the binary behind an HTTPS reverse proxy and start it with `-trust-proxy`.

## Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `-addr` | `:8080` | Address to listen on. |
| `-trust-proxy` | `false` | Take the client IP from the last `X-Forwarded-For` entry. Turn on only behind your own reverse proxy. |
| `-data-dir` | empty (a new temp folder, removed on exit) | Folder for uploaded ciphertext. Old blobs in it are deleted at start. |

## Make targets

| Target | What it does |
| --- | --- |
| `make fmt` | Fails and lists files if `gofmt -l .` is not empty. |
| `make vet` | `go vet ./...` |
| `make test` | `go test -race ./...` |
| `make test-web` | Compiles the TypeScript, then runs the Node tests in `web/test/`. |
| `make build` | Builds `bin/wifi-clip`. |
| `make web` | `npm run build:web`: compiles `web/src/*.ts` into `web/static/js/`. |
| `make run` | `make build`, then starts `./bin/wifi-clip` with default flags. |

## Security model

What the server can see:

- IP addresses of connected devices
- Room ids (random, 22 characters)
- Sizes of messages and files, and when they were sent
- How many devices are in a room, and when a pairing code is made or used

What the server cannot see:

- Text you send
- File contents
- File names and types (they are encrypted too)
- Any key

How keys travel:

- The first device in a room makes a 256-bit AES-GCM key in the browser.
- A new device asks for it. The approving device wraps the key with a one-time ECDH secret, so the server only relays a locked box.
- Both screens show the same 4-digit confirm code. If a malicious server swapped the keys in the middle, the codes would differ (a swap slips through about 1 time in 10,000). Compare them before you press "Yes, join".
- A QR link puts the key after the `#`. Browsers never send that part to the server.

Known limits:

- Rooms are grouped by public IP (IPv6 by /64). Behind CGNAT or a shared office network, strangers land in one network room. They can see the room id and fetch ciphertext, but they need your approval to get the key.
- Anyone who has a room link (QR or copied URL) has the key. Share it like a password.
- The 4-digit confirm code is short. It stops casual interference, not an attacker who can try many times.
- State is in memory. A restart forgets rooms, codes and the file list, and clears uploaded files. Browsers keep their keys in `localStorage`.
- Files expire after 24 hours. Limits: 25 MiB per file, 20 files and 100 MiB per room. Text is capped at 64 KiB.
