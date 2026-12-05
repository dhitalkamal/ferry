# Architecture tour

ferry is one Go binary. It serves a web page and relays messages. All encryption happens in the browser.

## 1. The parts

```mermaid
flowchart LR
  subgraph Browser["Browser (web/src, compiled to web/static/js)"]
    main[main.ts]
    socket[socket.ts]
    crypto[crypto.ts]
    keyplan[keyplan.ts]
    files_ts[files.ts]
    ui[ui.ts]
    main --> socket
    main --> crypto
    main --> keyplan
    main --> files_ts
    main --> ui
    files_ts --> crypto
  end

  subgraph Server["Go binary"]
    cmd["cmd/ferry"]
    web["internal/web"]
    room["internal/room"]
    hub["internal/hub"]
    pair["internal/pair"]
    files["internal/files"]
    embed["web/embed.go"]
    cmd --> web
    cmd --> room
    cmd --> hub
    cmd --> files
    hub --> pair
    hub --> files
    web --> embed
  end

  socket <-->|"WebSocket /ws"| hub
  files_ts <-->|"HTTP /api/rooms/..."| files
  Browser -->|"GET / (page and JS)"| web
  files -.->|"OnEvent: file, file-gone"| hub
```

Who does what:

| Part | Job |
| --- | --- |
| `main.ts` | Wires the page: messages, keys, approvals, link panel. |
| `socket.ts` | WebSocket with reconnect and backoff. |
| `crypto.ts` | AES-GCM, ECDH, HKDF, confirm code. No DOM, no network. |
| `keyplan.ts` | One pure function: generate a key, ask for one, or wait. |
| `files.ts` | Drop zone, upload, download, file list. |
| `ui.ts` | Small DOM helpers. |
| `cmd/ferry` | Flags, wiring, start and graceful stop. |
| `internal/web` | Serves the embedded page and `/healthz`. |
| `internal/room` | Turns a request into a network room key. |
| `internal/hub` | Rooms, clients, relay of messages. |
| `internal/pair` | Short single-use pairing codes. |
| `internal/files` | Stores encrypted blobs on disk. |

## 2. The flows

Names in the arrows are the real message types (see section 4).

### a. First device opens the page

```mermaid
sequenceDiagram
  participant A as Browser A
  participant S as hub (server)
  A->>S: GET /ws (no query)
  Note over S: room.Key(IP) -> joinNetwork, new room id
  S-->>A: hello (data = room id, from = A's id)
  S-->>A: files (list, may be empty)
  S-->>A: peers (1)
  Note over A: loadKey: nothing stored, nothing in URL
  Note over A: decide(): peers <= 1 so generate
  Note over A: generateRoomKey, save in localStorage
```

### b. Second device on the same network

```mermaid
sequenceDiagram
  participant B as Browser B (new)
  participant S as hub (server)
  participant A as Browser A (has key)
  B->>S: GET /ws
  S-->>B: hello (room id), files, text (latest), peers (2)
  S-->>A: peers (2)
  Note over B: decide(): peers > 1 so request
  Note over B: makeRequest (one-time ECDH pair pubB)
  B->>S: key-request (data = JSON {c: SHA-256(pubB), n: label})
  S-->>A: key-request (from = B's id)
  Note over A: OfferGate: only one offer at a time. Ignores further requests while one is outstanding (30 s without a reveal, then 3 s pause; 3 s pause after Deny)
  Note over A: makeRequest (fresh pair pubA), answers without a click
  A->>S: key-offer (to = B, data = pubA)
  S-->>B: key-offer (only B gets it)
  Note over B: reveals to the first offer, queues up to 5 more (distinct senders). No grant in 20 s: reveal to the next one, new code
  Note over B: remembers the id it revealed to
  B->>S: key-reveal (to = A, data = pubB)
  S-->>A: key-reveal (only A gets it)
  Note over B: shows "Waiting for approval - code NNNN"
  Note over A: drops it unless SHA-256(pubB) equals the commitment, then shows code NNNN with Approve and Deny
  A->>S: key-grant (to = B, data = wrapped room key)
  S-->>B: key-grant (only B gets it)
  Note over B: accepts only if from is A, openGrant unwraps the key
  Note over A,B: user checks both screens show the same 4 digits
  Note over B: "Yes, join": adopt key, save, decrypt latest text
```

### c. Linking by code and by QR link

```mermaid
sequenceDiagram
  participant A as Browser A (has key)
  participant S as hub (server)
  participant C as Browser C (other network)
  A->>S: pair-create
  S-->>A: pair-code (8 chars, 5 min, single use)
  Note over A: shows code and a QR of /#room=RID&k=KEY
  C->>S: GET /ws?code=CODE (plain request, checks only)
  S-->>C: 204 (valid) or 404 or 429
  C->>S: WebSocket /ws?code=CODE (uses the code up)
  Note over S: pair.Lookup gives the room id, join that room
  S-->>C: hello (room id), files, peers
  Note over C: no key yet, so the key-request flow from (b) runs, or it waits if nobody has the key
  Note over C: QR path instead: scan opens /#room=RID&k=KEY
  C->>S: WebSocket /ws?room=RID
  Note over C: key read from the URL fragment, never sent to the server
```

### d. Home room and the discovery connection

After a device gets the room key (it made it, it received a grant, or it opened a QR link), it saves `{rid, key}` as its home in `localStorage` (`ferry:home`). The last one wins. On the next visit the page opens `/ws?room=<home rid>` and uses the stored key, with no code and no approval. A `?room=` join creates the room if it is empty, so this works after a restart or after everyone left.

While a device sits in its home room it also keeps one second WebSocket to the network room (`/ws`, no query), called the discovery connection. That socket never sends or shows text, files or names. It only answers key requests as a holder, with the same commit-then-reveal rules, the same one-offer-at-a-time gate and the same Approve sheet as in (b). The one difference is the grant: the sealed box holds JSON `{"k": key, "r": home rid}` instead of the bare key. The new device, which sits in the network room with no key, opens it, saves `{r, k}` as its home and switches to `/ws?room=<r>`.

```mermaid
sequenceDiagram
  participant H as Home device (in room H)
  participant S as hub (server)
  participant N as New device (network room N)
  Note over H: main socket in room H, key stored
  H->>S: GET /ws (discovery, no query)
  S-->>H: hello (N)
  N->>S: GET /ws
  S-->>N: hello (N), peers (2)
  N->>S: key-request (commitment, label)
  S-->>H: key-request (on the discovery socket)
  H->>S: key-offer (to N)
  N->>S: key-reveal (to H)
  Note over H: checks the commitment, shows the code, user taps Approve
  H->>S: key-grant (box = {k, r = H}, sealed with room id N as salt and AAD)
  S-->>N: key-grant
  Note over N: user checks the code, "Yes, join"
  Note over N: saves home {H, k}, then GET /ws?room=H
  S-->>N: hello (H)
```

Details:

- The first device ever, alone in the network room, makes a key as in (a) and saves the network room id as its home. Its main socket is already in that room, so no discovery socket is opened (the discovery socket closes when its hello names the home room). Grants from the main socket carry only the key, which the new device saves under the room it is in.
- A grant that carries `r` equal to the current room, or no `r`, is handled as before. Old grants (32 raw key bytes) still open.
- The header shows "Your devices (n)" in the home room.
- "Forget this device" (Devices sheet) removes `ferry:home`, every `ferry:key:*` and `ferry:history`, and reloads into the network room.
- Joining another room by code or QR link asks "Switch to this room? Your current devices will need to link again." and then replaces the home.
- The discovery socket closes after the tab was hidden for 5 minutes and opens again when the tab is visible.
- Page load picks the room with `openOnLoad` in `web/src/home.ts`: a link in the address first (confirm if it replaces the home), then a pairing code in `?code=` (opens the Enter code sheet), then the home, else the network room.

### e. Sending text

```mermaid
sequenceDiagram
  participant A as Browser A
  participant S as hub (server)
  participant B as Browser B
  Note over A: user types, wait 300 ms (debounce)
  Note over A: encrypt(roomKey, rid, text) with AES-GCM
  A->>S: text (data = ciphertext)
  Note over S: remember as latest, never read it
  S-->>B: text (from = A's id)
  Note over B: decrypt(roomKey, rid, data), fill the box
```

### f. Sharing a file

```mermaid
sequenceDiagram
  participant A as Browser A
  participant F as files (HTTP)
  participant S as hub (server)
  participant B as Browser B
  Note over A: encryptMeta (name, type, size) and encryptBytes (body)
  A->>F: POST /api/rooms/RID/files with X-Meta header
  Note over F: check origin and ids, reserve a slot, write temp file, rename
  F-->>A: 201 (id, expires)
  F->>S: OnEvent -> Broadcast
  S-->>A: file (data = entry JSON)
  S-->>B: file (data = entry JSON)
  B->>F: GET /api/rooms/RID/files/ID
  F-->>B: ciphertext bytes
  Note over B: decryptBytes, then save as the decrypted name
  Note over B: delete: DELETE the same path, everyone gets file-gone
```

## 3. Read the code in this order

| # | File | Look for | Go concepts |
| --- | --- | --- | --- |
| 1 | [cmd/ferry/main.go](../cmd/ferry/main.go) | How the pieces are created and joined. How Ctrl-C stops the server. | `flag`, `signal.NotifyContext`, `http.ServeMux`, `Server.Shutdown`, `defer`, `%w` errors, `io.Writer` instead of logging |
| 2 | [internal/room/room.go](../internal/room/room.go) | How an address becomes a room key. | `net/netip`, pure functions, value types |
| 3 | [internal/room/room_test.go](../internal/room/room_test.go) | A table-driven test. | `testing`, table tests |
| 4 | [internal/pair/pair.go](../internal/pair/pair.go) | Why the clock is passed in. Why random bytes above a limit are dropped. | `crypto/rand`, injected `func() time.Time`, `sync.Mutex`, maps, `errors.Is` |
| 5 | [internal/pair/pair_test.go](../internal/pair/pair_test.go) | A fake clock that you move by hand. | hand-written fakes |
| 6 | [internal/hub/hub.go](../internal/hub/hub.go) | `serve`: one read loop plus two helper goroutines per client. `enqueue` never blocks. | goroutines, channels, `select`, `sync.WaitGroup`, `sync.Mutex`, `context` cancellation, `websocket.Accept` |
| 7 | [internal/hub/hub_test.go](../internal/hub/hub_test.go) | Real WebSocket clients against `httptest.Server`. Tests that no goroutines leak. | `httptest`, `-race` |
| 8 | [internal/hub/keys_test.go](../internal/hub/keys_test.go) and [pairing_test.go](../internal/hub/pairing_test.go) | The rules for key-offer, key-reveal, key-grant and codes, written as tests. | test helpers |
| 9 | [internal/files/files.go](../internal/files/files.go) | `upload`: size limits, temp file, rename. `guard`: checks before any disk access. | `http.MaxBytesReader`, `os.CreateTemp`, `os.Rename`, `regexp`, `PathValue`, struct tags and `encoding/json`, callbacks (`OnEvent`) |
| 10 | [internal/files/files_test.go](../internal/files/files_test.go) | Limits, expiry and bad ids. | `t.TempDir`, `httptest.NewServer` |
| 11 | [internal/web/web.go](../internal/web/web.go) and [web/embed.go](../web/embed.go) | How the page ends up inside the binary. | `embed`, `io/fs`, `http.FileServer` |
| 12 | [web/src/keyplan.ts](../web/src/keyplan.ts) then [crypto.ts](../web/src/crypto.ts) | The smallest browser file, then the key exchange. | (TypeScript) pure functions |
| 13 | [web/src/home.ts](../web/src/home.ts) and [history.ts](../web/src/history.ts) | What is saved on the device: home room, grant payload, clip history. | (TypeScript) pure functions with a fake `Storage` in the tests |
| 14 | [web/src/main.ts](../web/src/main.ts) | `loadKey`, `seekKey`, `makeHolder`, `onKeyGrant`. | (TypeScript) async state, the `epoch` counter that drops stale work |

## 4. Wire messages

All WebSocket messages are JSON: `{type, from, data, to?}`. The hub only reads `type` and `to`. It never opens `data`.

| Type | Direction | Who receives it | Data |
| --- | --- | --- | --- |
| `hello` | server to client | The joining client only | Room id. `from` is the client's own id. |
| `files` | server to client | The joining client only | JSON list of file entries (`id`, `meta`, `size`, `expires`). |
| `peers` | server to client | Everyone in the room, on each join or leave | Number of devices, as text. |
| `text` | client to server to clients | Everyone in the room except the sender. The latest one is replayed to joiners. | Ciphertext (base64url of iv + AES-GCM) of JSON `{t, ts}`. Devices ignore a `ts` older than the newest one taken. |
| `key-request` | client to server to clients | Everyone in the room except the sender. Not replayed. | JSON `{"c", "n"}`. `c` is the commitment: base64url of SHA-256 of the requester's one-time public key. `n` is the device name, max 32 characters. This label is not encrypted, so the server can read it. The approver treats it as untrusted text. |
| `presence` | client to server to clients | Everyone in the room except the sender. Relay only: never stored, never replayed to a late joiner. | Ciphertext (same format as `text`, additional data `<rid>:presence`) of JSON `{n}`, the sender's device name. Sent when the key is ready, when the name changes, and 300 ms after the peer count goes up. |
| `left` | server to clients | Everyone still in the room, when a client disconnects | Empty. `from` is the id of the client that left, so others drop its name. Sent by the server only; a client cannot send it. |
| `key-offer` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. | The offerer's fresh one-time public ECDH key (base64url). |
| `key-reveal` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. | The requester's public ECDH key (base64url). |
| `key-grant` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. | The wrapped room key (base64url of iv + AES-GCM). The requester accepts it only when `from` is the offerer it revealed to. |
| `pair-create` | client to server | The hub only | Empty. |
| `pair-error` | server to client | The client that asked | Text for the user, sent when the room is over the 5 codes per minute limit ("too many codes, wait a minute"). |
| `pair-code` | server to client | The client that asked | 8-character code. |
| `file` | server to clients | Everyone in the room, including the uploader | One file entry as JSON. |
| `file-gone` | server to clients | Everyone in the room | The file id. |

Any other type sent by a client is dropped. The server replaces `from` with the sender's real id, so a client cannot fake it.

## 5. Try it yourself

Run `make test` after each one. Write the failing test first.

1. **Make the code lifetime a flag.**
   - Edit [internal/pair/pair.go](../internal/pair/pair.go): turn the `TTL` constant into a field of `Store`.
   - Edit [cmd/ferry/main.go](../cmd/ferry/main.go): add a `-code-ttl` flag with `fs.Duration`, and pass it to the hub.
   - Test: `go test -race ./internal/pair -run TestExpiry`. The page countdown in `web/src/main.ts` (`CODE_TTL_MS`) is a separate constant.
2. **Add a "typing" message.**
   - Edit the type check in `relay` in [internal/hub/hub.go](../internal/hub/hub.go) so `typing` is relayed like `text`, but not stored as `latest`.
   - Test: copy `TestRelaySameRoom` in [internal/hub/hub_test.go](../internal/hub/hub_test.go), and check that `TestUnknownTypeIgnored` still passes.
3. **Show the file count in the status line.**
   - Edit `setStatus` in [web/src/ui.ts](../web/src/ui.ts) and call it from `refreshStatus` in `web/src/main.ts` (the count comes from `FileShare` in `web/src/files.ts`).
   - Rebuild with `make web`, then add a test in `web/test/` and run `make test-web`.
