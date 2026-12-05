package room

import (
	"net/http"
	"net/netip"
	"testing"
)

func req(remote string, xff ...string) *http.Request {
	r := &http.Request{RemoteAddr: remote, Header: http.Header{}}
	for _, v := range xff {
		r.Header.Add("X-Forwarded-For", v)
	}
	return r
}

func TestClientIP(t *testing.T) {
	tests := []struct {
		name  string
		r     *http.Request
		trust bool
		want  string
	}{
		{"remote only", req("203.0.113.5:4000"), false, "203.0.113.5"},
		{"remote v6", req("[2001:db8::1]:4000"), false, "2001:db8::1"},
		{"xff ignored untrusted", req("203.0.113.5:4000", "1.1.1.1"), false, "203.0.113.5"},
		{"last xff entry", req("10.0.0.1:1", "9.9.9.9, 1.1.1.1, 198.51.100.7"), true, "198.51.100.7"},
		{"two xff lines use the last", req("10.0.0.1:1", "1.1.1.1", "9.9.9.9, 198.51.100.7"), true, "198.51.100.7"},
		{"garbage xff", req("203.0.113.5:4000", "not-an-ip"), true, "203.0.113.5"},
		{"no xff trusted", req("203.0.113.5:4000"), true, "203.0.113.5"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClientIP(tc.r, tc.trust).String(); got != tc.want {
				t.Errorf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestKey(t *testing.T) {
	k := func(s string) string { return Key(netip.MustParseAddr(s)) }
	if k("203.0.113.5") != "ip:203.0.113.5" {
		t.Errorf("v4 key = %s", k("203.0.113.5"))
	}
	if k("2001:db8:1:2::1") != k("2001:db8:1:2:aaaa:bbbb:cccc:dddd") {
		t.Error("same /64 should share a key")
	}
	if k("2001:db8:1:2::1") == k("2001:db8:1:3::1") {
		t.Error("different /64 should not share a key")
	}
	if k("::ffff:203.0.113.5") != k("203.0.113.5") {
		t.Error("v4-mapped should equal v4")
	}
}
