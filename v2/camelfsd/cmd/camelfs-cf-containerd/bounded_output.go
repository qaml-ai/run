package main

import "fmt"

// Per-stream cap on captured exec output. One stream keeps its first execHeadBytes and its last
// execTailBytes; whatever falls between is replaced by a marker that names the omitted byte count.
// The bound is what keeps `cat big.log` from carrying an unbounded body into the Worker, the
// lineage DO's exec_receipts row and the model context.
const (
	execHeadBytes = 512 * 1024
	execTailBytes = 512 * 1024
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
	for _, c := range p {
		if b.tailLen == b.tailMax {
			b.tail[b.tailStart] = c
			b.tailStart = (b.tailStart + 1) % b.tailMax
			b.omitted++
		} else {
			b.tail[(b.tailStart+b.tailLen)%b.tailMax] = c
			b.tailLen++
		}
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
		out = append(out, []byte(truncationMarker(b.omitted))...)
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
