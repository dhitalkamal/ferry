package hub

import "time"

const (
	bucketBurst = 60
	bucketRate  = 20 // tokens per second
)

// dataCaps is the largest Data accepted for the local P2P message types.
var dataCaps = map[string]int{
	"rtc":        16 * 1024,
	"local-file": 4 * 1024,
	"local-gone": 512,
}

// bucket is a token bucket. Only the owning client's read loop uses it, so
// it needs no lock.
type bucket struct {
	tokens float64
	last   time.Time
}

func newBucket(now time.Time) *bucket {
	return &bucket{tokens: bucketBurst, last: now}
}

// allow takes one token, refilling by elapsed time first.
func (b *bucket) allow(now time.Time) bool {
	if d := now.Sub(b.last); d > 0 {
		b.tokens += d.Seconds() * bucketRate
		if b.tokens > bucketBurst {
			b.tokens = bucketBurst
		}
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
