package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

// Ranged reads (cfcontainer/ranged.go) over the Worker's blob gateway: GET /objects/<hash>/chunks is the blob's chunk
// index (404: none, or a Worker from before indexes), and GET /objects/<hash> with `Range: bytes=a-b` is 206 with
// those bytes. Nothing here is trusted: cfcontainer checks the index against the tree and every range against it.

const chunkIndexMaxBytes = 256 << 10

func validHash(hash string) bool {
	if len(hash) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		c := hash[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (f *httpBlobFetcher) FetchChunkIndex(ctx context.Context, hash string) (*cfcontainer.ChunkIndex, error) {
	if !validHash(hash) {
		return nil, fmt.Errorf("invalid blob hash")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, blobBaseURL+"/"+hash+"/chunks", nil)
	if err != nil {
		return nil, err
	}
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, cfcontainer.ErrNoChunkIndex
	}
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("chunk index %s HTTP %d: %s", hash, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, chunkIndexMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > chunkIndexMaxBytes {
		return nil, fmt.Errorf("chunk index %s: larger than %d bytes", hash, chunkIndexMaxBytes)
	}
	var idx cfcontainer.ChunkIndex
	if err := json.Unmarshal(body, &idx); err != nil {
		return nil, fmt.Errorf("chunk index %s: %w", hash, err)
	}
	return &idx, nil
}

func (f *httpBlobFetcher) FetchRange(ctx context.Context, hash string, off, length int64) ([]byte, error) {
	if !validHash(hash) {
		return nil, fmt.Errorf("invalid blob hash")
	}
	if off < 0 || length < 1 {
		return nil, fmt.Errorf("invalid range")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, blobBaseURL+"/"+hash, nil)
	if err != nil {
		return nil, err
	}
	last := off + length - 1
	req.Header.Set("Range", "bytes="+strconv.FormatInt(off, 10)+"-"+strconv.FormatInt(last, 10))
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("blob range %s HTTP %d: %s", hash, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	if cr := resp.Header.Get("Content-Range"); !strings.HasPrefix(cr, fmt.Sprintf("bytes %d-%d/", off, last)) {
		return nil, fmt.Errorf("blob range %s: Content-Range %q does not answer bytes %d-%d", hash, cr, off, last)
	}
	data := make([]byte, length)
	if _, err := io.ReadFull(resp.Body, data); err != nil {
		return nil, fmt.Errorf("blob range %s: %w", hash, err)
	}
	return data, nil
}
