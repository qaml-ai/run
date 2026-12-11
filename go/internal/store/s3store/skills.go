package s3store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"sort"
	"strings"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const (
	skillMaxBytes = 512 * 1024
	skillMaxFiles = 50
)

var (
	skillSlugRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9/_-]{0,127}$`)
	skillFileSegRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

type skillsIndexDoc struct {
	Skills map[string]model.SkillSummary `json:"skills"`
}

func skillIndexKey(tenantID string) string {
	return "tenants/" + tenantID + "/skills_index.json"
}

func skillObjKey(tenantID, slug string) string {
	return "tenants/" + tenantID + "/skills/" + hashHex(slug) + ".json"
}

// ValidateSkillSlug validates a tenant skill slug matching v2/worker/src/skills.ts.
func ValidateSkillSlug(raw string) (string, error) {
	slug := strings.TrimSpace(raw)
	if slug == "" || !skillSlugRe.MatchString(slug) ||
		strings.HasPrefix(slug, "/") || strings.HasSuffix(slug, "/") ||
		strings.Contains(slug, "//") || strings.Contains(slug, "..") {
		return "", apierr.New("invalid_skill_slug", "Invalid skill slug '"+raw+"'")
	}
	return slug, nil
}

// ValidateSkillFilePath validates a reference file path within a skill bundle.
func ValidateSkillFilePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 256 || strings.HasPrefix(trimmed, "/") || strings.HasSuffix(trimmed, "/") || strings.Contains(trimmed, "\\") {
		return "", apierr.New("invalid_skill", "Invalid skill file path '"+raw+"'")
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." || !skillFileSegRe.MatchString(seg) {
			return "", apierr.New("invalid_skill", "Invalid skill file path '"+raw+"'")
		}
	}
	if strings.EqualFold(trimmed, "SKILL.md") {
		return "", apierr.New("invalid_skill", "SKILL.md must be provided in `markdown`, not in `files`")
	}
	return trimmed, nil
}

// ParseSkillFrontmatter extracts YAML frontmatter (name, description, tags) from SKILL.md.
func ParseSkillFrontmatter(markdown string) (name, description string, tags []string) {
	text := strings.TrimPrefix(markdown, "\uFEFF")
	if !strings.HasPrefix(text, "---") {
		return "", "", nil
	}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	if len(lines) < 3 || strings.TrimSpace(lines[0]) != "---" {
		return "", "", nil
	}
	endIdx := -1
	for i := 1; i < len(lines); i++ {
		tr := strings.TrimSpace(lines[i])
		if tr == "---" || tr == "..." {
			endIdx = i
			break
		}
	}
	if endIdx < 0 {
		return "", "", nil
	}
	yamlLines := lines[1:endIdx]
	for i := 0; i < len(yamlLines); i++ {
		line := yamlLines[i]
		tr := strings.TrimSpace(line)
		if tr == "" || strings.HasPrefix(tr, "#") {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:colon]))
		val := strings.TrimSpace(line[colon+1:])
		switch key {
		case "name":
			name = unquoteYAML(val)
		case "description":
			description = unquoteYAML(val)
		case "tags":
			if strings.HasPrefix(val, "[") && strings.HasSuffix(val, "]") {
				inner := strings.TrimSpace(val[1 : len(val)-1])
				if inner != "" {
					for _, part := range strings.Split(inner, ",") {
						if t := unquoteYAML(part); t != "" {
							tags = append(tags, t)
						}
					}
				}
			} else if val == "" {
				for i+1 < len(yamlLines) {
					next := strings.TrimSpace(yamlLines[i+1])
					if strings.HasPrefix(next, "- ") {
						i++
						if t := unquoteYAML(strings.TrimPrefix(next, "- ")); t != "" {
							tags = append(tags, t)
						}
						continue
					}
					break
				}
			} else if t := unquoteYAML(val); t != "" {
				for _, part := range strings.Split(t, ",") {
					if pt := strings.TrimSpace(part); pt != "" {
						tags = append(tags, pt)
					}
				}
			}
		}
	}
	return name, description, tags
}

func unquoteYAML(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

func computeSkillHash(name, desc string, tags []string, markdown string, files map[string]string) string {
	h := sha256.New()
	h.Write([]byte(name))
	h.Write([]byte{0})
	h.Write([]byte(desc))
	h.Write([]byte{0})
	for _, t := range tags {
		h.Write([]byte(t))
		h.Write([]byte{','})
	}
	h.Write([]byte{0})
	h.Write([]byte(markdown))
	keys := make([]string, 0, len(files))
	for k := range files {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		h.Write([]byte{0})
		h.Write([]byte(k))
		h.Write([]byte{0})
		h.Write([]byte(files[k]))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (s *Store) UpsertSkill(ctx context.Context, tenantID, rawSlug string, p store.UpsertSkillParams) (*model.SkillRecord, error) {
	slug, err := ValidateSkillSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(p.Markdown) == "" {
		return nil, apierr.New("invalid_skill", "`markdown` must be a non-empty string")
	}

	totalBytes := len(p.Markdown)
	cleanFiles := make(map[string]string, len(p.Files))
	if len(p.Files) > skillMaxFiles {
		return nil, apierr.New("invalid_skill", "Too many skill reference files (maximum 50)")
	}
	for k, v := range p.Files {
		fp, err := ValidateSkillFilePath(k)
		if err != nil {
			return nil, err
		}
		totalBytes += len(v)
		cleanFiles[fp] = v
	}
	if totalBytes > skillMaxBytes {
		return nil, apierr.New("payload_too_large", "Skill content exceeds 512 KiB maximum")
	}

	fmName, fmDesc, fmTags := ParseSkillFrontmatter(p.Markdown)
	name := strings.TrimSpace(p.Name)
	if name == "" {
		name = fmName
	}
	if name == "" {
		name = slug
	}
	desc := strings.TrimSpace(p.Description)
	if desc == "" {
		desc = fmDesc
	}
	var tags []string
	rawTags := p.Tags
	if len(rawTags) == 0 {
		rawTags = fmTags
	}
	seenTag := make(map[string]bool)
	for _, t := range rawTags {
		t = strings.TrimSpace(t)
		if t != "" && !seenTag[t] {
			seenTag[t] = true
			tags = append(tags, t)
		}
	}
	if tags == nil {
		tags = []string{}
	}

	contentHash := computeSkillHash(name, desc, tags, p.Markdown, cleanFiles)

	version := 1
	createdAt := p.Now
	if existing, _, gErr := getJSON[model.SkillRecord](ctx, s.blobs, skillObjKey(tenantID, slug)); gErr == nil {
		version = existing.Version + 1
		if existing.CreatedAt > 0 {
			createdAt = existing.CreatedAt
		}
	}

	rec := model.SkillRecord{
		Slug:        slug,
		TenantID:    tenantID,
		Name:        name,
		Description: desc,
		Tags:        tags,
		Version:     version,
		ContentHash: contentHash,
		Markdown:    p.Markdown,
		Files:       cleanFiles,
		CreatedAt:   createdAt,
		UpdatedAt:   p.Now,
	}

	fileList := make([]string, 0, len(cleanFiles))
	for k := range cleanFiles {
		fileList = append(fileList, k)
	}
	sort.Strings(fileList)

	summary := model.SkillSummary{
		Slug:        slug,
		Name:        name,
		Description: desc,
		Tags:        tags,
		Version:     version,
		ContentHash: contentHash,
		Files:       fileList,
		CreatedAt:   createdAt,
		UpdatedAt:   p.Now,
	}

	if _, err := putJSON(ctx, s.blobs, skillObjKey(tenantID, slug), rec); err != nil {
		return nil, err
	}
	if _, err := casJSON[skillsIndexDoc](ctx, s.blobs, skillIndexKey(tenantID), func() *skillsIndexDoc {
		return &skillsIndexDoc{Skills: map[string]model.SkillSummary{}}
	}, func(idx *skillsIndexDoc) error {
		if idx.Skills == nil {
			idx.Skills = map[string]model.SkillSummary{}
		}
		idx.Skills[slug] = summary
		return nil
	}); err != nil {
		return nil, err
	}

	return &rec, nil
}

func (s *Store) GetSkill(ctx context.Context, tenantID, rawSlug string) (*model.SkillRecord, error) {
	slug, err := ValidateSkillSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	rec, _, err := getJSON[model.SkillRecord](ctx, s.blobs, skillObjKey(tenantID, slug))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	rec.TenantID = tenantID
	if rec.Tags == nil {
		rec.Tags = []string{}
	}
	if rec.Files == nil {
		rec.Files = map[string]string{}
	}
	return &rec, nil
}

func (s *Store) ListSkills(ctx context.Context, tenantID, prefix, tag string) ([]model.SkillSummary, error) {
	idx, _, err := getJSON[skillsIndexDoc](ctx, s.blobs, skillIndexKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.SkillSummary{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]model.SkillSummary, 0, len(idx.Skills))
	for _, sm := range idx.Skills {
		if prefix != "" && !strings.HasPrefix(sm.Slug, prefix) {
			continue
		}
		if tag != "" {
			matched := false
			for _, t := range sm.Tags {
				if t == tag {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		if sm.Tags == nil {
			sm.Tags = []string{}
		}
		if sm.Files == nil {
			sm.Files = []string{}
		}
		out = append(out, sm)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slug < out[j].Slug })
	return out, nil
}

func (s *Store) DeleteSkill(ctx context.Context, tenantID, rawSlug string) (bool, error) {
	slug, err := ValidateSkillSlug(rawSlug)
	if err != nil {
		return false, err
	}
	deleted := false
	_, err = casJSON[skillsIndexDoc](ctx, s.blobs, skillIndexKey(tenantID), func() *skillsIndexDoc {
		return &skillsIndexDoc{Skills: map[string]model.SkillSummary{}}
	}, func(idx *skillsIndexDoc) error {
		if idx.Skills != nil {
			if _, ok := idx.Skills[slug]; ok {
				delete(idx.Skills, slug)
				deleted = true
			}
		}
		return nil
	})
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return false, err
	}
	if _, _, gErr := getJSON[json.RawMessage](ctx, s.blobs, skillObjKey(tenantID, slug)); gErr == nil {
		deleted = true
	}
	_ = s.blobs.Delete(ctx, skillObjKey(tenantID, slug))
	return deleted, nil
}
