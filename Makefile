.PHONY: fmt vet test build web run

fmt:
	@test -z "$$(gofmt -l .)" || (gofmt -l .; echo "gofmt: files above need formatting"; exit 1)

vet:
	go vet ./...

test:
	go test -race ./...

build:
	go build -o bin/wifi-clip ./cmd/wifi-clip

web:
	npm run build:web

run: build
	./bin/wifi-clip
