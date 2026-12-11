package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestBoundedOutputKeepsSmallStreamsIntact(t *testing.T) {
	b := newBoundedOutput(16, 16)
	b.WriteString("hello\n")
	b.WriteString("world\n")
	if got := b.String(); got != "hello\nworld\n" {
		t.Fatalf("got %q", got)
	}
	if b.Truncated() {
		t.Fatal("small stream must not be truncated")
	}
	if b.Total() != 12 {
		t.Fatalf("total %d", b.Total())
	}
}

func TestBoundedOutputKeepsHeadAndTailWithMarker(t *testing.T) {
	b := newBoundedOutput(4, 4)
	// 26 bytes in uneven writes, crossing the head boundary and wrapping the tail ring several times.
	for _, chunk := range []string{"ab", "cdefg", "h", "ijklmnopqrstu", "vwxyz"} {
		b.WriteString(chunk)
	}
	got := b.String()
	if !strings.HasPrefix(got, "abcd") {
		t.Fatalf("head lost: %q", got)
	}
	if !strings.HasSuffix(got, "wxyz") {
		t.Fatalf("tail lost: %q", got)
	}
	if !strings.Contains(got, "[camelfs: output truncated, 18 bytes omitted]") {
		t.Fatalf("marker wrong: %q", got)
	}
	if !b.Truncated() || b.Total() != 26 {
		t.Fatalf("truncated=%v total=%d", b.Truncated(), b.Total())
	}
}

func TestBoundedOutputSingleWriteLargerThanTail(t *testing.T) {
	b := newBoundedOutput(2, 3)
	b.WriteString("0123456789")
	got := b.String()
	if !strings.HasPrefix(got, "01") || !strings.HasSuffix(got, "789") {
		t.Fatalf("got %q", got)
	}
	if !strings.Contains(got, "5 bytes omitted") {
		t.Fatalf("got %q", got)
	}
	// Memory stays at head+tail no matter how much is written.
	for i := 0; i < 1000; i++ {
		b.WriteString("more output that is dropped on the floor\n")
	}
	if len(b.head) != 2 || len(b.tail) != 3 {
		t.Fatalf("buffers grew: head=%d tail=%d", len(b.head), len(b.tail))
	}
	if !strings.HasSuffix(b.String(), "or\n") {
		t.Fatalf("tail not the newest bytes: %q", b.String())
	}
}

func TestBoundedOutputExactlyHeadNoMarker(t *testing.T) {
	b := newBoundedOutput(5, 5)
	b.WriteString("12345")
	if got := b.String(); got != "12345" || b.Truncated() {
		t.Fatalf("got %q truncated=%v", got, b.Truncated())
	}
	b.WriteString("678")
	if got := b.String(); got != "12345678" || b.Truncated() {
		t.Fatalf("head+partial tail must be verbatim: %q truncated=%v", got, b.Truncated())
	}
}

func TestBoundedOutputWrapAroundPartialToFull(t *testing.T) {
	b := newBoundedOutput(4, 6)
	// Fill head (4) + 3 bytes of tail, then write 5 bytes (wraps tail partial -> full + 2 omitted), then write 5 more bytes.
	b.WriteString("ABCDxyz")
	b.WriteString("12345")
	b.WriteString("67890")
	got := b.String()
	want := "ABCD\n[camelfs: output truncated, 7 bytes omitted]\n567890"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func BenchmarkBoundedOutputWrite(b *testing.B) {
	chunk := bytes.Repeat([]byte("x"), execLineBufBytes)
	b.SetBytes(int64(len(chunk) * 32))
	b.ReportAllocs()
	for b.Loop() {
		bo := newBoundedOutput(execHeadBytes, execTailBytes)
		for range 32 {
			_, _ = bo.Write(chunk)
		}
	}
}
