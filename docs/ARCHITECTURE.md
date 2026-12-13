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
    local[localfiles.ts]
    rtc[rtc.ts]
    ui[ui.ts]
    main --> socket
    main --> crypto
    main --> keyplan
    main --> files_ts
    main --> local
    main --> rtc
    main --> ui
    files_ts --> crypto
    local --> rtc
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

The data channel between two browsers (rtc.ts on both sides) is not in this picture: it runs device to device, and only the sealed handshake passes through the hub.

Who does what:

| Part | Job |
| --- | --- |
| `main.ts` | Wires the page: messages, keys, approvals, link panel. |
| `socket.ts` | WebSocket with reconnect and backoff. |
| `crypto.ts` | AES-GCM, ECDH, HKDF, confirm code. No DOM, no network. |
| `keyplan.ts` | One pure function: generate a key, ask for one, or wait. |
| `autojoin.ts` | When a join skips the clicks: the `via` decision, the rate limit, the Ask setting, the "joined" notice. |
| `files.ts` | Drop zone, file list, wiring of uploads and downloads. |
| `chunks.ts` | The chunk format: sizes, additional data, seal and open one chunk. |
| `uploader.ts` | Upload session client: 3 chunks in flight, retries, waiting for the network, resume. |
| `downloader.ts` | Fetches one sealed chunk at a time with a Range request and opens it. |
| `save.ts` | Writes a download to disk: file picker, service worker relay, or a Blob. |
| `resume.ts` | Small pure helpers: when a reconnect must keep transfers running, polling, the worker start race. |
| `sw.js` | Service worker: relays decrypted chunks to a download, and takes shares. |
| `rtc.ts` | Peer connections to other devices of the room: offer, answer, candidates, one data channel per peer. No STUN or TURN. |
| `rtcsignal.ts` | The signal shapes (`offer`, `answer`, `ice`, `want`, `upload`), who offers (the lower id), and sealing them with the room key. |
| `p2pframe.ts` | Wire format on the data channel: control messages and the binary frame header. No DOM, no crypto. |
| `p2p.ts` | Sender: answers `get` with `start`, frames and `end`, with backpressure and an ack window. |
| `p2ppull.ts` | Receiver: sends `get`, checks and joins the frames, opens each chunk, sends `ack`, returns a stream. |
| `localplan.ts` | Pure decisions for local transfers: the two settings, the route, sealed `local-file` and `local-gone` (bound to the sender id), the fallback rule, caps, announce pacing (10 a second), the rule for honoring `upload`. |
| `localfiles.ts` | `LocalShare`: files this device holds, files others announced, downloads, the upload request on fallback. |
| `unreachable.ts` | `LocalUnreachable`, the only error that lets a failed local download fall back to a server upload. |
| `localview.ts` | DOM for the "On this network" list and the two switches. |
| `ui.ts` | Small DOM helpers. |
| `cmd/ferry` | Flags, wiring, start and graceful stop. |
| `internal/web` | Serves the embedded page and `/healthz`. |
| `internal/room` | Turns a request into a network room key. |
| `internal/hub` | Rooms, clients, relay of messages, the size caps and rate limit for `rtc`, `local-file` and `local-gone` (`limit.go`). |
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
  S-->>A: key-request (from = B's id, via = "net" because B joined by address)
  Note over A: OfferGate: only one offer at a time. Ignores further requests while one is outstanding (30 s without a reveal, then 3 s pause; 3 s pause after Deny)
  Note over A: makeRequest (fresh pair pubA), makes the offer without a click
  A->>S: key-offer (to = B, data = pubA)
  S-->>B: key-offer (only B gets it)
  Note over B: reveals to the first offer, queues up to 5 more (distinct senders). No grant in 20 s: reveal to the next one, new code
  Note over B: remembers the id it revealed to
  B->>S: key-reveal (to = A, data = pubB)
  S-->>A: key-reveal (only A gets it)
  Note over B: shows "Joining your devices" with code NNNN
  Note over A: drops it unless SHA-256(pubB) equals the commitment
  Note over A: via is "net" and Ask is off: grants now (one per 10 s), says "B joined your devices". Otherwise: shows code NNNN with Approve and Deny
  A->>S: key-grant (to = B, data = wrapped room key)
  S-->>B: key-grant (only B gets it)
  Note over B: accepts only if from is A, openGrant unwraps the key
  Note over B: asked from the network room: adopt key at once, save, decrypt latest text
```

Which steps need a person (`web/src/autojoin.ts`):

- Holder side, `decide(net, ask, limiter)`: the server sets `via: "net"` on a relayed `key-request` only when the sender's WebSocket joined by address (`/ws` with no `?room` or `?code`), and clears any `via` a client sent. The holder grants without the Approve sheet when `via` is `"net"`, the device's "Ask before new devices join" switch (`ferry:ask-join` in `localStorage`, off by default) is off, and `AutoJoinLimiter` allows it (one per 10 s per device, shared by the main and the discovery holder). Anything else shows the Approve sheet as before. An older server sends no `via`, so every request asks.
- Requester side, `acceptAuto`: a device that asked from the network room (not linked, not joining by code, no home) adopts the grant without "Same code on the other screen?". A code or link join still shows that check.
- The exchange itself (commitment, reveal, one offer at a time) runs the same either way; only the clicks are skipped. Without the clicks the 4-digit code no longer stops a server in the middle, which is why "Ask" exists. "Ask" is a holder setting: a new device that asked from the network room still adopts the first grant it gets without the compare, so a stranger who answers first can hand it a different room. Code and QR pairing keep the compare on both sides.
- The discovery holder answers in whatever network room the device is in now, so a remembered device away from home auto-joins new devices there too, unless its "Ask" is on.
- `JoinWatch` lets other devices in the room say "<name> joined your devices" for a name that first shows up 5 s or more after this device got the key, so devices already in the room are not announced.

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

While a device sits in its home room it also keeps one second WebSocket to the network room (`/ws`, no query), called the discovery connection. That socket never sends or shows text or files, and shows a name only in the Approve sheet or the "<name> joined your devices" notice. It only answers key requests as a holder, with the same commit-then-reveal rules, the same one-offer-at-a-time gate and the same Approve decision as in (b): a request marked `via: "net"` joins by itself unless "Ask" is on. The one difference is the grant: the sealed box holds JSON `{"k": key, "r": home rid}` instead of the bare key. The new device, which sits in the network room with no key, opens it, saves `{r, k}` as its home and switches to `/ws?room=<r>`.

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
  Note over H: checks the commitment, then grants (via "net", Ask off) or shows the code for Approve
  H->>S: key-grant (box = {k, r = H}, sealed with room id N as salt and AAD)
  S-->>N: key-grant
  Note over N: asked from the network room, so it adopts the grant without "Yes, join"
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

Files up to 10 GiB go in chunks, because a proxy such as Cloudflare caps one request body at 100 MB and a browser cannot hold 10 GiB in memory.

```mermaid
sequenceDiagram
  participant A as Browser A
  participant F as files (HTTP)
  participant S as hub (server)
  participant B as Browser B
  Note over A: encryptMeta (fid, name, type, size, v 2, chunk)
  A->>F: POST /api/rooms/RID/uploads {size, chunk, meta}
  Note over F: check room is live, limits and disk, reserve, make temp file
  F-->>A: 201 {id: UID}
  loop up to 3 chunks in flight, any order
    Note over A: read 8 MiB slice, seal it
    A->>F: PUT /uploads/UID/chunks/N (Content-Length = sealed size)
    F-->>A: 204
  end
  A->>F: POST /uploads/UID/done
  Note over F: every chunk stored? rename temp file to the blob
  F-->>A: 201 (id, expires)
  F->>S: OnEvent -> Broadcast
  S-->>A: file (data = entry JSON)
  S-->>B: file (data = entry JSON)
  loop each chunk, 2 ahead
    B->>F: GET /files/ID with Range: bytes=i*S-(i*S+len-1)
    F-->>B: 206, one sealed chunk
    Note over B: openChunk, hand plaintext to the saver
  end
  Note over B: delete: DELETE the same path, everyone gets file-gone
```

#### Chunk format

- Plaintext chunk size CHUNK is 8 MiB (8388608). The count is `max(1, ceil(size / CHUNK))`, so an empty file is one empty chunk. Chunk `i` holds plaintext bytes `[i*CHUNK, min(size, (i+1)*CHUNK))`.
- Each chunk is sealed alone: `iv (12 random bytes) || AES-GCM ciphertext and tag (16)`. A sealed chunk is its plaintext length plus 28 bytes.
- The additional data is the text `RID:file:FID:I:LAST`, where `LAST` is `1` for the final chunk and `0` otherwise. Every chunk is bound to its room, its file, its position and the end of the file, so a server cannot reorder chunks, swap them between files or cut the tail without a decryption failure.
- The stored blob is the sealed chunks back to back. With `S = CHUNK + 28`, chunk `i` starts at byte `i*S`, every chunk but the last is exactly `S` bytes, and the blob is `size + 28*count` bytes.
- The encrypted metadata carries `v: 2` and `chunk: 8388608`. Metadata without `v: 2` is an old-format file: the page shows "old format, cannot open". Old files expire within 24 hours and are not migrated.

#### Upload sessions (internal/files/uploads.go)

| Request | Answer |
| --- | --- |
| `POST /api/rooms/{rid}/uploads` with `{size, chunk, meta}` (`size` is the total sealed size) | 201 `{id}`. 404 room not live, 400 bad fields (size under 28, chunk outside 64 KiB+28 to 16 MiB+28), 413 over `-max-file`, 507 caps full or too much reserved by this network, 429 too many open uploads for this network, 503 server busy |
| `PUT /uploads/{uid}/chunks/{n}` | 204. The body must have a `Content-Length` of exactly `S` (the remainder for the last chunk). Any order. A chunk sent again overwrites. 404 no such room or upload, 408 the chunk took over 5 minutes or stalled, 411 no length, 429 too many chunk bodies at once |
| `GET /uploads/{uid}` | 200 `{have: [...]}` with the stored chunk numbers, so a client can resume |
| `POST /uploads/{uid}/done` | 201 `{id, expires}` once every chunk is stored, then the `file` event goes out. 409 if chunks are missing. 500 if the file could not be put in place (the session is closed) |
| `DELETE /uploads/{uid}` | 204, frees the reservation |

An upload session reserves its bytes and one of the room's 20 file slots at create time. A session is swept after 1 hour without a chunk, or 12 hours after it was created, whatever its activity. The temp file is written at `n*S` for chunk `n`, so chunks may arrive in any order and never sit in memory beyond the chunk being received.

Limits: 10 GiB plaintext per file, 20 GiB per room, 50 GiB per server, 20 files per room, 4 open uploads per network, 20 GiB reserved per network, 200 open uploads and 16 chunk bodies at once on the server. A free-disk check refuses a session that would leave less than 1 GiB free.

#### Downloads

`GET /api/rooms/{rid}/files/{id}` is served with `http.ServeContent`, so it answers a single `Range` request with 206. The page asks for one sealed chunk at a time (`Range: bytes=i*S-(i*S+len-1)`), keeps 2 chunks ahead, and opens each with its own position and the end marker. A missing chunk, a short body or a failed open stops the download with "file is corrupt or incomplete" or a decrypt error.

`save.ts` picks the best way to write the plaintext, in this order:

1. `showSaveFilePicker` (Chrome, Edge on desktop): the stream goes straight to the chosen file.
2. The service worker relay: the page registers a token and a `MessagePort` with `sw.js`, then points a hidden iframe at `/dl/<token>`. The worker answers with an attachment response and asks the page for chunks. The page decrypts, so the worker never sees the key.
3. A Blob in memory, only for files up to 1 GiB. A larger file in a browser with neither of the first two shows "too large for this browser".

#### Staying alive

- A reconnect of the WebSocket repeats `hello` and reloads the key. The page keeps running transfers when the room and the key bytes are the same; a different room or key cancels them.
- An upload that cannot reach the server retries 6 times (0.5 s to 15 s), then shows "waiting for network..." and tries the session every 15 s for 10 minutes. When the server answers, the page asks `GET /uploads/{uid}` and sends only the missing chunks. A 404 then means the session expired: "the upload expired while offline".
- If the reply to `done` is lost and the retry finds no session, the page looks for the file by its fid in the list (up to 3 s) and counts a hit as success.

### g. Local transfer

This is lettered g because (d) is already the home room flow. When two devices of a room are on the same network, a file goes over a WebRTC data channel and the server only relays the handshake. The sender holds the file in its page and announces it; nothing is uploaded.

```mermaid
sequenceDiagram
  participant A as Sender A (lower id)
  participant S as hub (server)
  participant B as Receiver B
  Note over A: peers > 1, setting on, key ready: keep the File, seal {fid, name, type, size, enc, ts}
  A->>S: local-file (data = sealed announce)
  S-->>B: local-file (from = A)
  Note over B: lists it under "On this network". User presses Download
  Note over B: B has the higher id, so it cannot offer
  B->>S: rtc (to = A, sealed {k: want})
  S-->>A: rtc (from = B)
  Note over A: createDataChannel, createOffer
  A->>S: rtc (to = B, sealed offer)
  S-->>B: rtc (offer)
  B->>S: rtc (to = A, sealed answer)
  S-->>A: rtc (answer)
  A->>S: rtc (sealed ice, as found)
  B->>S: rtc (sealed ice, as found)
  Note over A,B: no ICE servers: host candidates only. The channel opens, DTLS runs
  B->>A: get (fid)
  A-->>B: start (fid, size, enc)
  loop each 8 MiB chunk, at most 2 not yet acked
    A-->>B: binary frames (up to 64 KiB each, last flag on the final one)
    Note over B: check order, open the chunk if enc, hand it to the saver
    B->>A: ack (fid, chunk)
  end
  A-->>B: end (fid)
  Note over B,A: if the channel cannot open or breaks early (not a cancel, decrypt or sender error)
  B->>S: rtc (to = A, sealed {k: upload, fid})
  S-->>A: rtc (upload)
  Note over A: uploads the file the normal way (f), everyone gets file
```

Notes:

- The lower id makes the offer so two devices that start together do not collide. If the higher id wants a channel it sends `want` and the lower id offers.
- Every `rtc` payload is sealed with the room key, with the additional data `RID:rtc:FROM:TO`. A signal made for one pair cannot be replayed to another pair, and the server cannot change the DTLS fingerprint inside an offer or answer. A signal that does not open is dropped.
- A channel that is not open after 10 s fails. A device keeps at most 8 peer connections.
- The receiver pulls. `get` and `cancel` go from receiver to sender. The sender answers `start`, then frames, then `end`, or `err` with a short text.
- A frame is 1 byte version (1), 22 bytes fid, 4 bytes chunk index, 4 bytes frame index, 1 byte flags (bit 0 is the last frame of the chunk), then up to 64 KiB of payload. Numbers are big endian.
- With `enc` true each chunk is sealed as in the chunk format of (f), so the receiver opens it with the same additional data. With `enc` false the chunk bytes go as they are and DTLS is the only protection. The sender's setting is in the announcement, and the receiver refuses a `start` that disagrees with it.
- The sender stops reading ahead when the channel buffer is over 4 MiB (resumes under 1 MiB) and when 2 chunks are not acked.
- The server does not replay `local-file`. A device that joins later hears nothing, so a sender announces again when the peer count goes up and when the key is set after a new `hello`. A device drops what a peer announced when that peer leaves, and the sender removes an entry with `local-gone`. Announcements are sent at most 10 a second, so 50 held files do not use up the hub rate limit; a newer announcement for the same file replaces the waiting one.
- `local-file` and `local-gone` are sealed with the additional data `RID:local-file:FROM` and `RID:local-gone:FROM`, where FROM is the sender's client id. A sealed announcement replayed under another sender does not open.
- Fallback happens only for `LocalUnreachable` (channel did not open in time, connection failed or closed, the sending device went away, too many local connections, no `RTCPeerConnection`). A disk or quota error does not ask the sender to upload.
- The sender honors `upload` from a peer only if that peer sent a `get` for the file on a data channel in the last 2 minutes, or its connection attempt to us failed or timed out in the last 2 minutes. A connection the peer started gives up at 70% of the usual 10 s so its failure is recorded before the peer asks.
- `get` and `start` carry a short random `n`. The receiver ignores any `start` with another `n`, and any frame or `end` before its own `start`, so leftovers of an earlier pull of the same file are dropped. A failed pull sends `cancel` (except on a closed channel). A `get` for a running transfer stops the old one and starts a new one.

#### Why there are no ICE servers

`RTCPeerConnection` gets `iceServers: []`. It then only uses host candidates (addresses of this device, or mDNS names), so a connection works only when the two devices can reach each other on the local network, and nothing leaves that network. With no STUN server, the browser never asks anyone for its public IP, so the page does not learn or leak it. There is no TURN relay, so the bytes never pass through a third machine. If the devices cannot connect, the fallback above sends the file through the server.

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
| 9 | [internal/files/files.go](../internal/files/files.go) | `createUpload`, `putChunk`, `finishUpload` (in uploads.go): limits, temp file, rename; `download` uses `http.ServeContent`. `guard`: checks before any disk access. | `http.MaxBytesReader`, `os.CreateTemp`, `os.Rename`, `regexp`, `PathValue`, struct tags and `encoding/json`, callbacks (`OnEvent`) |
| 10 | [internal/files/files_test.go](../internal/files/files_test.go) | Limits, expiry and bad ids. | `t.TempDir`, `httptest.NewServer` |
| 11 | [internal/web/web.go](../internal/web/web.go) and [web/embed.go](../web/embed.go) | How the page ends up inside the binary. | `embed`, `io/fs`, `http.FileServer` |
| 12 | [web/src/keyplan.ts](../web/src/keyplan.ts) then [crypto.ts](../web/src/crypto.ts) | The smallest browser file, then the key exchange. | (TypeScript) pure functions |
| 13 | [web/src/home.ts](../web/src/home.ts) and [history.ts](../web/src/history.ts) | What is saved on the device: home room, grant payload, clip history. | (TypeScript) pure functions with a fake `Storage` in the tests |
| 14 | [web/src/main.ts](../web/src/main.ts) | `loadKey`, `seekKey`, `makeHolder`, `onKeyGrant`. | (TypeScript) async state, the `epoch` counter that drops stale work |

## 4. Wire messages

All WebSocket messages are JSON: `{type, from, data, to?, via?}`. The hub only reads `type` and `to`, and sets `from` and `via`. It never opens `data`.

| Type | Direction | Who receives it | Data |
| --- | --- | --- | --- |
| `hello` | server to client | The joining client only | Room id. `from` is the client's own id. |
| `files` | server to client | The joining client only | JSON list of file entries (`id`, `meta`, `size`, `expires`). |
| `peers` | server to client | Everyone in the room, on each join or leave | Number of devices, as text. |
| `text` | client to server to clients | Everyone in the room except the sender. The latest one is replayed to joiners. | Ciphertext (base64url of iv + AES-GCM) of JSON `{t, ts}`. Devices ignore a `ts` older than the newest one taken. |
| `key-request` | client to server to clients | Everyone in the room except the sender. Not replayed. | JSON `{"c", "n"}`. `c` is the commitment: base64url of SHA-256 of the requester's one-time public key. `n` is the device name, max 32 characters. This label is not encrypted, so the server can read it. The approver treats it as untrusted text. The server adds `via: "net"` when the sender joined by address (no `?room` or `?code`). |
| `presence` | client to server to clients | Everyone in the room except the sender. Relay only: never stored, never replayed to a late joiner. | Ciphertext (same format as `text`, additional data `<rid>:presence`) of JSON `{n}`, the sender's device name. Sent when the key is ready, when the name changes, and 300 ms after the peer count goes up. |
| `left` | server to clients | Everyone still in the room, when a client disconnects | Empty. `from` is the id of the client that left, so others drop its name. Sent by the server only; a client cannot send it. |
| `key-offer` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. | The offerer's fresh one-time public ECDH key (base64url). |
| `key-reveal` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. | The requester's public ECDH key (base64url). |
| `key-grant` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. | The wrapped room key (base64url of iv + AES-GCM). The requester accepts it only when `from` is the offerer it revealed to. |
| `pair-create` | client to server | The hub only | Empty. |
| `pair-error` | server to client | The client that asked | Text for the user, sent when the room is over the 5 codes per minute limit ("too many codes, wait a minute"). |
| `pair-code` | server to client | The client that asked | 8-character code. |
| `file` | server to clients | Everyone in the room, including the uploader | One file entry as JSON, sent when an upload session is done. |
| `file-gone` | server to clients | Everyone in the room | The file id. |
| `rtc` | client to server to one client | Only the client named in `to` (same room, not the sender). Not replayed. Max 16 KiB of data. | A sealed signal (base64url of iv + AES-GCM, additional data `RID:rtc:FROM:TO`) of JSON `{k: "offer"\|"answer", sdp}`, `{k: "ice", c}`, `{k: "want"}` or `{k: "upload", fid}`. |
| `local-file` | client to server to clients | Everyone in the room except the sender. Not replayed. Max 4 KiB of data. | A sealed announcement (additional data `RID:local-file:FROM`, FROM is the sender) of JSON `{fid, name, type, size, enc, ts}`. |
| `local-gone` | client to server to clients | Everyone in the room except the sender. Not replayed. Max 512 B of data. | A sealed file id (additional data `RID:local-gone:FROM`, FROM is the sender). |

`rtc`, `local-file` and `local-gone` share one rate limit per client: a bucket of 60 messages that refills at 20 a second (`internal/hub/limit.go`). A message over its size cap, or sent with an empty bucket, is dropped without an answer. The hub never opens `data`, so it cannot tell a real signal from noise; the receiving page drops anything that does not open.

Any other type sent by a client is dropped. The server replaces `from` with the sender's real id and sets `via` itself (empty on everything but a `key-request` from a client that joined by address), so a client cannot fake either.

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
