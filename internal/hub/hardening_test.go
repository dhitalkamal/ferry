package hub

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/coder/websocket"

	"wifi-clip/internal/pair"
)

func TestCloseSendsGoingAway(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:203.0.113.7")
	done := make(chan struct{})
	go func() {
		e.hub.Close()
		close(done)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	for {
		_, _, err := a.c.Read(ctx)
		if err == nil {
			continue
		}
		if got := websocket.CloseStatus(err); got != websocket.StatusGoingAway {
			t.Fatalf("close status = %d (%v), want going away", got, err)
		}
		break
	}
	<-done
	// a closed hub takes no new sockets
	if _, st := e.dialQuery("ip:203.0.113.7", ""); st != http.StatusServiceUnavailable {
		t.Errorf("dial after Close: status = %d, want 503", st)
	}
}

func TestHasClients(t *testing.T) {
	e := newEnv(t)
	if e.hub.HasClients(strings.Repeat("A", 22)) {
		t.Error("unknown room reported live")
	}
	a := e.dial("ip:203.0.113.7")
	if !e.hub.HasClients(a.rid) {
		t.Error("room with a client reported not live")
	}
}

func TestConnectionLimitPerKey(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < DefaultMaxConnsPerKey; i++ {
		e.dial("ip:203.0.113.7")
	}
	if _, st := e.dialQuery("ip:203.0.113.7", ""); st != http.StatusTooManyRequests {
		t.Errorf("21st connection: status = %d, want 429", st)
	}
	// another network is not affected
	e.dial("ip:198.51.100.1")
}

func (e *env) get(path string, hdr http.Header) int {
	e.t.Helper()
	req, err := http.NewRequest("GET", e.srv.URL+path, nil)
	if err != nil {
		e.t.Fatal(err)
	}
	for k, v := range hdr {
		req.Header[k] = v
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func TestCodeStaysValidAfterFailedUpgrade(t *testing.T) {
	e := newEnv(t)
	const ip = "ip:203.0.113.7"
	a := e.dial(ip)
	code, err := e.hub.Pairs.Create(a.rid)
	if err != nil {
		t.Fatal(err)
	}
	// an upgrade request with no Sec-WebSocket-Key fails in Accept
	st := e.get("/ws?code="+code, http.Header{
		"Upgrade":               {"websocket"},
		"Connection":            {"Upgrade"},
		"X-Test-Room":           {ip},
		"Sec-Websocket-Version": {"13"},
	})
	if st != http.StatusBadRequest {
		t.Fatalf("broken upgrade: status = %d, want 400", st)
	}
	if err := e.hub.Pairs.Check(ip, code); err != nil {
		t.Fatalf("code after failed upgrade: %v", err)
	}
	b, st2 := e.dialQuery(ip, "?code="+code)
	if st2 != 0 || b.rid != a.rid {
		t.Fatalf("pairing after failed upgrade: status %d, rid %v", st2, b)
	}
	if err := e.hub.Pairs.Check(ip, code); err == nil {
		t.Error("code still valid after a successful pairing")
	}
}

func TestCodeUsedBetweenCheckAndUpgradeClosesWithPolicyViolation(t *testing.T) {
	e := newEnv(t)
	const ip = "ip:203.0.113.7"
	a := e.dial(ip)
	code, err := e.hub.Pairs.Create(a.rid)
	if err != nil {
		t.Fatal(err)
	}
	e.hub.afterAccept = func() { e.hub.Pairs.Lookup(ip, code) }
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	url := "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/ws?code=" + code
	c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-Room": {ip}},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.CloseNow()
	_, _, err = c.Read(ctx)
	if got := websocket.CloseStatus(err); got != websocket.StatusPolicyViolation {
		t.Fatalf("close status = %d (%v), want policy violation", got, err)
	}
}

func TestCodeCheckRequiresSameOrigin(t *testing.T) {
	e := newEnv(t)
	const ip = "ip:203.0.113.7"
	a := e.dial(ip)
	code, err := e.hub.Pairs.Create(a.rid)
	if err != nil {
		t.Fatal(err)
	}
	h := func(origin string) http.Header {
		hd := http.Header{"X-Test-Room": {ip}}
		if origin != "" {
			hd.Set("Origin", origin)
		}
		return hd
	}
	if st := e.get("/ws?code="+code, h("https://evil.example")); st != http.StatusForbidden {
		t.Errorf("cross-origin: status = %d, want 403", st)
	}
	host := strings.TrimPrefix(e.srv.URL, "http://")
	if st := e.get("/ws?code="+code, h("http://"+host)); st != http.StatusNoContent {
		t.Errorf("same-origin: status = %d, want 204", st)
	}
	if st := e.get("/ws?code="+code, h("")); st != http.StatusNoContent {
		t.Errorf("no origin: status = %d, want 204", st)
	}
}

func TestSixthPairCreateInAMinuteGetsNoCode(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:203.0.113.7")
	for i := 0; i < pair.MaxCreatesPerMinute; i++ {
		a.send(t, Message{Type: "pair-create"})
		a.nextOfType(t, "pair-code")
	}
	a.send(t, Message{Type: "pair-create"})
	// the next text from another client shows nothing came in between
	b := e.dial("ip:203.0.113.7")
	b.send(t, Message{Type: "text", Data: "marker"})
	for {
		m := a.next(t)
		if m.Type == "pair-code" {
			t.Fatal("6th pair-create got a code")
		}
		if m.Type == "text" {
			break
		}
	}
}
