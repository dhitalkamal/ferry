// Package hub relays messages between the clients of one room. It never looks
// inside the data field, which later holds ciphertext.
package hub

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	readLimit  = 70 * 1024
	sendBuffer = 32
	writeWait  = 10 * time.Second
)

// Message is the wire format.
type Message struct {
	Type string `json:"type"`
	From string `json:"from"`
	Data string `json:"data"`
}

type client struct {
	id     string
	send   chan []byte
	cancel context.CancelFunc
}

type room struct {
	clients map[string]*client
	latest  []byte // last "text" message, replayed to joiners
}

// Hub holds all rooms.
type Hub struct {
	// PingInterval is how often idle connections are pinged.
	PingInterval time.Duration

	mu    sync.Mutex
	rooms map[string]*room
}

// New returns an empty hub.
func New() *Hub {
	return &Hub{PingInterval: 30 * time.Second, rooms: map[string]*room{}}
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

func (h *Hub) join(key string, c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[key]
	if rm == nil {
		rm = &room{clients: map[string]*client{}}
		h.rooms[key] = rm
	}
	rm.clients[c.id] = c
	c.enqueue(encode(Message{Type: "hello", From: c.id}))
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
		return
	}
	rm.broadcastPeers()
}

func (h *Hub) relay(key string, from *client, raw []byte) {
	var m Message
	if err := json.Unmarshal(raw, &m); err != nil || m.Type != "text" {
		return
	}
	m.From = from.id
	b := encode(m)
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[key]
	if rm == nil {
		return
	}
	rm.latest = b
	for id, c := range rm.clients {
		if id != from.id {
			c.enqueue(b)
		}
	}
}

// RoomCount reports how many rooms exist; used by tests.
func (h *Hub) RoomCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.rooms)
}

// Handler returns the /ws handler. keyOf maps a request to its room key.
func (h *Hub) Handler(keyOf func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// the default origin check stays on: same-origin only
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		h.serve(r.Context(), conn, keyOf(r))
	})
}

func (h *Hub) serve(parent context.Context, conn *websocket.Conn, key string) {
	id, err := newID()
	if err != nil {
		conn.Close(websocket.StatusInternalError, "internal error")
		return
	}
	conn.SetReadLimit(readLimit)
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	c := &client{id: id, send: make(chan []byte, sendBuffer), cancel: cancel}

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

	h.join(key, c)
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			break
		}
		h.relay(key, c, raw)
	}
	h.leave(key, c)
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
