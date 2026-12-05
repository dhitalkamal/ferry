package hub

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const wait = 3 * time.Second

type env struct {
	t   *testing.T
	hub *Hub
	srv *httptest.Server
}

func newEnv(t *testing.T) *env {
	t.Helper()
	h := New()
	// the fake IP comes from a header so tests can place clients in rooms
	srv := httptest.NewServer(h.Handler(func(r *http.Request) string {
		return r.Header.Get("X-Test-Room")
	}))
	t.Cleanup(srv.Close)
	return &env{t: t, hub: h, srv: srv}
}

type conn struct {
	c   *websocket.Conn
	id  string
	rid string
}

// dial connects and consumes the hello message.
func (e *env) dial(room string) *conn {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	url := "ws" + strings.TrimPrefix(e.srv.URL, "http")
	c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-Room": {room}},
	})
	if err != nil {
		e.t.Fatalf("dial: %v", err)
	}
	e.t.Cleanup(func() { c.CloseNow() })
	cn := &conn{c: c}
	m := cn.next(e.t)
	if m.Type != "hello" || m.From == "" {
		e.t.Fatalf("first message = %+v, want hello", m)
	}
	cn.id = m.From
	cn.rid = m.Data
	return cn
}

func (cn *conn) next(t *testing.T) Message {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	_, b, err := cn.c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var m Message
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("decode %q: %v", b, err)
	}
	return m
}

// nextOfType skips messages of other types (peers updates).
func (cn *conn) nextOfType(t *testing.T, typ string) Message {
	t.Helper()
	for {
		if m := cn.next(t); m.Type == typ {
			return m
		}
	}
}

func (cn *conn) send(t *testing.T, m Message) {
	t.Helper()
	b, _ := json.Marshal(m)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := cn.c.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatalf("write: %v", err)
	}
}

func (cn *conn) expectNothing(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, b, err := cn.c.Read(ctx); err == nil {
		t.Fatalf("unexpected message %q", b)
	}
}

func TestRelaySameRoom(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "text", Data: "hello"})
	m := b.nextOfType(t, "text")
	if m.Data != "hello" || m.From != a.id {
		t.Errorf("got %+v, want data=hello from=%s", m, a.id)
	}
}

func TestOtherRoomDoesNotReceive(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r2")
	a.send(t, Message{Type: "text", Data: "secret"})
	b.nextOfType(t, "text")
	// c may see a peers message for its own room only; no text may arrive
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	for {
		_, raw, err := c.c.Read(ctx)
		if err != nil {
			break
		}
		var m Message
		_ = json.Unmarshal(raw, &m)
		if m.Type == "text" {
			t.Fatalf("other room got text %+v", m)
		}
	}
}

func TestSpoofedFromReplaced(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "text", From: "deadbeef", Data: "x"})
	m := b.nextOfType(t, "text")
	if m.From != a.id {
		t.Errorf("from = %q, want %q", m.From, a.id)
	}
}

func TestLateJoinerGetsLatestText(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	a.send(t, Message{Type: "text", Data: "one"})
	a.send(t, Message{Type: "text", Data: "two"})
	// wait until the hub has stored the second message
	deadline := time.Now().Add(wait)
	for {
		e.hub.mu.Lock()
		rm := e.hub.rooms[a.rid]
		ok := rm != nil && strings.Contains(string(rm.latest), "two")
		e.hub.mu.Unlock()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("hub never stored latest text")
		}
		time.Sleep(5 * time.Millisecond)
	}
	b := e.dial("r1")
	m := b.nextOfType(t, "text")
	if m.Data != "two" || m.From != a.id {
		t.Errorf("got %+v, want data=two from=%s", m, a.id)
	}
}

func TestPeersCount(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	if m := a.nextOfType(t, "peers"); m.Data != "1" {
		t.Fatalf("peers = %q, want 1", m.Data)
	}
	b := e.dial("r1")
	if m := a.nextOfType(t, "peers"); m.Data != "2" {
		t.Fatalf("peers = %q, want 2", m.Data)
	}
	if m := b.nextOfType(t, "peers"); m.Data != "2" {
		t.Fatalf("b peers = %q, want 2", m.Data)
	}
	b.c.Close(websocket.StatusNormalClosure, "bye")
	if m := a.nextOfType(t, "peers"); m.Data != "1" {
		t.Fatalf("peers = %q, want 1", m.Data)
	}
}

func TestUnknownTypeIgnored(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "bogus", Data: "x"})
	a.send(t, Message{Type: "text", Data: "after"})
	if m := b.nextOfType(t, "text"); m.Data != "after" {
		t.Errorf("got %+v, want data=after", m)
	}
}

func TestOversizeClosesOnlyThatConnection(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	big := strings.Repeat("x", 97*1024)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	_ = a.c.Write(ctx, websocket.MessageText, []byte(big))
	for {
		_, _, err := a.c.Read(ctx)
		if err == nil {
			continue
		}
		if got := websocket.CloseStatus(err); got != websocket.StatusMessageTooBig {
			t.Fatalf("close status = %d (%v), want %d", got, err, websocket.StatusMessageTooBig)
		}
		break
	}
	// b stays connected and sees the peers count drop to 1
	if m := b.nextOfType(t, "peers"); m.Data != "1" {
		// the join message for b may still be queued; read until 1
		for m.Data != "1" {
			m = b.nextOfType(t, "peers")
		}
	}
	c := e.dial("r1")
	c.send(t, Message{Type: "text", Data: "still works"})
	if m := b.nextOfType(t, "text"); m.Data != "still works" {
		t.Errorf("got %+v", m)
	}
}

func TestSlowClientDropped(t *testing.T) {
	h := New()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	slow := &client{id: "slow", send: make(chan []byte, sendBuffer), cancel: cancel}
	sender := &client{id: "send", send: make(chan []byte, sendBuffer), cancel: func() {}}
	h.join("r", slow)
	h.join("r", sender)
	// nobody drains slow.send, so it fills up and is disconnected
	for i := 0; i < sendBuffer+1; i++ {
		h.relay("r", sender, []byte(`{"type":"text","data":"`+strconv.Itoa(i)+`"}`))
	}
	select {
	case <-ctx.Done():
	default:
		t.Fatal("slow client was not disconnected")
	}
}

func TestRoomDeletedWhenEmptyAndNoLeaks(t *testing.T) {
	before := runtime.NumGoroutine()
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.c.Close(websocket.StatusNormalClosure, "")
	b.c.Close(websocket.StatusNormalClosure, "")
	deadline := time.Now().Add(wait)
	for e.hub.RoomCount() != 0 {
		if time.Now().After(deadline) {
			t.Fatal("room not deleted after last client left")
		}
		time.Sleep(5 * time.Millisecond)
	}
	e.srv.Close()
	// allow idle http keep-alive goroutines to finish
	deadline = time.Now().Add(wait)
	for runtime.NumGoroutine() > before+2 {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<16)
			n := runtime.Stack(buf, true)
			t.Fatalf("goroutines: %d before, %d after\n%s", before, runtime.NumGoroutine(), buf[:n])
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// expectNoType reads for a short time and fails if a message of typ arrives.
func (cn *conn) expectNoType(t *testing.T, typ string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	for {
		_, b, err := cn.c.Read(ctx)
		if err != nil {
			return
		}
		var m Message
		if json.Unmarshal(b, &m) == nil && m.Type == typ {
			t.Fatalf("unexpected %s message %q", typ, b)
		}
	}
}

// clients decide whether to make or request a room key from the first peers
// count, so a joiner must get hello, then latest text, then peers.
func TestJoinerOrderHelloTextPeers(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	a.send(t, Message{Type: "text", Data: "one"})
	deadline := time.Now().Add(wait)
	for {
		e.hub.mu.Lock()
		rm := e.hub.rooms[a.rid]
		ok := rm != nil && rm.latest != nil
		e.hub.mu.Unlock()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("hub never stored latest text")
		}
		time.Sleep(5 * time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	url := "ws" + strings.TrimPrefix(e.srv.URL, "http")
	c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-Room": {"r1"}},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { c.CloseNow() })
	b := &conn{c: c}
	first := b.next(t)
	second := b.next(t)
	third := b.next(t)
	if first.Type != "hello" || first.Data != a.rid {
		t.Errorf("first = %+v, want hello with rid %s", first, a.rid)
	}
	if second.Type != "text" || second.Data != "one" {
		t.Errorf("second = %+v, want latest text", second)
	}
	if third.Type != "peers" || third.Data != "2" {
		t.Errorf("third = %+v, want peers 2", third)
	}
}
