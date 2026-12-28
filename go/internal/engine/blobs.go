package engine

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const (
	defaultBlobSpillBytes     = 32 * 1024
	defaultToolOutputMaxBytes = 1 << 20
	defaultActiveImageWindow  = 4
	defaultMaxRehydrateBytes  = 2 << 20
	defaultRecentTextWindow   = 8
	blobPreviewBytes          = 512
)

// ErrInvalidBlobRef indicates a malformed, cross-tenant, or integrity-mismatched BlobRef.
var ErrInvalidBlobRef = errors.New("invalid blob reference")

// RehydrateOptions bounds lazy blob loading when building an active LLM request.
type RehydrateOptions struct {
	TenantID          string
	ActiveImageWindow int
	HasImageWindow    bool
	MaxRehydrateBytes int64
	RecentTextWindow  int
	UserTextOnly      bool
}

func safeKeySeg(v string) string {
	s := strings.TrimSpace(v)
	if s == "" {
		return "_"
	}
	return strings.ReplaceAll(s, "/", "_")
}

func shortSHA(shaHex string) string {
	if len(shaHex) <= 12 {
		return shaHex
	}
	return shaHex[:12]
}

func utf8Prefix(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	out := s[:maxBytes]
	for len(out) > 0 && !utf8.ValidString(out) {
		out = out[:len(out)-1]
	}
	return out
}

func isImageMediaType(mt string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(mt)), "image/")
}

func isTextLikeMediaType(mt string) bool {
	l := strings.ToLower(strings.TrimSpace(mt))
	return strings.HasPrefix(l, "text/") || l == "application/json" || strings.HasSuffix(l, "+json")
}

func isLowerHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func validateBlobRef(tenantID string, ref model.BlobRef) error {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return fmt.Errorf("%w: tenantID is required", ErrInvalidBlobRef)
	}
	wantTenant := safeKeySeg(tid)
	if wantTenant == "." || wantTenant == ".." {
		return fmt.Errorf("%w: invalid tenant segment", ErrInvalidBlobRef)
	}
	if ref.SizeBytes <= 0 {
		return fmt.Errorf("%w: sizeBytes must be > 0 (got %d)", ErrInvalidBlobRef, ref.SizeBytes)
	}
	if !isLowerHex64(ref.SHA256) {
		return fmt.Errorf("%w: invalid sha256 %q", ErrInvalidBlobRef, ref.SHA256)
	}
	prefix := "tenants/" + wantTenant + "/agents/"
	if !strings.HasPrefix(ref.Key, prefix) {
		return fmt.Errorf("%w: key %q outside tenant namespace", ErrInvalidBlobRef, ref.Key)
	}
	rest := strings.TrimPrefix(ref.Key, prefix)
	parts := strings.Split(rest, "/")
	if len(parts) != 3 {
		return fmt.Errorf("%w: malformed blob key %q", ErrInvalidBlobRef, ref.Key)
	}
	agentSeg, dirSeg, hashSeg := parts[0], parts[1], parts[2]
	if agentSeg == "" || agentSeg == "." || agentSeg == ".." || strings.TrimSpace(agentSeg) != agentSeg || strings.Contains(agentSeg, "\\") {
		return fmt.Errorf("%w: invalid agent segment in %q", ErrInvalidBlobRef, ref.Key)
	}
	if dirSeg != "blobs" || !isLowerHex64(hashSeg) || hashSeg != ref.SHA256 {
		return fmt.Errorf("%w: key %q does not match sha256 %q", ErrInvalidBlobRef, ref.Key, ref.SHA256)
	}
	return nil
}

// BlobKey returns the immutable content-addressed ObjectStore key for an offloaded payload.
func BlobKey(tenantID, agentID, shaHex string) string {
	return fmt.Sprintf("tenants/%s/agents/%s/blobs/%s", safeKeySeg(tenantID), safeKeySeg(agentID), shaHex)
}

// PutBlob writes payload data to an immutable content-addressed key in blobs and returns its BlobRef.
func PutBlob(ctx context.Context, blobs store.ObjectStore, tenantID, agentID, mediaType, filename string, data []byte, truncated bool) (model.BlobRef, error) {
	if blobs == nil {
		return model.BlobRef{}, fmt.Errorf("blob object store is required for PutBlob")
	}
	mt := strings.TrimSpace(mediaType)
	if mt == "" {
		mt = "application/octet-stream"
	}
	sum := sha256.Sum256(data)
	shaHex := hex.EncodeToString(sum[:])
	key := BlobKey(tenantID, agentID, shaHex)

	preview := ""
	if isTextLikeMediaType(mt) && len(data) > 0 {
		preview = utf8Prefix(string(data), blobPreviewBytes)
	}
	if _, err := blobs.PutIfNotExists(ctx, key, data, mt); err != nil && !errors.Is(err, store.ErrPreconditionFailed) {
		return model.BlobRef{}, fmt.Errorf("write blob %s: %w", key, err)
	}
	return model.BlobRef{
		Key:       key,
		SHA256:    shaHex,
		SizeBytes: int64(len(data)),
		MediaType: mt,
		Preview:   preview,
		Filename:  strings.TrimSpace(filename),
		Truncated: truncated,
	}, nil
}

// SpillTextIfLarge writes text exceeding spillThreshold to ObjectStore BEFORE returning a compact preview and BlobRef.
func SpillTextIfLarge(ctx context.Context, blobs store.ObjectStore, tenantID, agentID, text string, spillThreshold int, truncated bool) (string, *model.BlobRef, error) {
	if blobs == nil || spillThreshold <= 0 || len(text) <= spillThreshold {
		return text, nil, nil
	}
	ref, err := PutBlob(ctx, blobs, tenantID, agentID, "text/plain; charset=utf-8", "", []byte(text), truncated)
	if err != nil {
		return "", nil, err
	}
	return ref.Preview, &ref, nil
}

// SpillAttachment decodes and stores an inbound base64 or data-URL attachment immutably in ObjectStore.
func SpillAttachment(ctx context.Context, blobs store.ObjectStore, tenantID, agentID string, att model.RunAttachment, maxBytes int64) (model.BlobRef, error) {
	if blobs == nil {
		return model.BlobRef{}, fmt.Errorf("blob object store is not configured")
	}
	rawData := strings.TrimSpace(att.Data)
	if rawData == "" {
		return model.BlobRef{}, apierr.New("invalid_attachments", "Attachment data cannot be empty")
	}
	mt := strings.TrimSpace(att.MediaType)
	if mt == "" {
		mt = strings.TrimSpace(att.ContentType)
	}
	if strings.HasPrefix(strings.ToLower(rawData), "data:") {
		comma := strings.IndexByte(rawData, ',')
		if comma < 0 {
			return model.BlobRef{}, apierr.New("invalid_attachments", "Invalid data URL attachment")
		}
		meta := rawData[5:comma]
		semi := strings.Index(strings.ToLower(meta), ";base64")
		if semi < 0 {
			return model.BlobRef{}, apierr.New("invalid_attachments", "Data URL attachments must be base64 encoded")
		}
		if mt == "" {
			mt = strings.TrimSpace(meta[:semi])
		}
		rawData = strings.TrimSpace(rawData[comma+1:])
	}
	if mt == "" {
		if strings.EqualFold(strings.TrimSpace(att.Type), "image") {
			mt = "image/png"
		} else {
			mt = "application/octet-stream"
		}
	}
	rawData = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == ' ' || r == '\t' {
			return -1
		}
		return r
	}, rawData)
	decoded, err := base64.StdEncoding.DecodeString(rawData)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(rawData)
		if err != nil {
			return model.BlobRef{}, apierr.New("invalid_attachments", "Attachment data must be valid base64")
		}
	}
	if len(decoded) == 0 {
		return model.BlobRef{}, apierr.New("invalid_attachments", "Attachment payload cannot be empty")
	}
	if maxBytes > 0 && int64(len(decoded)) > maxBytes {
		return model.BlobRef{}, apierr.New("payload_too_large", fmt.Sprintf("Decoded attachment exceeds %d byte limit", maxBytes))
	}
	return PutBlob(ctx, blobs, tenantID, agentID, mt, att.Filename, decoded, false)
}

// CapToolOutput bounds raw tool/sandbox output in RAM before spilling to ObjectStore.
func CapToolOutput(text string, maxBytes int) (string, bool) {
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text, false
	}
	prefix := utf8Prefix(text, maxBytes)
	return prefix + fmt.Sprintf("\n[truncated: output exceeded %d byte limit]", maxBytes), true
}

func activeEntryWindow(entries []model.AgentEntry) (int64, *model.AgentEntry) {
	var resetSeq int64
	var latestCompaction *model.AgentEntry
	for i := range entries {
		e := &entries[i]
		if e.Kind == model.EntryReset && e.Seq > resetSeq {
			resetSeq = e.Seq
			latestCompaction = nil
		}
		if e.Kind == model.EntryCompaction && e.Seq > resetSeq {
			latestCompaction = e
		}
	}
	startAfterSeq := resetSeq
	if latestCompaction != nil {
		headSeq := latestCompaction.Seq
		if latestCompaction.HeadSeq != nil && *latestCompaction.HeadSeq > headSeq {
			headSeq = *latestCompaction.HeadSeq
		}
		if headSeq > startAfterSeq {
			startAfterSeq = headSeq
		}
	}
	return startAfterSeq, latestCompaction
}

func buildMessagesFromEntries(instructions string, entries []model.AgentEntry, resolve func(e model.AgentEntry) (string, []llm.ContentImage)) (string, []llm.Message) {
	startAfterSeq, latestCompaction := activeEntryWindow(entries)
	var msgs []llm.Message
	if latestCompaction != nil && strings.TrimSpace(latestCompaction.Content.Text) != "" {
		msgs = append(msgs, llm.Message{
			Role: "user",
			Text: "[Conversation summary prior to compaction]:\n" + latestCompaction.Content.Text,
		})
	}

	var pendingToolCalls []llm.ToolCall
	flushDanglingTools := func() {
		for _, tc := range pendingToolCalls {
			msgs = append(msgs, llm.Message{
				Role:       "tool",
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
				Text:       "[interrupted: no tool result recorded]",
				IsError:    true,
			})
		}
		pendingToolCalls = nil
	}

	for _, e := range entries {
		if e.Seq <= startAfterSeq {
			continue
		}
		if e.Kind == model.EntryCompaction || e.Kind == model.EntryReset {
			continue
		}
		text, imgs := resolve(e)
		switch e.Role {
		case "assistant":
			flushDanglingTools()
			var tcs []llm.ToolCall
			for _, tc := range e.Content.ToolCalls {
				tcs = append(tcs, llm.ToolCall{
					ID:            tc.ID,
					Name:          tc.Name,
					ArgumentsJSON: tc.ArgumentsJSON,
					Args:          tc.Args,
				})
				pendingToolCalls = append(pendingToolCalls, llm.ToolCall{
					ID:   tc.ID,
					Name: tc.Name,
				})
			}
			msgs = append(msgs, llm.Message{
				Role:      "assistant",
				Text:      text,
				ToolCalls: tcs,
			})
		case "tool":
			filtered := pendingToolCalls[:0]
			for _, pt := range pendingToolCalls {
				if pt.ID != e.Content.ToolCallID {
					filtered = append(filtered, pt)
				}
			}
			pendingToolCalls = filtered
			msgs = append(msgs, llm.Message{
				Role:       "tool",
				ToolCallID: e.Content.ToolCallID,
				ToolName:   e.Content.ToolName,
				Text:       text,
				Images:     imgs,
				IsError:    e.Content.IsError,
			})
		case "system":
			flushDanglingTools()
			msgs = append(msgs, llm.Message{
				Role: "user",
				Text: "[System notice]: " + text,
			})
		default:
			flushDanglingTools()
			msgs = append(msgs, llm.Message{
				Role:   "user",
				Text:   text,
				Images: imgs,
			})
		}
	}
	flushDanglingTools()

	return instructions, msgs
}

// BuildContextWithRehydration builds LLM messages from active entries while lazily loading
// only the most recent active image/text blobs within configured count and byte budgets.
func BuildContextWithRehydration(ctx context.Context, blobs store.ObjectStore, instructions string, entries []model.AgentEntry, opts RehydrateOptions) (string, []llm.Message, error) {
	imgWin := opts.ActiveImageWindow
	if !opts.HasImageWindow && imgWin == 0 {
		imgWin = defaultActiveImageWindow
	}
	if imgWin < 0 {
		imgWin = 0
	}
	maxBytes := opts.MaxRehydrateBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxRehydrateBytes
	}
	recentTextWin := opts.RecentTextWindow
	if recentTextWin <= 0 {
		recentTextWin = defaultRecentTextWindow
	}

	startAfterSeq, _ := activeEntryWindow(entries)
	fetchRefs := make(map[string]model.BlobRef)
	var bytesUsed int64
	imagesSelected := 0
	textsSelected := 0

	recordFetch := func(ref model.BlobRef) (bool, error) {
		if existing, ok := fetchRefs[ref.Key]; ok {
			if existing.SHA256 != ref.SHA256 || existing.SizeBytes != ref.SizeBytes {
				return false, fmt.Errorf("%w: conflicting blob ref metadata for %s", ErrInvalidBlobRef, ref.Key)
			}
			return false, nil
		}
		fetchRefs[ref.Key] = ref
		return true, nil
	}

	if blobs != nil {
		// Always rehydrate active Role=="user" TextRefs first so large prompts are protected
		// against tool outputs filling the rehydration budget.
		for _, e := range entries {
			if e.Seq <= startAfterSeq || e.Kind == model.EntryCompaction || e.Kind == model.EntryReset {
				continue
			}
			if e.Role != "user" || e.Content.TextRef == nil {
				continue
			}
			if err := validateBlobRef(opts.TenantID, *e.Content.TextRef); err != nil {
				return "", nil, err
			}
			added, err := recordFetch(*e.Content.TextRef)
			if err != nil {
				return "", nil, err
			}
			if added {
				bytesUsed += e.Content.TextRef.SizeBytes
			}
		}

		if !opts.UserTextOnly {
			for i := len(entries) - 1; i >= 0; i-- {
				e := entries[i]
				if e.Seq <= startAfterSeq || e.Kind == model.EntryCompaction || e.Kind == model.EntryReset {
					continue
				}
				for j := len(e.Content.Attachments) - 1; j >= 0; j-- {
					att := e.Content.Attachments[j]
					if err := validateBlobRef(opts.TenantID, att); err != nil {
						return "", nil, err
					}
					if !isImageMediaType(att.MediaType) || imagesSelected >= imgWin {
						continue
					}
					if bytesUsed+att.SizeBytes > maxBytes {
						continue
					}
					added, err := recordFetch(att)
					if err != nil {
						return "", nil, err
					}
					imagesSelected++
					if added {
						bytesUsed += att.SizeBytes
					}
				}
				if e.Content.TextRef != nil && e.Role != "user" {
					if err := validateBlobRef(opts.TenantID, *e.Content.TextRef); err != nil {
						return "", nil, err
					}
					if textsSelected >= recentTextWin {
						continue
					}
					if bytesUsed+e.Content.TextRef.SizeBytes > maxBytes {
						continue
					}
					added, err := recordFetch(*e.Content.TextRef)
					if err != nil {
						return "", nil, err
					}
					textsSelected++
					if added {
						bytesUsed += e.Content.TextRef.SizeBytes
					}
				}
			}
		}
	}

	fetched := make(map[string][]byte, len(fetchRefs))
	for key, ref := range fetchRefs {
		raw, _, err := blobs.Get(ctx, key)
		if err != nil {
			return "", nil, fmt.Errorf("rehydrate blob %s: %w", key, err)
		}
		actualSize := int64(len(raw))
		if actualSize <= 0 || actualSize != ref.SizeBytes {
			return "", nil, fmt.Errorf("%w: blob %s size mismatch: got %d want %d", ErrInvalidBlobRef, key, actualSize, ref.SizeBytes)
		}
		sum := sha256.Sum256(raw)
		if got := hex.EncodeToString(sum[:]); got != ref.SHA256 {
			return "", nil, fmt.Errorf("%w: blob %s sha256 mismatch: got %s want %s", ErrInvalidBlobRef, key, got, ref.SHA256)
		}
		fetched[key] = raw
	}

	sys, msgs := buildMessagesFromEntries(instructions, entries, func(e model.AgentEntry) (string, []llm.ContentImage) {
		text := e.Content.Text
		if e.Content.TextRef != nil {
			if raw, ok := fetched[e.Content.TextRef.Key]; ok {
				text = string(raw)
			} else {
				if text == "" {
					text = e.Content.TextRef.Preview
				}
				note := fmt.Sprintf("[offloaded output omitted: %dB sha256=%s]", e.Content.TextRef.SizeBytes, shortSHA(e.Content.TextRef.SHA256))
				if text == "" {
					text = note
				} else {
					text += "\n" + note
				}
			}
		}
		var imgs []llm.ContentImage
		for _, att := range e.Content.Attachments {
			if raw, ok := fetched[att.Key]; ok && isImageMediaType(att.MediaType) {
				imgs = append(imgs, llm.ContentImage{
					MediaType: att.MediaType,
					Data:      base64.StdEncoding.EncodeToString(raw),
					Filename:  att.Filename,
				})
			} else {
				label := att.Filename
				if label == "" {
					label = att.MediaType
				}
				note := fmt.Sprintf("[omitted attachment: %s (%s, %dB) sha256=%s]", label, att.MediaType, att.SizeBytes, shortSHA(att.SHA256))
				if text == "" {
					text = note
				} else {
					text += "\n" + note
				}
			}
		}
		return text, imgs
	})
	return sys, msgs, nil
}
