// Package pair issues short single-use codes that point at a room.
package pair

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	// Alphabet leaves out 0, O, 1, I and L, which are easy to misread.
	Alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
	CodeLen  = 8
	TTL      = 5 * time.Minute
	// MaxPerRoom is how many unused codes one room may hold.
	MaxPerRoom = 5

	maxFailures = 10
	failWindow  = time.Minute

	// MaxCreatesPerMinute caps how many codes one room may make per minute.
	MaxCreatesPerMinute = 5
	createWindow        = time.Minute
)

var (
	ErrNotFound    = errors.New("code not found or expired")
	ErrRateLimited = errors.New("too many failed lookups")
	ErrCreateLimit = errors.New("too many codes created")
)

type entry struct {
	rid     string
	expires time.Time
	created time.Time
}

type failures struct {
	start time.Time
	count int
}

// Store maps codes to room ids.
type Store struct {
	now func() time.Time

	mu    sync.Mutex
	codes map[string]entry
	fails map[string]*failures
	made  map[string][]time.Time // rid -> creation times in the last minute
}

// New returns a store that reads time from now.
func New(now func() time.Time) *Store {
	return &Store{now: now, codes: map[string]entry{}, fails: map[string]*failures{}, made: map[string][]time.Time{}}
}

func randomCode() (string, error) {
	// drop bytes past the largest multiple of the alphabet size, so every
	// character is equally likely
	limit := 256 - 256%len(Alphabet)
	out := make([]byte, 0, CodeLen)
	buf := make([]byte, CodeLen*2)
	for len(out) < CodeLen {
		if _, err := rand.Read(buf); err != nil {
			return "", fmt.Errorf("random code: %w", err)
		}
		for _, b := range buf {
			if int(b) < limit && len(out) < CodeLen {
				out = append(out, Alphabet[int(b)%len(Alphabet)])
			}
		}
	}
	return string(out), nil
}

// Normalize upper-cases a code and drops spaces and dashes.
func Normalize(s string) string {
	s = strings.NewReplacer(" ", "", "-", "").Replace(s)
	return strings.ToUpper(s)
}

// Create returns a new code for rid. The oldest code of a room is dropped when
// the room already holds MaxPerRoom. A room may make MaxCreatesPerMinute codes
// per minute; past that Create returns ErrCreateLimit.
func (s *Store) Create(rid string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.sweepLocked(now)

	if len(s.made[rid]) >= MaxCreatesPerMinute {
		return "", ErrCreateLimit
	}
	var code string
	for {
		c, err := randomCode()
		if err != nil {
			return "", err
		}
		if _, taken := s.codes[c]; !taken {
			code = c
			break
		}
	}
	for {
		n, oldest := 0, ""
		for c, e := range s.codes {
			if e.rid != rid {
				continue
			}
			n++
			if oldest == "" || e.created.Before(s.codes[oldest].created) {
				oldest = c
			}
		}
		if n < MaxPerRoom {
			break
		}
		delete(s.codes, oldest)
	}
	s.codes[code] = entry{rid: rid, expires: now.Add(TTL), created: now}
	s.made[rid] = append(s.made[rid], now)
	return code, nil
}

// Lookup consumes a code and returns its room id. client identifies the caller
// for rate limiting.
func (s *Store) Lookup(client, code string) (string, error) {
	return s.lookup(client, code, true)
}

// Check reports whether a code is valid without consuming it. A miss counts
// toward the rate limit like a failed Lookup, so Check is no free oracle.
func (s *Store) Check(client, code string) error {
	_, err := s.lookup(client, code, false)
	return err
}

// Peek is Check that also returns the room id. It does not consume the code.
func (s *Store) Peek(client, code string) (string, error) {
	return s.lookup(client, code, false)
}

func (s *Store) lookup(client, code string, consume bool) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.sweepLocked(now)

	f := s.fails[client]
	if f != nil && f.count >= maxFailures {
		return "", ErrRateLimited
	}
	norm := Normalize(code)
	e, ok := s.codes[norm]
	if !ok {
		if f == nil {
			f = &failures{start: now}
			s.fails[client] = f
		}
		f.count++
		return "", ErrNotFound
	}
	if consume {
		delete(s.codes, norm)
	}
	return e.rid, nil
}

// Sweep removes expired codes and old failure counters.
func (s *Store) Sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepLocked(s.now())
}

func (s *Store) sweepLocked(now time.Time) {
	for c, e := range s.codes {
		if !now.Before(e.expires) {
			delete(s.codes, c)
		}
	}
	for rid, times := range s.made {
		kept := times[:0]
		for _, t := range times {
			if now.Sub(t) < createWindow {
				kept = append(kept, t)
			}
		}
		if len(kept) == 0 {
			delete(s.made, rid)
		} else {
			s.made[rid] = kept
		}
	}
	for k, f := range s.fails {
		if now.Sub(f.start) >= failWindow {
			delete(s.fails, k)
		}
	}
}

// Len reports how many codes are stored; used by tests.
func (s *Store) Len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.codes)
}

// Run sweeps every interval until ctx ends.
func (s *Store) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.Sweep()
		}
	}
}
