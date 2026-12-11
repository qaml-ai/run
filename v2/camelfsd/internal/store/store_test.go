package store

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
)

func TestHashObjectMatchesGitSha256(t *testing.T) {
	for _, tc := range []struct {
		kind ObjectKind
		data []byte
	}{
		{KindBlob, nil},
		{KindBlob, []byte("hello")},
		{KindTree, []byte(`[{"path":"a.txt"}]`)},
		{KindCommit, make([]byte, 4096)},
	} {
		sum := sha256.Sum256(append([]byte(fmt.Sprintf("%s %d\x00", tc.kind, len(tc.data))), tc.data...))
		want := hex.EncodeToString(sum[:])
		if got := HashObject(tc.kind, tc.data); got != want {
			t.Fatalf("HashObject(%s, len=%d) = %s, want %s", tc.kind, len(tc.data), got, want)
		}
	}
}

func BenchmarkHashObjectSmall(b *testing.B) {
	data := []byte("0123456789abcdef0123456789abcdef")
	b.ReportAllocs()
	for b.Loop() {
		_ = HashObject(KindBlob, data)
	}
}

func BenchmarkHashObject1MiB(b *testing.B) {
	data := bytes.Repeat([]byte("a"), 1<<20)
	b.SetBytes(int64(len(data)))
	b.ReportAllocs()
	for b.Loop() {
		_ = HashObject(KindBlob, data)
	}
}
