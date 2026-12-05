package hub

import (
	"testing"

	"github.com/coder/websocket"
)

func TestPresenceRelayedToOthersOnly(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r1")
	other := e.dial("r2")
	a.send(t, Message{Type: "presence", From: "spoof", To: b.id, Data: "sealed"})
	for _, cn := range []*conn{b, c} {
		m := cn.nextOfType(t, "presence")
		if m.From != a.id || m.Data != "sealed" || m.To != "" {
			t.Errorf("got %+v, want from=%s data=sealed to empty", m, a.id)
		}
	}
	a.expectNoType(t, "presence")
	other.expectNoType(t, "presence")
}

func TestPresenceNotReplayedToLateJoiner(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "presence", Data: "sealed"})
	b.nextOfType(t, "presence")
	late := e.dial("r1")
	late.expectNoType(t, "presence")
}

func TestLeftSentToOthersOnDisconnect(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r1")
	b.c.Close(websocket.StatusNormalClosure, "")
	for _, cn := range []*conn{a, c} {
		m := cn.nextOfType(t, "left")
		if m.From != b.id {
			t.Errorf("left from = %q, want %q", m.From, b.id)
		}
	}
}

func TestLeftNotSentToLeaverOrOtherRoom(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	other := e.dial("r2")
	b.c.Close(websocket.StatusNormalClosure, "")
	a.nextOfType(t, "left")
	other.expectNoType(t, "left")
}

func TestClientCannotSendLeft(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "left", From: b.id})
	b.expectNoType(t, "left")
}
