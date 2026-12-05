// Package web holds the static page so the binary needs no files on disk.
package web

import "embed"

//go:embed static
var Static embed.FS
