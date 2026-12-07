package main

import (
	"io"
	"path/filepath"
	"time"

	"bytes"
	"ferry/internal/files"
	"strings"
	"testing"
)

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

func TestBadSizeFlagsAreRefused(t *testing.T) {
	for _, args := range [][]string{{"-max-file", "0"}, {"-max-file", "x"}, {"-max-storage", "-1"}} {
		var out bytes.Buffer
		err := run(args, &out)
		if err == nil || !strings.Contains(err.Error(), args[0]) {
			t.Errorf("run(%v) = %v, want an error naming the flag", args, err)
		}
	}
}

const (
	chunkPlain    = 8 << 20
	chunkOverhead = 28
)

func sealedAllowance(plain int64) int64 {
	count := (plain + chunkPlain - 1) / chunkPlain
	return chunkOverhead * count
}

func TestDefaultMaxFileFitsTenGiBSealed(t *testing.T) {
	const tenGiB = 10 << 30
	if need := tenGiB + sealedAllowance(tenGiB); files.DefaultMaxFile < need {
		t.Errorf("DefaultMaxFile = %d, a sealed 10 GiB file needs %d", files.DefaultMaxFile, need)
	}
	if files.DefaultMaxFile > tenGiB+64<<20 {
		t.Errorf("DefaultMaxFile = %d, far above 10 GiB", files.DefaultMaxFile)
	}
}

func TestMaxFileFlagSetsTheStoreLimit(t *testing.T) {
	var out bytes.Buffer
	o, err := parseFlags([]string{"-max-file", "1G", "-max-storage", "2G"}, &out)
	if err != nil {
		t.Fatal(err)
	}
	st, err := files.New(filepath.Join(t.TempDir(), "d"), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	o.apply(st)
	const oneGiB = 1 << 30
	if st.MaxFile < oneGiB+sealedAllowance(oneGiB) || st.MaxFile > oneGiB+64<<20 {
		t.Errorf("MaxFile = %d, want 1 GiB plus the sealed overhead", st.MaxFile)
	}
	if st.MaxStorage != 2<<30 {
		t.Errorf("MaxStorage = %d, want 2 GiB", st.MaxStorage)
	}
}

func TestDefaultFlagsGiveTenGiBFiles(t *testing.T) {
	o, err := parseFlags(nil, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if o.fileCap != 10<<30 || o.storageCap != 50<<30 {
		t.Errorf("defaults = %d, %d, want 10 GiB and 50 GiB", o.fileCap, o.storageCap)
	}
	st, err := files.New(filepath.Join(t.TempDir(), "d"), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	o.apply(st)
	if st.MaxFile < 10<<30+sealedAllowance(10<<30) {
		t.Errorf("MaxFile = %d is too small for a sealed 10 GiB file", st.MaxFile)
	}
}
