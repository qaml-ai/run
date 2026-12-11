package main

import (
	"bufio"
	"bytes"
	"fmt"
	"strconv"
	"strings"
)

// Per-stream cap on captured exec output. One stream keeps its first execHeadBytes and its last
// execTailBytes; whatever falls between is replaced by a marker that names the omitted byte count.
// The bound is what keeps `cat big.log` from carrying an unbounded body into the Worker, the
// lineage DO's exec_receipts row and the model context.
const (
	execHeadBytes    = 512 * 1024
	execTailBytes    = 512 * 1024
	execLineBufBytes = 64 * 1024
)

// boundedOutput collects a stream while holding at most head+tail bytes of it in memory.
type boundedOutput struct {
	head      []byte
	tail      []byte // ring buffer, valid once tailFull or tailLen > 0
	tailStart int
	tailLen   int
	headMax   int
	tailMax   int
	total     int64
	omitted   int64
}

func newBoundedOutput(headMax, tailMax int) *boundedOutput {
	return &boundedOutput{headMax: headMax, tailMax: tailMax}
}

func (b *boundedOutput) Write(p []byte) (int, error) {
	n := len(p)
	b.total += int64(n)
	if room := b.headMax - len(b.head); room > 0 {
		take := room
		if take > len(p) {
			take = len(p)
		}
		b.head = append(b.head, p[:take]...)
		p = p[take:]
	}
	if len(p) == 0 {
		return n, nil
	}
	if b.tailMax <= 0 {
		b.omitted += int64(len(p))
		return n, nil
	}
	if b.tail == nil {
		b.tail = make([]byte, b.tailMax)
	}
	if len(p) >= b.tailMax {
		// Everything before the last tailMax bytes of p is gone, as is whatever was in the ring.
		b.omitted += int64(b.tailLen) + int64(len(p)-b.tailMax)
		copy(b.tail, p[len(p)-b.tailMax:])
		b.tailStart = 0
		b.tailLen = b.tailMax
		return n, nil
	}
	if space := b.tailMax - b.tailLen; space > 0 {
		fill := min(space, len(p))
		writePos := (b.tailStart + b.tailLen) % b.tailMax
		first := min(fill, b.tailMax-writePos)
		copy(b.tail[writePos:], p[:first])
		if fill > first {
			copy(b.tail, p[first:fill])
		}
		b.tailLen += fill
		p = p[fill:]
	}
	if len(p) > 0 {
		first := min(len(p), b.tailMax-b.tailStart)
		copy(b.tail[b.tailStart:], p[:first])
		if len(p) > first {
			copy(b.tail, p[first:])
		}
		b.tailStart = (b.tailStart + len(p)) % b.tailMax
		b.omitted += int64(len(p))
	}
	return n, nil
}

func (b *boundedOutput) WriteString(s string) (int, error) {
	return b.Write([]byte(s))
}

// Truncated reports whether any byte was dropped.
func (b *boundedOutput) Truncated() bool { return b.omitted > 0 }

// Total is the number of bytes the stream produced, dropped ones included.
func (b *boundedOutput) Total() int64 { return b.total }

// String renders head, a marker for the omitted middle (when any), then the tail.
func (b *boundedOutput) String() string {
	if b.tailLen == 0 {
		return string(b.head)
	}
	out := make([]byte, 0, len(b.head)+b.tailLen+96)
	out = append(out, b.head...)
	if b.omitted > 0 {
		out = append(out, truncationMarker(b.omitted)...)
	}
	if b.tailStart+b.tailLen <= b.tailMax {
		out = append(out, b.tail[b.tailStart:b.tailStart+b.tailLen]...)
	} else {
		out = append(out, b.tail[b.tailStart:]...)
		out = append(out, b.tail[:(b.tailStart+b.tailLen)%b.tailMax]...)
	}
	return string(out)
}

// truncationMarker is the text that stands in for the omitted middle of a stream. The Worker
// recognises the same shape when it has to bound output from an older daemon itself.
func truncationMarker(omitted int64) string {
	return fmt.Sprintf("\n[camelfs: output truncated, %d bytes omitted]\n", omitted)
}

type streamReadResult struct {
	text      string
	truncated bool
	bytes     int64
	exitCode  int
	cwd       string
	err       error
}

// readStreamUntilSentinel reads from r in fixed-size slices (at most the bufio.Reader buffer size
// in memory at once) into a boundedOutput, so even a multi-gigabyte line with no newline cannot
// grow daemon memory. It holds back the trailing '\n' of the line preceding the sentinel because
// the shell trailer always emits a synthetic '\n' before printing the sentinel.
func readStreamUntilSentinel(r *bufio.Reader, headMax, tailMax int, match func(line []byte) (bool, int, string)) streamReadResult {
	buf := newBoundedOutput(headMax, tailMax)
	inOverflowLine := false
	pendingNL := false

	flushPendingNL := func() {
		if pendingNL {
			_, _ = buf.Write([]byte{'\n'})
			pendingNL = false
		}
	}

	for {
		chunk, err := r.ReadSlice('\n')
		if err == bufio.ErrBufferFull {
			flushPendingNL()
			_, _ = buf.Write(chunk)
			inOverflowLine = true
			continue
		}
		if err != nil {
			flushPendingNL()
			if len(chunk) > 0 {
				_, _ = buf.Write(chunk)
			}
			return streamReadResult{
				text:      buf.String(),
				truncated: buf.Truncated(),
				bytes:     buf.Total(),
				err:       err,
			}
		}
		if inOverflowLine {
			// End of an oversized line (> buffer size); cannot be a sentinel line.
			flushPendingNL()
			if len(chunk) > 0 && chunk[len(chunk)-1] == '\n' {
				if len(chunk) > 1 {
					_, _ = buf.Write(chunk[:len(chunk)-1])
				}
				pendingNL = true
			} else if len(chunk) > 0 {
				_, _ = buf.Write(chunk)
			}
			inOverflowLine = false
			continue
		}
		if matched, rc, cwdOut := match(chunk); matched {
			// Do not flush pendingNL: it is the synthetic newline emitted before the sentinel.
			return streamReadResult{
				text:      buf.String(),
				truncated: buf.Truncated(),
				bytes:     buf.Total(),
				exitCode:  rc,
				cwd:       cwdOut,
			}
		}
		flushPendingNL()
		if len(chunk) > 0 && chunk[len(chunk)-1] == '\n' {
			if len(chunk) > 1 {
				_, _ = buf.Write(chunk[:len(chunk)-1])
			}
			pendingNL = true
		} else if len(chunk) > 0 {
			_, _ = buf.Write(chunk)
		}
	}
}

func readStdoutUntilSentinel(r *bufio.Reader, sentinel, defaultCwd string, headMax, tailMax int) streamReadResult {
	prefix := []byte(sentinel + ":")
	return readStreamUntilSentinel(r, headMax, tailMax, func(line []byte) (bool, int, string) {
		if !bytes.HasPrefix(line, prefix) {
			return false, 0, ""
		}
		rest := strings.TrimSpace(string(line[len(prefix):]))
		parts := strings.SplitN(rest, ":", 2)
		rc := 0
		cwdOut := defaultCwd
		if len(parts) >= 1 {
			rc, _ = strconv.Atoi(parts[0])
		}
		if len(parts) == 2 {
			cwdOut = parts[1]
		}
		return true, rc, cwdOut
	})
}

func readStderrUntilSentinel(r *bufio.Reader, sentinel string, headMax, tailMax int) streamReadResult {
	sentinelBytes := []byte(sentinel)
	return readStreamUntilSentinel(r, headMax, tailMax, func(line []byte) (bool, int, string) {
		if bytes.Equal(bytes.TrimSpace(line), sentinelBytes) {
			return true, 0, ""
		}
		return false, 0, ""
	})
}
