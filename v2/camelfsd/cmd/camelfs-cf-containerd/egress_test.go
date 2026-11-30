package main

import (
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestNetworkTransmitBytes(t *testing.T) {
	raw := "Inter-| Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n lo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0\n eth0: 123 0 0 0 0 0 0 0 456 0 0 0 0 0 0 0\n eth1: 1 0 0 0 0 0 0 0 7 0 0 0 0 0 0 0\n"
	got, err := networkTransmitBytes(raw)
	if err != nil || got != 463 {
		t.Fatalf("got %d, %v; want 463", got, err)
	}
	for _, invalid := range []string{"", "lo: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0", "eth0: 1", "eth0: 0 0 0 0 0 0 0 0 bad 0 0 0 0 0 0 0"} {
		if _, err := networkTransmitBytes(invalid); err == nil {
			t.Fatalf("invalid stats accepted: %q", invalid)
		}
	}
}

func TestControlResponsesAreSubtracted(t *testing.T) {
	var count atomic.Uint64
	writer := &countingResponseWriter{ResponseWriter: httptest.NewRecorder(), count: &count}
	if _, err := writer.Write([]byte("control payload")); err != nil {
		t.Fatal(err)
	}
	writer.Flush()
	if count.Load() != 15 {
		t.Fatalf("count=%d", count.Load())
	}
}
