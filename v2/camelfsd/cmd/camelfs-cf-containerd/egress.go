package main

import (
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
)

// Each production container holds one VM and has its own network namespace.
// Exclude loopback and the daemon's control-plane response payloads. The result
// includes TCP framing/ACKs, so detection requires a sustained large threshold.
func networkTransmitBytes(raw string) (uint64, error) {
	var total uint64
	var interfaces int
	for _, line := range strings.Split(raw, "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(name) == "lo" {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) < 16 {
			return 0, fmt.Errorf("incomplete network statistics")
		}
		n, err := strconv.ParseUint(fields[8], 10, 64)
		if err != nil {
			return 0, err
		}
		total += n
		interfaces++
	}
	if interfaces == 0 {
		return 0, fmt.Errorf("network statistics unavailable")
	}
	return total, nil
}

func (d *daemonServer) egressBytes() (uint64, error) {
	raw, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return 0, err
	}
	total, err := networkTransmitBytes(string(raw))
	if err != nil {
		return 0, err
	}
	control := d.controlResponseBytes.Load()
	if control >= total {
		return 0, nil
	}
	return total - control, nil
}

type countingResponseWriter struct {
	http.ResponseWriter
	count *atomic.Uint64
}

func (w *countingResponseWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.count.Add(uint64(n))
	return n, err
}

func (w *countingResponseWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
