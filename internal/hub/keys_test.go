package hub

import (
	"crypto/rand"
	"encoding/base64"
	"testing"
)

func TestKeyGrantReachesOnlyTarget(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r1")
	a.send(t, Message{Type: "key-grant", To: b.id, Data: "box"})
	m := b.nextOfType(t, "key-grant")
	if m.From != a.id || m.Data != "box" {
		t.Errorf("got %+v, want from=%s data=box", m, a.id)
	}
	// c must see no key-grant; a later text proves the order
	a.send(t, Message{Type: "text", Data: "after"})
	for {
		m := c.next(t)
		if m.Type == "key-grant" {
			t.Fatalf("bystander got key-grant %+v", m)
		}
		if m.Type == "text" {
			break
		}
	}
}

func TestKeyGrantUnknownOrOtherRoomDropped(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	other := e.dial("r2")
	a.send(t, Message{Type: "key-grant", To: other.id, Data: "x"})
	a.send(t, Message{Type: "key-grant", To: "nobody", Data: "x"})
	a.send(t, Message{Type: "key-grant", Data: "x"})
	a.send(t, Message{Type: "text", Data: "after"})
	for {
		m := b.next(t)
		if m.Type == "key-grant" {
			t.Fatalf("got key-grant %+v", m)
		}
		if m.Type == "text" {
			break
		}
	}
	other.expectNoType(t, "key-grant")
}

func TestKeyRequestRelayedWithServerFrom(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	c := e.dial("r1")
	a.send(t, Message{Type: "key-request", From: "spoof", To: b.id, Data: "pub"})
	for _, cn := range []*conn{b, c} {
		m := cn.nextOfType(t, "key-request")
		if m.From != a.id || m.Data != "pub" || m.To != "" {
			t.Errorf("got %+v, want from=%s data=pub to empty", m, a.id)
		}
	}
	a.expectNoType(t, "key-request")
}

func TestKeyMessagesNotReplayed(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "key-request", Data: "pub"})
	b.nextOfType(t, "key-request")
	b.send(t, Message{Type: "key-grant", To: a.id, Data: "box"})
	a.nextOfType(t, "key-grant")
	late := e.dial("r1")
	late.expectNoType(t, "key-request")
	late.expectNoType(t, "key-grant")
	late.expectNoType(t, "text")
}

func TestKeyMessagesDoNotReplaceLatestText(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	a.send(t, Message{Type: "text", Data: "keep"})
	a.send(t, Message{Type: "key-request", Data: "pub"})
	b := e.dial("r1")
	if m := b.nextOfType(t, "text"); m.Data != "keep" {
		t.Errorf("got %+v, want data=keep", m)
	}
}

func TestDataRelayedUnchanged(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	raw := make([]byte, 5000)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	opaque := base64.RawURLEncoding.EncodeToString(raw)
	for _, typ := range []string{"text", "key-request"} {
		a.send(t, Message{Type: typ, Data: opaque})
		if m := b.nextOfType(t, typ); m.Data != opaque {
			t.Errorf("%s data changed", typ)
		}
	}
	a.send(t, Message{Type: "key-grant", To: b.id, Data: opaque})
	if m := b.nextOfType(t, "key-grant"); m.Data != opaque {
		t.Errorf("key-grant data changed")
	}
}

func TestDirectedKeyMessagesReachOnlyTarget(t *testing.T) {
	for _, typ := range []string{"key-offer", "key-reveal", "key-grant"} {
		t.Run(typ, func(t *testing.T) {
			e := newEnv(t)
			a := e.dial("r1")
			b := e.dial("r1")
			c := e.dial("r1")
			other := e.dial("r2")
			a.send(t, Message{Type: typ, From: "spoof", To: b.id, Data: "d"})
			m := b.nextOfType(t, typ)
			if m.From != a.id || m.Data != "d" {
				t.Errorf("got %+v, want from=%s data=d", m, a.id)
			}
			// to another room, to nobody, to self, to no one
			a.send(t, Message{Type: typ, To: other.id, Data: "x"})
			a.send(t, Message{Type: typ, To: "nobody", Data: "x"})
			a.send(t, Message{Type: typ, To: a.id, Data: "x"})
			a.send(t, Message{Type: typ, Data: "x"})
			a.send(t, Message{Type: "text", Data: "after"})
			for {
				m := c.next(t)
				if m.Type == typ {
					t.Fatalf("bystander got %+v", m)
				}
				if m.Type == "text" {
					break
				}
			}
			for {
				m := b.next(t)
				if m.Type == typ {
					t.Fatalf("target got extra %+v", m)
				}
				if m.Type == "text" {
					break
				}
			}
			other.expectNoType(t, typ)
			a.expectNoType(t, typ)
		})
	}
}

func TestOfferAndRevealNotReplayed(t *testing.T) {
	e := newEnv(t)
	a := e.dial("r1")
	b := e.dial("r1")
	a.send(t, Message{Type: "key-offer", To: b.id, Data: "pub"})
	b.nextOfType(t, "key-offer")
	a.send(t, Message{Type: "key-reveal", To: b.id, Data: "pub"})
	b.nextOfType(t, "key-reveal")
	late := e.dial("r1")
	late.expectNoType(t, "key-offer")
	late.expectNoType(t, "key-reveal")
	late.expectNoType(t, "text")
}

// via tells a key holder how the requester got into the room. Only a client
// that joined by its address gets "net"; whatever a client sends is replaced.
func TestKeyRequestViaOnlyForAddressJoins(t *testing.T) {
	e := newEnv(t)
	a := e.dial("ip:1")
	b := e.dial("ip:1")
	b.send(t, Message{Type: "key-request", Via: "forged", Data: "pub"})
	if m := a.nextOfType(t, "key-request"); m.Via != "net" {
		t.Errorf("address join: via = %q, want net", m.Via)
	}

	byID, status := e.dialQuery("ip:9", "?room="+a.rid)
	if byID == nil {
		t.Fatalf("room join refused: %d", status)
	}
	byID.send(t, Message{Type: "key-request", Via: "net", Data: "pub"})
	if m := a.nextOfType(t, "key-request"); m.Via != "" {
		t.Errorf("room id join: via = %q, want empty", m.Via)
	}

	a.send(t, Message{Type: "pair-create"})
	code := a.nextOfType(t, "pair-code").Data
	byCode, status := e.dialQuery("ip:2", "?code="+code)
	if byCode == nil {
		t.Fatalf("code join refused: %d", status)
	}
	byCode.send(t, Message{Type: "key-request", Via: "net", Data: "pub"})
	if m := a.nextOfType(t, "key-request"); m.Via != "" {
		t.Errorf("code join: via = %q, want empty", m.Via)
	}

	b.send(t, Message{Type: "text", Via: "net", Data: "hi"})
	if m := a.nextOfType(t, "text"); m.Via != "" {
		t.Errorf("text: via = %q, want empty", m.Via)
	}
}
