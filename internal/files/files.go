// Package files stores uploaded ciphertext blobs on disk. The server never
// sees file contents or names: the browser encrypts both with the room key.
package files

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	DefaultMaxBody  = 25 << 20
	DefaultMaxFiles = 20
	DefaultMaxTotal = 100 << 20
	// DefaultMaxStorage and DefaultMaxRooms bound the whole store.
	DefaultMaxStorage = 2 << 30
	DefaultMaxRooms   = 1000
	DefaultTTL        = 24 * time.Hour
	// DefaultMaxUploadsPerKey bounds uploads in flight per client key, so
	// slow bodies from one network cannot use up the global caps.
	DefaultMaxUploadsPerKey = 4
	maxMeta                 = 2048
	tmpPrefix               = ".tmp-"
	// transferWait is the per-request body deadline for uploads and downloads.
	transferWait = 10 * time.Minute
)

var (
	idPattern   = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
	metaPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// Entry describes one stored blob. Meta is the browser's encrypted metadata,
// passed through untouched.
type Entry struct {
	ID      string    `json:"id"`
	Meta    string    `json:"meta"`
	Size    int64     `json:"size"`
	Expires time.Time `json:"expires"`
}

type roomFiles struct {
	files        map[string]Entry
	pending      int   // uploads in flight, counted against the file limit
	pendingBytes int64 // Content-Length of those uploads
}

// Store keeps blobs in one directory and their index in memory.
type Store struct {
	MaxBody  int64
	MaxFiles int
	MaxTotal int64
	TTL      time.Duration

	// MaxStorage caps live bytes across all rooms, MaxRooms the number of
	// rooms holding files. Both count uploads in flight.
	MaxStorage int64
	MaxRooms   int

	// Live reports whether a room exists and has a connected client. Uploads
	// to any other room are refused, so a nil Live refuses all uploads.
	Live func(rid string) bool

	// KeyOf maps a request to its client key, the same function the hub
	// uses. When nil, uploads are not limited per client.
	KeyOf func(*http.Request) string

	// MaxUploadsPerKey caps uploads in flight per client key.
	MaxUploadsPerKey int

	// OnEvent is called after a change, with typ "file" (data is the Entry
	// as JSON) or "file-gone" (data is the id). Set it before serving.
	OnEvent func(rid, typ, data string)

	dir string
	now func() time.Time

	mu      sync.Mutex
	rooms   map[string]*roomFiles
	uploads map[string]int // client key -> uploads in flight
}

// New prepares dir and empties it of blobs from an earlier run: the index
// lives in memory only, so old blobs could never be reached again. Only files
// named like our own blobs and temp files are removed.
func New(dir string, now func() time.Time) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	list, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("read data dir: %w", err)
	}
	for _, de := range list {
		name := de.Name()
		if !de.Type().IsRegular() || !(idPattern.MatchString(name) || strings.HasPrefix(name, tmpPrefix)) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			return nil, fmt.Errorf("clear data dir: %w", err)
		}
	}
	return &Store{
		MaxBody:          DefaultMaxBody,
		MaxFiles:         DefaultMaxFiles,
		MaxTotal:         DefaultMaxTotal,
		TTL:              DefaultTTL,
		MaxStorage:       DefaultMaxStorage,
		MaxRooms:         DefaultMaxRooms,
		MaxUploadsPerKey: DefaultMaxUploadsPerKey,
		dir:              dir,
		now:              now,
		rooms:            map[string]*roomFiles{},
		uploads:          map[string]int{},
	}, nil
}

// ValidRID reports whether rid has the shape of a room id.
func ValidRID(rid string) bool { return idPattern.MatchString(rid) }

func newID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("random file id: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// List returns the live files of a room.
func (s *Store) List(rid string) []Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Entry{}
	rf := s.rooms[rid]
	if rf == nil {
		return out
	}
	now := s.now()
	for _, e := range rf.files {
		if now.Before(e.Expires) {
			out = append(out, e)
		}
	}
	return out
}

func (s *Store) emit(rid, typ, data string) {
	if s.OnEvent != nil {
		s.OnEvent(rid, typ, data)
	}
}

// removeBlob deletes a blob file. A file that is already gone counts as
// removed; any other error means the blob may still be on disk.
func (s *Store) removeBlob(id string) bool {
	err := os.Remove(filepath.Join(s.dir, id))
	return err == nil || errors.Is(err, os.ErrNotExist)
}

// Sweep deletes expired blobs from disk and memory. An entry whose blob
// cannot be removed stays in the index, so the next sweep tries again.
func (s *Store) Sweep() {
	type gone struct{ rid, id string }
	var removed []gone
	now := s.now()
	s.mu.Lock()
	for rid, rf := range s.rooms {
		for id, e := range rf.files {
			if now.Before(e.Expires) || !s.removeBlob(id) {
				continue
			}
			delete(rf.files, id)
			removed = append(removed, gone{rid, id})
		}
		if len(rf.files) == 0 && rf.pending == 0 {
			delete(s.rooms, rid)
		}
	}
	s.mu.Unlock()
	for _, g := range removed {
		s.emit(g.rid, "file-gone", g.id)
	}
}

// Run sweeps every interval until ctx is done.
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

// Handler serves the /api/rooms/{rid}/files routes.
func (s *Store) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/rooms/{rid}/files", s.guard(false, s.upload))
	mux.HandleFunc("GET /api/rooms/{rid}/files/{id}", s.guard(true, s.download))
	mux.HandleFunc("DELETE /api/rooms/{rid}/files/{id}", s.guard(true, s.remove))
	return mux
}

// guard checks the Origin and the path values before any handler runs, so
// nothing reaches the file system with unvalidated input.
func (s *Store) guard(needID bool, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" {
			u, err := url.Parse(o)
			if err != nil || u.Host != r.Host {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
		}
		if !idPattern.MatchString(r.PathValue("rid")) {
			http.Error(w, "bad room id", http.StatusBadRequest)
			return
		}
		if needID && !idPattern.MatchString(r.PathValue("id")) {
			http.Error(w, "bad file id", http.StatusBadRequest)
			return
		}
		next(w, r)
	}
}

// reserve claims one file slot and size bytes for rid. Expired files do not
// count, whether or not a sweep has removed them yet.
func (s *Store) reserve(rid string, size int64) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	var used, roomUsed int64
	otherRooms, live, pending := 0, 0, 0
	for id, rf := range s.rooms {
		roomLive := 0
		var roomBytes int64
		for _, e := range rf.files {
			if now.Before(e.Expires) {
				roomLive++
				roomBytes += e.Size
			}
		}
		roomBytes += rf.pendingBytes
		used += roomBytes
		if id == rid {
			live, pending, roomUsed = roomLive, rf.pending, roomBytes
		} else if roomLive > 0 || rf.pending > 0 {
			otherRooms++
		}
	}
	if live+pending >= s.MaxFiles || roomUsed+size > s.MaxTotal ||
		used+size > s.MaxStorage || otherRooms+1 > s.MaxRooms {
		return http.StatusInsufficientStorage
	}
	rf := s.rooms[rid]
	if rf == nil {
		rf = &roomFiles{files: map[string]Entry{}}
		s.rooms[rid] = rf
	}
	rf.pending++
	rf.pendingBytes += size
	return 0
}

// release gives back a reservation; call with s.mu held.
func (s *Store) release(rid string, size int64) {
	if rf := s.rooms[rid]; rf != nil {
		rf.pending--
		rf.pendingBytes -= size
	}
}

func (s *Store) acquireUpload(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.uploads[key] >= s.MaxUploadsPerKey {
		return false
	}
	s.uploads[key]++
	return true
}

func (s *Store) releaseUpload(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.uploads[key] <= 1 {
		delete(s.uploads, key)
		return
	}
	s.uploads[key]--
}

// extendDeadline sets a transferWait deadline with set. Writers with no
// deadline support (test recorders) are left alone.
func extendDeadline(set func(time.Time) error) {
	_ = set(time.Now().Add(transferWait))
}

func (s *Store) upload(w http.ResponseWriter, r *http.Request) {
	rid := r.PathValue("rid")
	if s.Live == nil || !s.Live(rid) {
		http.Error(w, "no such room", http.StatusNotFound)
		return
	}
	meta := r.Header.Get("X-Meta")
	if meta == "" || len(meta) > maxMeta || !metaPattern.MatchString(meta) {
		http.Error(w, "bad X-Meta header", http.StatusBadRequest)
		return
	}
	if r.ContentLength < 0 {
		http.Error(w, "Content-Length required", http.StatusLengthRequired)
		return
	}
	if r.ContentLength > s.MaxBody {
		http.Error(w, "file too large", http.StatusRequestEntityTooLarge)
		return
	}
	if s.KeyOf != nil {
		key := s.KeyOf(r)
		if !s.acquireUpload(key) {
			http.Error(w, "too many uploads at once", http.StatusTooManyRequests)
			return
		}
		defer s.releaseUpload(key)
	}
	size := r.ContentLength
	if st := s.reserve(rid, size); st != 0 {
		http.Error(w, "storage is full", st)
		return
	}

	committed := false
	defer func() {
		if !committed {
			s.mu.Lock()
			s.release(rid, size)
			s.mu.Unlock()
		}
	}()

	// a bounded time for the body, instead of a server-wide read timeout that
	// would also kill WebSockets
	extendDeadline(http.NewResponseController(w).SetReadDeadline)

	id, err := newID()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	tmp, err := os.CreateTemp(s.dir, tmpPrefix)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename

	body := http.MaxBytesReader(w, r.Body, s.MaxBody)
	n, err := io.Copy(tmp, body)
	cerr := tmp.Close()
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig):
		http.Error(w, "file too large", http.StatusRequestEntityTooLarge)
		return
	case err != nil:
		http.Error(w, "upload failed", http.StatusBadRequest)
		return
	case cerr != nil:
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	// the room may have emptied during a slow upload. Live takes the hub lock,
	// so it must be called before s.mu, never under it.
	if !s.Live(rid) {
		http.Error(w, "no such room", http.StatusNotFound)
		return
	}
	e := Entry{ID: id, Meta: meta, Size: n}
	s.mu.Lock()
	rf := s.rooms[rid]
	if err := os.Rename(tmp.Name(), filepath.Join(s.dir, id)); err != nil {
		s.mu.Unlock()
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	e.Expires = s.now().Add(s.TTL)
	rf.files[id] = e
	s.release(rid, size)
	committed = true
	s.mu.Unlock()

	b, err := json.Marshal(e)
	if err != nil {
		// Entry holds only plain fields
		panic(err)
	}
	s.emit(rid, "file", string(b))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	resp, _ := json.Marshal(struct {
		ID      string    `json:"id"`
		Expires time.Time `json:"expires"`
	}{id, e.Expires})
	w.Write(resp)
}

func (s *Store) lookup(rid, id string) (Entry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rf := s.rooms[rid]
	if rf == nil {
		return Entry{}, false
	}
	e, ok := rf.files[id]
	if !ok || !s.now().Before(e.Expires) {
		return Entry{}, false
	}
	return e, true
}

func (s *Store) download(w http.ResponseWriter, r *http.Request) {
	e, ok := s.lookup(r.PathValue("rid"), r.PathValue("id"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(filepath.Join(s.dir, e.ID))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	extendDeadline(http.NewResponseController(w).SetWriteDeadline)
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Length", fmt.Sprint(e.Size))
	io.Copy(w, f)
}

func (s *Store) remove(w http.ResponseWriter, r *http.Request) {
	rid, id := r.PathValue("rid"), r.PathValue("id")
	s.mu.Lock()
	var rf *roomFiles
	ok := false
	if rf = s.rooms[rid]; rf != nil {
		_, ok = rf.files[id]
	}
	if !ok {
		s.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	if !s.removeBlob(id) {
		// keep the entry so a retry or the next sweep can finish the job
		s.mu.Unlock()
		http.Error(w, "could not delete the file, try again", http.StatusInternalServerError)
		return
	}
	delete(rf.files, id)
	s.mu.Unlock()
	s.emit(rid, "file-gone", id)
	w.WriteHeader(http.StatusNoContent)
}
