.PHONY: fmt vet test test-web build web run

fmt:
	@test -z "$$(gofmt -l .)" || (gofmt -l .; echo "gofmt: files above need formatting"; exit 1)

vet:
	go vet ./...

test:
	go test -race ./...

test-web:
	npm run test:web

build:
	go build -o bin/ferry ./cmd/ferry

web:
	npm run build:web

run: build
	./bin/ferry
