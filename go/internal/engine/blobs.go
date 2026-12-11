package engine

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"regexp"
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

var inlineDataURLRe = regexp.MustCompile(`data:((?:image|application)/[a-zA-Z0-9.+_-]+);base64,([A-Za-z0-9+/=]{16,})`)

// RehydrateOptions bounds lazy blob loading when building an active LLM request.
type RehydrateOptions struct {
	ActiveImageWindow int
	HasImageWindow    bool
	MaxRehydrateBytes int64
	RecentTextWindow  int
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
	if _, err := blobs.PutIfNotExists(ctx, key, data, mt); err != nil && err != store.ErrPreconditionFailed {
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

// SpillInlineDataURLs extracts inline data:(image|application)/...;base64,... URLs into immutable blobs.
func SpillInlineDataURLs(ctx context.Context, blobs store.ObjectStore, tenantID, agentID, text string, maxBytes int64) (string, []model.BlobRef, error) {
	if blobs == nil || !strings.Contains(text, "data:") {
		return text, nil, nil
	}
	matches := inlineDataURLRe.FindAllStringSubmatchIndex(text, -1)
	if len(matches) == 0 {
		return text, nil, nil
	}
	var out strings.Builder
	var refs []model.BlobRef
	last := 0
	for _, m := range matches {
		fullStart, fullEnd := m[0], m[1]
		mt := text[m[2]:m[3]]
		b64 := text[m[4]:m[5]]
		decoded, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			decoded, err = base64.RawStdEncoding.DecodeString(b64)
		}
		if err != nil || len(decoded) == 0 {
			continue
		}
		if maxBytes > 0 && int64(len(decoded)) > maxBytes {
			continue
		}
		ref, pErr := PutBlob(ctx, blobs, tenantID, agentID, mt, "", decoded, false)
		if pErr != nil {
			return "", nil, pErr
		}
		out.WriteString(text[last:fullStart])
		out.WriteString(fmt.Sprintf("[attachment:%s %s %dB]", shortSHA(ref.SHA256), ref.MediaType, ref.SizeBytes))
		last = fullEnd
		refs = append(refs, ref)
	}
	if last == 0 {
		return text, nil, nil
	}
	out.WriteString(text[last:])
	return out.String(), refs, nil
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
	fetchKey := make(map[string]bool)
	var bytesUsed int64
	imagesSelected := 0
	textsSelected := 0

	if blobs != nil {
		for i := len(entries) - 1; i >= 0; i-- {
			e := entries[i]
			if e.Seq <= startAfterSeq {
				continue
			}
			if e.Kind == model.EntryCompaction || e.Kind == model.EntryReset {
				continue
			}
			for j := len(e.Content.Attachments) - 1; j >= 0; j-- {
				att := e.Content.Attachments[j]
				if !isImageMediaType(att.MediaType) || imagesSelected >= imgWin {
					continue
				}
				if att.SizeBytes > 0 && bytesUsed+att.SizeBytes > maxBytes {
					continue
				}
				fetchKey[att.Key] = true
				imagesSelected++
				bytesUsed += max(0, att.SizeBytes)
			}
			if e.Content.TextRef != nil && textsSelected < recentTextWin {
				sz := e.Content.TextRef.SizeBytes
				if sz <= 0 || bytesUsed+sz <= maxBytes {
					fetchKey[e.Content.TextRef.Key] = true
					textsSelected++
					bytesUsed += max(0, sz)
				}
			}
		}
	}

	fetched := make(map[string][]byte, len(fetchKey))
	for key := range fetchKey {
		raw, _, err := blobs.Get(ctx, key)
		if err != nil {
			return "", nil, fmt.Errorf("rehydrate blob %s: %w", key, err)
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
