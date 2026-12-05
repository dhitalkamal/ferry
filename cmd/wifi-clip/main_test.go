package main

import "testing"

func TestParseSize(t *testing.T) {
	good := map[string]int64{"1": 1, "512M": 512 << 20, "2G": 2 << 30, "4k": 4 << 10, "2GB": 2 << 30}
	for in, want := range good {
		if got, err := parseSize(in); err != nil || got != want {
			t.Errorf("parseSize(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	for _, in := range []string{"", "0", "-1", "G", "12X", "1.5G"} {
		if _, err := parseSize(in); err == nil {
			t.Errorf("parseSize(%q) = nil error, want error", in)
		}
	}
}
