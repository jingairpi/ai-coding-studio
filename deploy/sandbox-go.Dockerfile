# syntax=docker/dockerfile:1.7
# Optional pre-warmed Go sandbox image for faster ephemeral Go test execution (<1s vs ~6s cold compile).
# Pre-compiles Go standard library and testing packages into a world-readable /opt/gocache directory
# copied into writable /work/.gocache at sandbox startup (compatible with readOnlyRootFilesystem: true).
#
# Build:
#   docker build -f deploy/sandbox-go.Dockerfile -t ghcr.io/jingairpi/ai-coding-studio-sandbox-go:1.23-alpine .
# Use:
#   Set SANDBOX_IMAGE_GO=ghcr.io/jingairpi/ai-coding-studio-sandbox-go:1.23-alpine (or @sha256:<digest>)
FROM golang:1.23-alpine@sha256:383395b794dffa5b53012a212365d40c8e37109a626ca30d6151c8348d380b5f

RUN mkdir -p /opt/gocache /tmp/warm && \
    printf 'module warm\n\ngo 1.23\n' > /tmp/warm/go.mod && \
    printf 'package warm\nimport (\n\t"encoding/json"\n\t"fmt"\n\t"math"\n\t"sort"\n\t"strings"\n\t"sync"\n\t"testing"\n\t"time"\n)\nvar _ = []any{json.Marshal, fmt.Sprintf, math.Max, sort.Ints, strings.TrimSpace, sync.Mutex{}, time.Now}\nfunc TestWarm(t *testing.T) {}\n' > /tmp/warm/warm_test.go && \
    cd /tmp/warm && \
    CGO_ENABLED=0 GOMAXPROCS=2 GOCACHE=/opt/gocache go test -vet=off ./... && \
    rm -rf /tmp/warm && \
    chmod -R a+rX /opt/gocache
