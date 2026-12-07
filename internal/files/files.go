// Package files stores uploaded ciphertext blobs on disk. The server never
// sees file contents or names: the browser encrypts both with the room key.
package files

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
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
	// DefaultMaxFile is 10 GiB of plaintext plus room for the per-chunk
	// overhead of the sealed format.
	DefaultMaxFile  = 10<<30 + 1<<20
	DefaultMaxFiles = 20
	DefaultMaxTotal = 20 << 30
	// DefaultMaxStorage and DefaultMaxRooms bound the whole store.
	DefaultMaxStorage = 50 << 30
	DefaultMaxRooms   = 1000
	DefaultTTL        = 24 * time.Hour
	// DefaultMaxUploadsPerKey bounds uploads in flight per client key, so
	// slow bodies from one network cannot use up the global caps.
	DefaultMaxUploadsPerKey = 4
	// DefaultMaxBodiesPerKey bounds chunk bodies in flight per client key.
	DefaultMaxBodiesPerKey = 8
	DefaultUploadIdle      = time.Hour
	// DefaultUploadMaxAge is the hard lifetime of an upload session, however
	// active it is.
	DefaultUploadMaxAge = 12 * time.Hour
	// DefaultMaxReservedPerKey bounds the bytes one network may hold in open
	// sessions.
	DefaultMaxReservedPerKey = 20 << 30
	// DefaultMaxBodies bounds chunk bodies being received across all keys.
	DefaultMaxBodies = 16
	// DefaultChunkTimeout is the hard deadline for receiving one chunk.
	DefaultChunkTimeout = 5 * time.Minute
	// DefaultMaxSessions bounds open upload sessions on the whole server.
	DefaultMaxSessions = 200
	maxMeta            = 2048
	tmpPrefix          = ".tmp-"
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
	// MaxFile caps one file's ciphertext size.
	MaxFile  int64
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

	// MaxUploadsPerKey caps open upload sessions per client key,
	// MaxBodiesPerKey the chunk bodies being received per key.
	MaxUploadsPerKey int
	MaxBodiesPerKey  int

	// UploadIdle is how long a session may sit without a chunk before Sweep
	// drops it.
	UploadIdle time.Duration

	// UploadMaxAge is the hard lifetime of a session from its creation.
	UploadMaxAge time.Duration

	// MaxReservedPerKey caps the bytes held by open sessions of one client
	// key, MaxBodies the chunk bodies received at once on the whole server,
	// MaxSessions the open sessions on the whole server.
	MaxReservedPerKey int64
	MaxBodies         int
	MaxSessions       int

	// ChunkTimeout is the hard deadline for receiving one chunk body, on top
	// of the idle deadline.
	ChunkTimeout time.Duration

	// OnEvent is called after a change, with typ "file" (data is the Entry
	// as JSON) or "file-gone" (data is the id). Set it before serving.
	OnEvent func(rid, typ, data string)

	dir string
	now func() time.Time

	// freeSpace reports free bytes on the data dir; tests replace it.
	freeSpace func(dir string) (int64, error)
	// rename moves a finished upload into place; tests replace it.
	rename func(from, to string) error
	// minSize is the least size of a session; tests lower it to use tiny files.
	minSize int64

	mu        sync.Mutex
	rooms     map[string]*roomFiles
	uploads   map[string]int   // client key -> open upload sessions
	bodies    map[string]int   // client key -> chunk bodies being read
	reserved  map[string]int64 // client key -> bytes held by open sessions
	bodiesAll int              // chunk bodies being read, all keys
	openCount int              // sessions open or being created
	sessions  map[string]*session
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
		MaxFile:           DefaultMaxFile,
		MaxFiles:          DefaultMaxFiles,
		MaxTotal:          DefaultMaxTotal,
		TTL:               DefaultTTL,
		MaxStorage:        DefaultMaxStorage,
		MaxRooms:          DefaultMaxRooms,
		MaxUploadsPerKey:  DefaultMaxUploadsPerKey,
		MaxBodiesPerKey:   DefaultMaxBodiesPerKey,
		UploadIdle:        DefaultUploadIdle,
		UploadMaxAge:      DefaultUploadMaxAge,
		MaxReservedPerKey: DefaultMaxReservedPerKey,
		MaxBodies:         DefaultMaxBodies,
		MaxSessions:       DefaultMaxSessions,
		ChunkTimeout:      DefaultChunkTimeout,
		freeSpace:         freeSpace,
		rename:            os.Rename,
		minSize:           chunkOverhead,
		dir:               dir,
		now:               now,
		rooms:             map[string]*roomFiles{},
		uploads:           map[string]int{},
		bodies:            map[string]int{},
		reserved:          map[string]int64{},
		sessions:          map[string]*session{},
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
	var idle []*session
	for uid, sess := range s.sessions {
		if now.Sub(time.Unix(0, sess.last.Load())) >= s.UploadIdle || now.Sub(sess.created) >= s.UploadMaxAge {
			idle = append(idle, sess)
			s.claimLocked(uid, sess)
		}
	}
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
	for _, sess := range idle {
		sess.discard()
	}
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
	mux.HandleFunc("POST /api/rooms/{rid}/uploads", s.guard(s.createUpload))
	mux.HandleFunc("PUT /api/rooms/{rid}/uploads/{uid}/chunks/{n}", s.guard(s.putChunk))
	mux.HandleFunc("GET /api/rooms/{rid}/uploads/{uid}", s.guard(s.haveChunks))
	mux.HandleFunc("POST /api/rooms/{rid}/uploads/{uid}/done", s.guard(s.finishUpload))
	mux.HandleFunc("DELETE /api/rooms/{rid}/uploads/{uid}", s.guard(s.cancelUpload))
	mux.HandleFunc("GET /api/rooms/{rid}/files/{id}", s.guard(s.download))
	mux.HandleFunc("DELETE /api/rooms/{rid}/files/{id}", s.guard(s.remove))
	return mux
}

// guard checks the Origin and the path values before any handler runs, so
// nothing reaches the file system with unvalidated input.
func (s *Store) guard(next http.HandlerFunc) http.HandlerFunc {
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
		for _, name := range []string{"id", "uid"} {
			if v := r.PathValue(name); v != "" && !idPattern.MatchString(v) {
				http.Error(w, "bad id", http.StatusBadRequest)
				return
			}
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
	var used, roomUsed, reserved int64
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
		reserved += rf.pendingBytes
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
	free, err := s.freeSpace(s.dir)
	if err != nil {
		return http.StatusInternalServerError
	}
	if free-reserved < size+diskMargin {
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

func acquire(m map[string]int, key string, limit int) bool {
	if m[key] >= limit {
		return false
	}
	m[key]++
	return true
}

func drop(m map[string]int, key string) {
	if m[key] <= 1 {
		delete(m, key)
		return
	}
	m[key]--
}

// acquireBody takes a slot for one chunk body: one of MaxBodies on the whole
// server and, when the request has a client key, one of that key's.
func (s *Store) acquireBody(key string, hasKey bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bodiesAll >= s.MaxBodies {
		return false
	}
	if hasKey && !acquire(s.bodies, key, s.MaxBodiesPerKey) {
		return false
	}
	s.bodiesAll++
	return true
}

func (s *Store) releaseBody(key string, hasKey bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bodiesAll--
	if hasKey {
		drop(s.bodies, key)
	}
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
	// one range per request: a multipart reply would break chunk slicing
	if strings.Contains(r.Header.Get("Range"), ",") {
		http.Error(w, "one range at a time", http.StatusRequestedRangeNotSatisfiable)
		return
	}
	f, err := os.Open(filepath.Join(s.dir, e.ID))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	http.ServeContent(newIdleWriter(w), r, "", time.Time{}, f)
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
