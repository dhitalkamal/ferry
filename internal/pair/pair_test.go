package pair

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }

func newStore() (*Store, *clock) {
	c := &clock{t: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	return New(c.now), c
}

func mustCreate(t *testing.T, s *Store, rid string) string {
	t.Helper()
	code, err := s.Create(rid)
	if err != nil {
		t.Fatal(err)
	}
	return code
}

func TestCodeFormat(t *testing.T) {
	s, _ := newStore()
	for i := 0; i < 200; i++ {
		code := mustCreate(t, s, fmt.Sprintf("rid%d", i))
		if len(code) != CodeLen {
			t.Fatalf("code %q has length %d", code, len(code))
		}
		for _, r := range code {
			if !strings.ContainsRune(Alphabet, r) {
				t.Fatalf("code %q has char %q outside the alphabet", code, r)
			}
		}
	}
}

func TestLookupNormalizes(t *testing.T) {
	forms := map[string]func(string) string{
		"lower": strings.ToLower,
		"dash":  func(c string) string { return c[:4] + "-" + c[4:] },
		"space": func(c string) string { return " " + c[:4] + " " + c[4:] + " " },
	}
	for name, f := range forms {
		s, _ := newStore()
		code := mustCreate(t, s, "r1")
		in := f(code)
		rid, err := s.Lookup("ip", in)
		if err != nil || rid != "r1" {
			t.Errorf("%s: Lookup(%q) = %q, %v", name, in, rid, err)
		}
	}
}

func TestSingleUse(t *testing.T) {
	s, _ := newStore()
	code := mustCreate(t, s, "r1")
	if _, err := s.Lookup("ip", code); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Lookup("ip", code); !errors.Is(err, ErrNotFound) {
		t.Errorf("second lookup err = %v, want ErrNotFound", err)
	}
}

func TestExpiry(t *testing.T) {
	s, c := newStore()
	code := mustCreate(t, s, "r1")
	c.advance(TTL - time.Second)
	code2 := mustCreate(t, s, "r2")
	if _, err := s.Lookup("ip", code2); err != nil {
		t.Fatalf("fresh code failed: %v", err)
	}
	c.advance(time.Second)
	if _, err := s.Lookup("ip", code); !errors.Is(err, ErrNotFound) {
		t.Errorf("expired lookup err = %v, want ErrNotFound", err)
	}
}

func TestSweep(t *testing.T) {
	s, c := newStore()
	mustCreate(t, s, "r1")
	mustCreate(t, s, "r2")
	c.advance(TTL)
	if s.Len() != 2 {
		t.Fatalf("Len = %d before sweep, want 2", s.Len())
	}
	s.Sweep()
	if s.Len() != 0 {
		t.Errorf("Len = %d after sweep, want 0", s.Len())
	}
}

func TestMaxPerRoomDropsOldest(t *testing.T) {
	s, c := newStore()
	var codes []string
	for i := 0; i < MaxPerRoom+1; i++ {
		codes = append(codes, mustCreate(t, s, "r1"))
		// spread out so the per-minute create limit does not apply here
		c.advance(15 * time.Second)
	}
	if _, err := s.Lookup("ip", codes[0]); !errors.Is(err, ErrNotFound) {
		t.Errorf("oldest code still valid: %v", err)
	}
	if _, err := s.Lookup("ip", codes[MaxPerRoom]); err != nil {
		t.Errorf("newest code rejected: %v", err)
	}
	other := mustCreate(t, s, "r2")
	if _, err := s.Lookup("ip", other); err != nil {
		t.Errorf("other room code rejected: %v", err)
	}
}

func TestRateLimit(t *testing.T) {
	s, c := newStore()
	for i := 0; i < 10; i++ {
		if _, err := s.Lookup("a", "BADBADBA"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("try %d err = %v, want ErrNotFound", i+1, err)
		}
	}
	if _, err := s.Lookup("a", "BADBADBA"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("11th err = %v, want ErrRateLimited", err)
	}
	// a valid code does not get through while limited
	code := mustCreate(t, s, "r1")
	if _, err := s.Lookup("a", code); !errors.Is(err, ErrRateLimited) {
		t.Errorf("limited client err = %v, want ErrRateLimited", err)
	}
	if _, err := s.Lookup("b", code); err != nil {
		t.Errorf("other client err = %v, want nil", err)
	}
	code = mustCreate(t, s, "r1")
	c.advance(time.Minute)
	if _, err := s.Lookup("a", code); err != nil {
		t.Errorf("after a minute err = %v, want nil", err)
	}
}

func TestCheckDoesNotConsumeButCountsMisses(t *testing.T) {
	s, _ := newStore()
	code := mustCreate(t, s, "r1")
	if err := s.Check("a", code); err != nil {
		t.Fatalf("Check = %v", err)
	}
	if rid, err := s.Lookup("a", code); err != nil || rid != "r1" {
		t.Fatalf("Lookup after Check = %q, %v", rid, err)
	}
	for i := 0; i < 10; i++ {
		s.Check("b", "BADBADBA")
	}
	if err := s.Check("b", "BADBADBA"); !errors.Is(err, ErrRateLimited) {
		t.Errorf("Check err = %v, want ErrRateLimited", err)
	}
}

func TestCreateRateLimitPerRoom(t *testing.T) {
	s, c := newStore()
	for i := 0; i < MaxCreatesPerMinute; i++ {
		mustCreate(t, s, "r1")
	}
	if _, err := s.Create("r1"); !errors.Is(err, ErrCreateLimit) {
		t.Fatalf("6th create err = %v, want ErrCreateLimit", err)
	}
	if _, err := s.Create("r2"); err != nil {
		t.Errorf("other room err = %v, want nil", err)
	}
	c.advance(time.Minute)
	if _, err := s.Create("r1"); err != nil {
		t.Errorf("create after a minute err = %v, want nil", err)
	}
}
