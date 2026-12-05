package hub

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"wifi-clip/internal/pair"
)

// dialQuery connects with a raw query string and returns the HTTP status when
// the upgrade is refused.
func (e *env) dialQuery(ipKey, query string) (*conn, int) {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	url := "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/ws" + query
	c, resp, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-Room": {ipKey}},
	})
	if err != nil {
		if resp == nil {
			e.t.Fatalf("dial %s: %v", query, err)
		}
		return nil, resp.StatusCode
	}
	e.t.Cleanup(func() { c.CloseNow() })
	cn := &conn{c: c}
	m := cn.next(e.t)
	if m.Type != "hello" {
		e.t.Fatalf("first message = %+v, want hello", m)
	}
	cn.id, cn.rid = m.From, m.Data
	return cn, 0
}

func TestSameNetworkSameRidNotFromIP(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:203.0.113.7")
	b := e.dial("ip:203.0.113.7")
	if a.rid != b.rid {
		t.Errorf("same network got rids %q and %q", a.rid, b.rid)
	}
	if !ridPattern.MatchString(a.rid) {
		t.Errorf("rid %q is not 22 base64url chars", a.rid)
	}
	if strings.Contains(a.rid, "203") || strings.Contains(a.rid, "ip:") {
		t.Errorf("rid %q looks derived from the ip", a.rid)
	}
	c := e.dial("ip:198.51.100.1")
	if c.rid == a.rid {
		t.Error("different networks share a rid")
	}
}

func TestNetworkMappingRemovedWhenRoomEmpties(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:1")
	first := a.rid
	a.c.Close(websocket.StatusNormalClosure, "")
	deadline := time.Now().Add(wait)
	for {
		e.hub.mu.Lock()
		n := len(e.hub.ipRooms)
		e.hub.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("ipRooms entry not removed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if b := e.dial("ip:1"); b.rid == first {
		t.Error("new network room reused the old rid")
	}
}

func TestPairCreateReplyOnlyToSender(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:1")
	b := e.dial("ip:1")
	a.send(t, Message{Type: "pair-create"})
	m := a.nextOfType(t, "pair-code")
	if len(m.Data) != pair.CodeLen {
		t.Fatalf("code %q has wrong length", m.Data)
	}
	// the text sent after pair-create reaches b, so a leaked code would show first
	a.send(t, Message{Type: "text", Data: "marker"})
	for {
		got := b.next(t)
		if got.Type == "pair-code" {
			t.Fatal("peer received pair-code")
		}
		if got.Type == "text" {
			break
		}
	}
}

func TestJoinWithCodeSameRoomAndSingleUse(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:1")
	a.send(t, Message{Type: "pair-create"})
	code := a.nextOfType(t, "pair-code").Data

	b, status := e.dialQuery("ip:2", "?code="+code)
	if b == nil {
		t.Fatalf("join with code failed: %d", status)
	}
	if b.rid != a.rid {
		t.Fatalf("rid = %q, want %q", b.rid, a.rid)
	}
	a.send(t, Message{Type: "text", Data: "to b"})
	if m := b.nextOfType(t, "text"); m.Data != "to b" {
		t.Errorf("b got %+v", m)
	}
	b.send(t, Message{Type: "text", Data: "to a"})
	if m := a.nextOfType(t, "text"); m.Data != "to a" {
		t.Errorf("a got %+v", m)
	}
	if _, status := e.dialQuery("ip:3", "?code="+code); status != http.StatusNotFound {
		t.Errorf("second use status = %d, want 404", status)
	}
}

func TestRoomParam(t *testing.T) {
	e := newEnv(t)
	bad := []string{"?room=short", "?room=" + strings.Repeat("!", 22), "?room=" + strings.Repeat("a", 23), "?room="}
	for _, q := range bad {
		if _, status := e.dialQuery("ip:1", q); status != http.StatusBadRequest {
			t.Errorf("%q status = %d, want 400", q, status)
		}
	}
	rid, err := newRID()
	if err != nil {
		t.Fatal(err)
	}
	a, status := e.dialQuery("ip:1", "?room="+rid)
	if a == nil {
		t.Fatalf("valid room refused: %d", status)
	}
	b, status := e.dialQuery("ip:2", "?room="+rid)
	if b == nil {
		t.Fatalf("second client refused: %d", status)
	}
	if a.rid != rid || b.rid != rid {
		t.Fatal("clients not in the named room")
	}
	a.send(t, Message{Type: "text", Data: "hi"})
	if m := b.nextOfType(t, "text"); m.Data != "hi" {
		t.Errorf("got %+v", m)
	}
}

func TestRoomAndCodeTogether(t *testing.T) {
	e := newEnv(t)
	rid, _ := newRID()
	if _, status := e.dialQuery("ip:1", "?room="+rid+"&code=ABCD2345"); status != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", status)
	}
}

func TestWrongCodeAndRateLimit(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 10; i++ {
		if _, status := e.dialQuery("ip:1", "?code=ZZZZ2222"); status != http.StatusNotFound {
			t.Fatalf("try %d status = %d, want 404", i+1, status)
		}
	}
	if _, status := e.dialQuery("ip:1", "?code=ZZZZ2222"); status != http.StatusTooManyRequests {
		t.Errorf("11th status = %d, want 429", status)
	}
}

func TestPlainRequestChecksCodeWithoutConsuming(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:1")
	a.send(t, Message{Type: "pair-create"})
	code := a.nextOfType(t, "pair-code").Data
	get := func(c string) int {
		resp, err := http.Get(e.srv.URL + "/ws?code=" + c)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if got := get("ZZZZ2222"); got != http.StatusNotFound {
		t.Errorf("bad code status = %d, want 404", got)
	}
	if got := get(code); got != http.StatusNoContent {
		t.Errorf("good code status = %d, want 204", got)
	}
	if b, status := e.dialQuery("ip:2", "?code="+code); b == nil {
		t.Errorf("join after check failed: %d", status)
	}
}
