package hub

import (
	"context"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (f *fakeClock) now() time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.t
}

func (f *fakeClock) advance(d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.t = f.t.Add(d)
}

func itoa(i int) string { return strconv.Itoa(i) }

// drainNoType fails if a message of type typ arrives within a short time.
func (cn *conn) drainNoType(t *testing.T, typ string) {
	t.Helper()
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		_, b, err := cn.c.Read(ctx)
		cancel()
		if err != nil {
			return
		}
		if strings.Contains(string(b), `"type":"`+typ+`"`) {
			t.Fatalf("unexpected %s message %q", typ, b)
		}
	}
}

// countUntilText counts messages of typ until a text message arrives.
func (cn *conn) countUntilText(t *testing.T, typ string) int {
	t.Helper()
	n := 0
	for {
		m := cn.next(t)
		if m.Type == "text" {
			return n
		}
		if m.Type == typ {
			n++
		}
	}
}

func TestRTCReachesOnlyTarget(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r1")
	a.send(t, Message{Type: "rtc", To: b.id, Data: "sealed"})
	m := b.nextOfType(t, "rtc")
	if m.Data != "sealed" || m.From != a.id {
		t.Errorf("got %+v, want data=sealed from=%s", m, a.id)
	}
	// the text marker is sent after the rtc, so c has seen it by then
	a.send(t, Message{Type: "text", Data: "marker"})
	c.nextOfType(t, "text")
	c.drainNoType(t, "rtc")
	a.drainNoType(t, "rtc")
}

func TestRTCOtherRoomDropped(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r2")
	a.send(t, Message{Type: "rtc", To: b.id, Data: "x"})
	b.drainNoType(t, "rtc")
}

func TestRTCUnknownTargetAndSelfDropped(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "rtc", To: "nobody", Data: "x"})
	a.send(t, Message{Type: "rtc", To: a.id, Data: "self"})
	b.drainNoType(t, "rtc")
	a.drainNoType(t, "rtc")
}

func TestLocalBroadcastNotReplayed(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r1")
	a.send(t, Message{Type: "text", Data: "txt"})
	a.send(t, Message{Type: "local-file", To: b.id, Data: "meta"})
	a.send(t, Message{Type: "local-gone", Data: "id"})
	for _, cn := range []*conn{b, c} {
		f := cn.nextOfType(t, "local-file")
		if f.Data != "meta" || f.From != a.id || f.To != "" {
			t.Errorf("local-file = %+v", f)
		}
		g := cn.nextOfType(t, "local-gone")
		if g.Data != "id" || g.From != a.id {
			t.Errorf("local-gone = %+v", g)
		}
	}
	a.drainNoType(t, "local-file")
	// wait until the hub has handled all three, then check latest is the text
	deadline := time.Now().Add(wait)
	for {
		e.hub.mu.Lock()
		ok := strings.Contains(string(e.hub.rooms[a.rid].latest), "txt")
		e.hub.mu.Unlock()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("latest text was replaced or not stored")
		}
		time.Sleep(5 * time.Millisecond)
	}
	d := e.dial("r1")
	d.nextOfType(t, "text")
	d.drainNoType(t, "local-file")
	d.drainNoType(t, "local-gone")
}

func TestLocalSizeCaps(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	caps := []struct {
		typ string
		max int
	}{{"rtc", 16 * 1024}, {"local-file", 4 * 1024}, {"local-gone", 512}}
	for _, tc := range caps {
		a.send(t, Message{Type: tc.typ, To: b.id, Data: strings.Repeat("a", tc.max+1)})
		a.send(t, Message{Type: tc.typ, To: b.id, Data: strings.Repeat("b", tc.max)})
		m := b.nextOfType(t, tc.typ)
		if len(m.Data) != tc.max || m.Data[0] != 'b' {
			t.Errorf("%s: got %d bytes, want only the exact-limit message", tc.typ, len(m.Data))
		}
	}
}

func TestLocalRateLimit(t *testing.T) {
	e := newEnv(t)
	clk := &fakeClock{t: time.Unix(1000, 0)}
	e.hub.now = clk.now
	a := e.dial("r1")
	b := e.dial("r1")
	for i := 0; i < bucketBurst+10; i++ {
		a.send(t, Message{Type: "local-gone", Data: "n" + itoa(i)})
	}
	a.send(t, Message{Type: "text", Data: "marker"})
	if got := b.countUntilText(t, "local-gone"); got != bucketBurst {
		t.Fatalf("burst delivered %d, want %d", got, bucketBurst)
	}
	// one second refills bucketRate tokens
	clk.advance(time.Second)
	for i := 0; i < bucketRate+5; i++ {
		a.send(t, Message{Type: "local-gone", Data: "r" + itoa(i)})
	}
	a.send(t, Message{Type: "text", Data: "marker2"})
	if got := b.countUntilText(t, "local-gone"); got != bucketRate {
		t.Fatalf("after refill delivered %d, want %d", got, bucketRate)
	}
}

func TestLocalFromAndViaOverwritten(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "rtc", From: "deadbeef", Via: "net", To: b.id, Data: "x"})
	m := b.nextOfType(t, "rtc")
	if m.From != a.id || m.Via != "" {
		t.Errorf("rtc = %+v, want from=%s via empty", m, a.id)
	}
	a.send(t, Message{Type: "local-file", From: "deadbeef", Via: "net", Data: "x"})
	m = b.nextOfType(t, "local-file")
	if m.From != a.id || m.Via != "" {
		t.Errorf("local-file = %+v, want from=%s via empty", m, a.id)
	}
}
