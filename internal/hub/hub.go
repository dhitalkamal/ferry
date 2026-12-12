// Package hub relays messages between the clients of one room. It never looks
// inside the data field, which later holds ciphertext.
package hub

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"ferry/internal/files"
	"ferry/internal/pair"
)

const (
	readLimit  = 96 * 1024
	sendBuffer = 32
	writeWait  = 10 * time.Second
)

// Message is the wire format.
type Message struct {
	Type string `json:"type"`
	From string `json:"from"`
	Data string `json:"data"`
	To   string `json:"to,omitempty"`
	// Via is set by the server on a relayed key-request: "net" when the
	// requester joined by its address, empty when by room id or code.
	Via string `json:"via,omitempty"`
}

type client struct {
	id     string
	send   chan []byte
	cancel context.CancelFunc
	conn   *websocket.Conn
	byAddr bool    // joined the network room of its address, not by room id or code
	local  *bucket // rate limit for rtc, local-file and local-gone
}

type room struct {
	ipKey   string // set for network rooms only; never sent to clients
	clients map[string]*client
	latest  []byte // last "text" message, replayed to joiners
}

// Hub holds all rooms.
type Hub struct {
	// PingInterval is how often idle connections are pinged.
	PingInterval time.Duration

	// Pairs holds the pairing codes.
	Pairs *pair.Store

	// Files, when set, supplies the file list sent to each joining client.
	Files *files.Store

	// MaxConnsPerKey caps open sockets per network key.
	MaxConnsPerKey int

	// afterAccept runs between the upgrade and the code consumption; tests
	// use it to simulate a race.
	afterAccept func()

	// now is the clock for rate limits; tests replace it.
	now func() time.Time

	mu       sync.Mutex
	rooms    map[string]*room  // rid -> room
	ipRooms  map[string]string // ipKey -> rid
	keyConns map[string]int    // ipKey -> open or upgrading sockets
	conns    map[*client]struct{}
	closed   bool
}

// New returns an empty hub.
func New() *Hub {
	return &Hub{
		PingInterval: 30 * time.Second,
		Pairs:        pair.New(time.Now),
		now:          time.Now,
		rooms:        map[string]*room{},
		ipRooms:      map[string]string{},

		MaxConnsPerKey: DefaultMaxConnsPerKey,
		keyConns:       map[string]int{},
		conns:          map[*client]struct{}{},
	}
}

// DefaultMaxConnsPerKey is how many sockets one network key may hold open.
const DefaultMaxConnsPerKey = 20

// HasClients reports whether room rid exists and has a connected client.
func (h *Hub) HasClients(rid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[rid]
	return rm != nil && len(rm.clients) > 0
}

// Close sends every client a going-away close frame and refuses new
// connections. It returns when the close handshakes are done or have timed out.
func (h *Hub) Close() {
	h.mu.Lock()
	h.closed = true
	conns := make([]*websocket.Conn, 0, len(h.conns))
	for c := range h.conns {
		conns = append(conns, c.conn)
	}
	h.mu.Unlock()
	var wg sync.WaitGroup
	for _, c := range conns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c.Close(websocket.StatusGoingAway, "server shutting down")
		}()
	}
	wg.Wait()
}

// acquire counts one socket against key; false means refuse (limit or closed).
func (h *Hub) acquire(key string) (ok bool, status int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false, http.StatusServiceUnavailable
	}
	if h.keyConns[key] >= h.MaxConnsPerKey {
		return false, http.StatusTooManyRequests
	}
	h.keyConns[key]++
	return true, 0
}

func (h *Hub) releaseKey(key string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.keyConns[key] <= 1 {
		delete(h.keyConns, key)
		return
	}
	h.keyConns[key]--
}

// track registers a live connection for Close. It reports false when the hub
// is already closed.
func (h *Hub) track(c *client) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.conns[c] = struct{}{}
	return true
}

func (h *Hub) untrack(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.conns, c)
}

var ridPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// newRID returns an unguessable room id: 16 random bytes, base64url.
func newRID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("random room id: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func newID() (string, error) {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("random id: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// enqueue never blocks: a client with a full buffer is dropped.
func (c *client) enqueue(b []byte) {
	select {
	case c.send <- b:
	default:
		c.cancel()
	}
}

func encode(m Message) []byte {
	b, err := json.Marshal(m)
	if err != nil {
		// Message holds only strings, so this cannot happen
		panic(err)
	}
	return b
}

// broadcastPeers must be called with h.mu held.
func (rm *room) broadcastPeers() {
	b := encode(Message{Type: "peers", Data: strconv.Itoa(len(rm.clients))})
	for _, c := range rm.clients {
		c.enqueue(b)
	}
}

// join adds c to the room rid, creating it if needed.
func (h *Hub) join(rid string, c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.joinLocked(rid, "", c)
}

// joinNetwork adds c to the room of its network and returns the room id.
func (h *Hub) joinNetwork(ipKey string, c *client) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	rid, ok := h.ipRooms[ipKey]
	if !ok {
		var err error
		if rid, err = newRID(); err != nil {
			return "", err
		}
		h.ipRooms[ipKey] = rid
	}
	h.joinLocked(rid, ipKey, c)
	return rid, nil
}

func (h *Hub) joinLocked(rid, ipKey string, c *client) {
	rm := h.rooms[rid]
	if rm == nil {
		rm = &room{ipKey: ipKey, clients: map[string]*client{}}
		h.rooms[rid] = rm
	}
	rm.clients[c.id] = c
	c.enqueue(encode(Message{Type: "hello", From: c.id, Data: rid}))
	if h.Files != nil {
		// entries hold only ids and opaque strings; encode cannot fail
		list, _ := json.Marshal(h.Files.List(rid))
		c.enqueue(encode(Message{Type: "files", Data: string(list)}))
	}
	if rm.latest != nil {
		c.enqueue(rm.latest)
	}
	rm.broadcastPeers()
}

func (h *Hub) leave(key string, c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[key]
	if rm == nil {
		return
	}
	delete(rm.clients, c.id)
	if len(rm.clients) == 0 {
		delete(h.rooms, key)
		if rm.ipKey != "" && h.ipRooms[rm.ipKey] == key {
			delete(h.ipRooms, rm.ipKey)
		}
		return
	}
	// others drop the name they hold for this client
	left := encode(Message{Type: "left", From: c.id})
	for _, o := range rm.clients {
		o.enqueue(left)
	}
	rm.broadcastPeers()
}

// directed types go to the one client named in To, never to the sender.
func directed(t string) bool {
	return t == "key-offer" || t == "key-reveal" || t == "key-grant" || t == "rtc"
}

// localType reports the types that carry local P2P handshakes and metadata.
func localType(t string) bool {
	return t == "rtc" || t == "local-file" || t == "local-gone"
}

func (h *Hub) relay(key string, from *client, raw []byte) {
	var m Message
	if err := json.Unmarshal(raw, &m); err != nil {
		return
	}
	if m.Type == "pair-create" {
		// the code goes to the sender only
		code, err := h.Pairs.Create(key)
		if errors.Is(err, pair.ErrCreateLimit) {
			from.enqueue(encode(Message{Type: "pair-error", Data: "too many codes, wait a minute"}))
			return
		}
		if err != nil {
			return
		}
		from.enqueue(encode(Message{Type: "pair-code", Data: code}))
		return
	}
	if m.Type != "text" && m.Type != "key-request" && m.Type != "presence" && !localType(m.Type) && !directed(m.Type) {
		return
	}
	if localType(m.Type) {
		if len(m.Data) > dataCaps[m.Type] || !from.local.allow(h.now()) {
			return
		}
	}
	m.From = from.id
	// never trust a client's own via
	m.Via = ""
	if m.Type == "key-request" && from.byAddr {
		m.Via = "net"
	}
	to := m.To
	if !directed(m.Type) {
		m.To = ""
	}
	b := encode(m)
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[key]
	if rm == nil {
		return
	}
	if directed(m.Type) {
		// only the named client of this room; unknown ids are dropped
		if c := rm.clients[to]; c != nil && to != from.id {
			c.enqueue(b)
		}
		return
	}
	if m.Type == "text" {
		rm.latest = b
	}
	for id, c := range rm.clients {
		if id != from.id {
			c.enqueue(b)
		}
	}
}

// Broadcast sends a server-made message to every client of room rid. The
// data is opaque to the hub.
func (h *Hub) Broadcast(rid, typ, data string) {
	b := encode(Message{Type: typ, Data: data})
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[rid]
	if rm == nil {
		return
	}
	for _, c := range rm.clients {
		c.enqueue(b)
	}
}

// RoomCount reports how many rooms exist; used by tests.
func (h *Hub) RoomCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.rooms)
}

// Handler returns the /ws handler. keyOf maps a request to its network key
// (also used to rate limit code lookups); the key never leaves the server.
func (h *Hub) Handler(keyOf func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		netKey := keyOf(r)
		rid, status := h.resolve(r, netKey)
		if status == http.StatusNoContent {
			w.WriteHeader(status)
			return
		}
		if status != 0 {
			http.Error(w, http.StatusText(status), status)
			return
		}
		if ok, st := h.acquire(netKey); !ok {
			http.Error(w, http.StatusText(st), st)
			return
		}
		defer h.releaseKey(netKey)
		// the default origin check stays on: same-origin only
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		if h.afterAccept != nil {
			h.afterAccept()
		}
		// consume only now: a failed upgrade must not burn the code
		if codes := r.URL.Query()["code"]; len(codes) == 1 {
			got, err := h.Pairs.Lookup(netKey, codes[0])
			if err != nil || got != rid {
				conn.Close(websocket.StatusPolicyViolation, "code already used")
				return
			}
		}
		h.serve(r.Context(), conn, rid, netKey)
	})
}

// resolve validates the query before the upgrade. It returns the rid to join,
// or "" for the network room, or an HTTP status to reject with.
func (h *Hub) resolve(r *http.Request, netKey string) (string, int) {
	q := r.URL.Query()
	rooms, codes := q["room"], q["code"]
	if len(rooms) > 1 || len(codes) > 1 || (len(rooms) > 0 && len(codes) > 0) {
		return "", http.StatusBadRequest
	}
	if len(rooms) == 1 {
		if !ridPattern.MatchString(rooms[0]) {
			return "", http.StatusBadRequest
		}
		return rooms[0], 0
	}
	if len(codes) == 1 && !isUpgrade(r) {
		// lets the page learn why a code was refused: browsers hide the
		// status of a failed WebSocket handshake. Does not consume the code.
		// Without the Origin check, any site could probe codes for a visitor.
		if o := r.Header.Get("Origin"); o != "" {
			if u, err := url.Parse(o); err != nil || u.Host != r.Host {
				return "", http.StatusForbidden
			}
		}
		switch err := h.Pairs.Check(netKey, codes[0]); {
		case errors.Is(err, pair.ErrRateLimited):
			return "", http.StatusTooManyRequests
		case err != nil:
			return "", http.StatusNotFound
		}
		return "", http.StatusNoContent
	}
	if len(codes) == 1 {
		// the code is consumed after the upgrade, see Handler
		rid, err := h.Pairs.Peek(netKey, codes[0])
		switch {
		case errors.Is(err, pair.ErrRateLimited):
			return "", http.StatusTooManyRequests
		case err != nil:
			return "", http.StatusNotFound
		}
		return rid, 0
	}
	return "", 0
}

func isUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
}

// serve runs one connection. An empty rid means the network room of netKey.
func (h *Hub) serve(parent context.Context, conn *websocket.Conn, rid, netKey string) {
	id, err := newID()
	if err != nil {
		conn.Close(websocket.StatusInternalError, "internal error")
		return
	}
	conn.SetReadLimit(readLimit)
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	c := &client{id: id, send: make(chan []byte, sendBuffer), cancel: cancel, conn: conn, byAddr: rid == "", local: newBucket(h.now())}
	if !h.track(c) {
		conn.Close(websocket.StatusGoingAway, "server shutting down")
		return
	}
	defer h.untrack(c)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		h.writeLoop(ctx, conn, c)
	}()
	go func() {
		defer wg.Done()
		h.pingLoop(ctx, conn, c)
	}()

	if rid == "" {
		rid, err = h.joinNetwork(netKey, c)
		if err != nil {
			cancel()
			conn.Close(websocket.StatusInternalError, "internal error")
			wg.Wait()
			return
		}
	} else {
		h.join(rid, c)
	}
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			break
		}
		h.relay(rid, c, raw)
	}
	h.leave(rid, c)
	cancel()
	// Read already sent the close frame for a too-big message; CloseNow is a
	// no-op after that and frees the socket otherwise.
	conn.CloseNow()
	wg.Wait()
}

func (h *Hub) writeLoop(ctx context.Context, conn *websocket.Conn, c *client) {
	for {
		select {
		case <-ctx.Done():
			return
		case b := <-c.send:
			wctx, cancel := context.WithTimeout(ctx, writeWait)
			err := conn.Write(wctx, websocket.MessageText, b)
			cancel()
			if err != nil {
				c.cancel()
				return
			}
		}
	}
}

func (h *Hub) pingLoop(ctx context.Context, conn *websocket.Conn, c *client) {
	t := time.NewTicker(h.PingInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			pctx, cancel := context.WithTimeout(ctx, writeWait)
			err := conn.Ping(pctx)
			cancel()
			if err != nil {
				c.cancel()
				return
			}
		}
	}
}
