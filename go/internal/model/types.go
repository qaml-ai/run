// Package model defines the domain types and v2 wire JSON shapes for camelRun.
package model

import (
	"encoding/json"
	"math"
	"net/url"
	"strings"
)

// RunStatus represents the durable lifecycle state of an agent run.
type RunStatus string

const (
	RunStatusQueued        RunStatus = "queued"
	RunStatusRunning       RunStatus = "running"
	RunStatusInputRequired RunStatus = "input_required"
	RunStatusCompleted     RunStatus = "completed"
	RunStatusFailed        RunStatus = "failed"
	RunStatusCancelled     RunStatus = "cancelled"
)

// IsTerminal reports whether s is a final run state.
func (s RunStatus) IsTerminal() bool {
	return s == RunStatusCompleted || s == RunStatusFailed || s == RunStatusCancelled
}

// Tenant represents an account/tenant record.
type Tenant struct {
	ID               string  `json:"tenantId"`
	Name             string  `json:"name"`
	Tier             string  `json:"tier"`
	BillingMode      string  `json:"billingMode"` // "prepaid" | "internal"
	BalanceUSD       float64 `json:"balanceUsd"`
	StarterCreditUSD float64 `json:"starterCreditUsd"`
	StarterModel     string  `json:"starterCreditModel"`
	InfraCreditUSD   float64 `json:"infraCreditUsd"`
	MonthlyCapUSD    float64 `json:"monthlyCapUsd"`
	HardMonthlyCap   bool    `json:"hardMonthlyCap"`
	ConcurrencyLimit int     `json:"concurrencyLimit"`
	RateLimitRPM     int     `json:"rateLimitRpm"`
	DefaultModel     *string `json:"defaultModel"`
	SetupState       *string `json:"setup"`
	FirstAPIKeyRunAt *int64  `json:"firstApiKeyRunAt"`
	CreatedAt        int64   `json:"createdAt"`
}

// APIKeyRecord stores tenant API key metadata and SHA-256 hash.
type APIKeyRecord struct {
	ID                 string   `json:"id"`
	TenantID           string   `json:"-"`
	Name               string   `json:"name"`
	Prefix             string   `json:"prefix"`
	KeyHash            string   `json:"-"`
	Scopes             []string `json:"scopes"`
	MemberGrant        bool     `json:"memberGrant,omitempty"`
	AccountID          string   `json:"accountId,omitempty"`
	CreatedByAccountID string   `json:"createdByAccountId,omitempty"`
	CreatedAt          int64    `json:"createdAt"`
	LastUsedAt         *int64   `json:"lastUsedAt"`
}

// DeclaredModelSpec describes a BYOK custom model not in the built-in catalog.
type DeclaredModelSpec struct {
	ContextWindow int      `json:"contextWindow"`
	MaxTokens     int      `json:"maxTokens"`
	Input         []string `json:"input,omitempty"`
	Reasoning     *bool    `json:"reasoning,omitempty"`
}

// ProviderCredential holds decrypted provider credentials for outbound model/tool calls.
type ProviderCredential struct {
	TenantID     string                       `json:"-"`
	Scope        string                       `json:"scope,omitempty"`
	Provider     string                       `json:"provider"`
	APIKey       string                       `json:"-"`
	BaseURL      string                       `json:"baseUrl,omitempty"`
	ModelAliases map[string]string            `json:"modelAliases,omitempty"`
	Headers      map[string]string            `json:"-"`
	APIStyle     string                       `json:"apiStyle,omitempty"`
	Models       map[string]DeclaredModelSpec `json:"models,omitempty"`
	UpdatedAt    int64                        `json:"updatedAt"`
}

// ProviderView is the redacted representation returned by GET /v2/providers.
type ProviderView struct {
	Provider     string                       `json:"provider"`
	Scope        string                       `json:"scope,omitempty"`
	BaseURL      *string                      `json:"baseUrl"`
	ModelAliases map[string]string            `json:"modelAliases,omitempty"`
	APIStyle     *string                      `json:"apiStyle,omitempty"`
	Models       map[string]DeclaredModelSpec `json:"models,omitempty"`
	HasKey       bool                         `json:"hasKey"`
	HasHeaders   bool                         `json:"hasHeaders,omitempty"`
	UpdatedAt    int64                        `json:"updatedAt"`
}

// CustomToolSpec configures an agent webhook/client custom tool.
type CustomToolSpec struct {
	Name              string            `json:"name"`
	Description       string            `json:"description,omitempty"`
	Parameters        map[string]any    `json:"parameters,omitempty"`
	URL               string            `json:"url,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	RequiresApproval  bool              `json:"requiresApproval,omitempty"`
	Deferred          bool              `json:"deferred,omitempty"`
	Async             bool              `json:"async,omitempty"`
	CallbackTimeoutMs *int64            `json:"callbackTimeoutMs,omitempty"`
	Client            bool              `json:"client,omitempty"`
	Mutating          bool              `json:"mutating,omitempty"`
	ReadOnly          bool              `json:"readOnly,omitempty"`
}

type McpServerAuth struct {
	Type string `json:"type"`
}

// McpServerSpec configures an external MCP server attached to an agent.
type McpServerSpec struct {
	Name            string            `json:"name"`
	URL             string            `json:"url"`
	Headers         map[string]string `json:"headers,omitempty"`
	Auth            *McpServerAuth    `json:"auth,omitempty"`
	Audience        string            `json:"audience,omitempty"`
	AllowTools      []string          `json:"allowTools,omitempty"`
	DenyTools       []string          `json:"denyTools,omitempty"`
	MutatingTools   []string          `json:"mutatingTools,omitempty"`
	IdempotentTools []string          `json:"idempotentTools,omitempty"`
	ReadOnlyTools   []string          `json:"readOnlyTools,omitempty"`
	Deferred        *bool             `json:"deferred,omitempty"`
}

// QueueModeConfig configures queued vs batched turns.
type QueueModeConfig struct {
	Mode     string `json:"mode"` // "each" | "batch"
	WindowMs int64  `json:"windowMs"`
}

// ToolIdentity configures signed tool calls.
type ToolIdentity struct {
	Subject string         `json:"subject"`
	Context map[string]any `json:"context,omitempty"`
}

// SandboxConfig stores agent/environment sandbox configuration.
type SandboxConfig struct {
	Packages           map[string][]string `json:"packages,omitempty"`
	Setup              []any               `json:"setup,omitempty"`
	Env                map[string]string   `json:"env,omitempty"`
	Files              []map[string]string `json:"files,omitempty"`
	InstanceType       string              `json:"instanceType,omitempty"`
	IdleTimeoutSeconds *int                `json:"idleTimeoutSeconds,omitempty"`
	Prewarm            string              `json:"prewarm,omitempty"`
	Dockerfile         string              `json:"dockerfile,omitempty"`
	Layout             map[string]any      `json:"layout,omitempty"`
}

// DefinitionConfig holds reusable agent configuration stored under /v2/definitions/:slug.
type DefinitionConfig struct {
	Slug                   string           `json:"slug"`
	TenantID               string           `json:"-"`
	Engine                 string           `json:"engine,omitempty"`
	Model                  string           `json:"model,omitempty"`
	ThinkingLevel          string           `json:"thinkingLevel,omitempty"`
	KeyScope               *string          `json:"keyScope,omitempty"`
	Instructions           string           `json:"instructions,omitempty"`
	Language               *string          `json:"language,omitempty"`
	Tools                  []CustomToolSpec `json:"tools,omitempty"`
	MCPServers             []McpServerSpec  `json:"mcpServers,omitempty"`
	Builtins               []string         `json:"builtins,omitempty"`
	BuiltinTools           []string         `json:"builtinTools,omitempty"`
	ApprovalRequired       []string         `json:"approvalRequired,omitempty"`
	Skills                 []string         `json:"skills,omitempty"`
	Queue                  *QueueModeConfig `json:"queue,omitempty"`
	SpendLimitUSD          *float64         `json:"spendLimitUsd,omitempty"`
	IdleTTLSeconds         *int             `json:"idleTtlSeconds,omitempty"`
	CompactThresholdTokens *int             `json:"compactThresholdTokens,omitempty"`
	Sandbox                *SandboxConfig   `json:"sandbox,omitempty"`
	CreatedAt              int64            `json:"createdAt"`
	UpdatedAt              int64            `json:"updatedAt"`
}

// EnvironmentRecord stores reusable sandbox environment declarations (/v2/environments).
type EnvironmentRecord struct {
	ID         string         `json:"id"`
	TenantID   string         `json:"tenantId"`
	Name       string         `json:"name"`
	Config     map[string]any `json:"config"`
	Networking map[string]any `json:"networking,omitempty"`
	State      string         `json:"state"`
	CreatedAt  int64          `json:"createdAt"`
	UpdatedAt  int64          `json:"updatedAt"`
}

// AgentConfig is the durable configuration and metadata of a keyed agent.
type AgentConfig struct {
	ID                     string           `json:"id"`
	TenantID               string           `json:"tenantId"`
	Key                    string           `json:"key"`
	Engine                 string           `json:"engine"`
	Model                  string           `json:"model"`
	FollowsDefault         bool             `json:"-"`
	ThinkingLevel          string           `json:"thinkingLevel,omitempty"`
	KeyScope               *string          `json:"keyScope"`
	Instructions           string           `json:"instructions"`
	Language               *string          `json:"language,omitempty"`
	Definition             *string          `json:"definition"`
	Tools                  []CustomToolSpec `json:"tools"`
	MCPServers             []McpServerSpec  `json:"mcpServers"`
	ToolIdentity           *ToolIdentity    `json:"toolIdentity,omitempty"`
	Builtins               []string         `json:"builtins"`
	BuiltinTools           []string         `json:"builtinTools,omitempty"`
	ApprovalRequired       []string         `json:"approvalRequired,omitempty"`
	Skills                 []string         `json:"skills"`
	Queue                  QueueModeConfig  `json:"queue"`
	RepoID                 *string          `json:"repoId"`
	Lineage                *string          `json:"lineage,omitempty"`
	Branch                 string           `json:"branch"`
	SpendLimitUSD          float64          `json:"spendLimitUsd"`
	IdleTTLSeconds         int              `json:"idleTtlSeconds"`
	CompactThresholdTokens *int             `json:"compactThresholdTokens,omitempty"`
	Sandbox                *SandboxConfig   `json:"sandbox,omitempty"`
	TokenHash              string           `json:"-"`
	SealedToken            string           `json:"-"`
	Deleting               bool             `json:"-"`
	ForkSeeding            bool             `json:"-"`
	EventSeq               int64            `json:"-"`
	CrashStrikes           int              `json:"-"`
	CrashStrikesAt         int64            `json:"-"`
	CrashSealed            bool             `json:"-"`
	LastRunID              *string          `json:"-"`
	LastRunStatus          *string          `json:"-"`
	LastRunAt              *int64           `json:"-"`
	LastRunErrorCode       *string          `json:"-"`
	LastRunProviderError   *string          `json:"-"`
	CreatedAt              int64            `json:"createdAt"`
	UpdatedAt              int64            `json:"updatedAt"`
}

// AgentLatestRun is embedded in agent list views.
type AgentLatestRun struct {
	ID     string         `json:"id"`
	Status string         `json:"status"`
	At     int64          `json:"at"`
	Error  *RunErrorBrief `json:"error,omitempty"`
}

// RunErrorBrief summarizes a terminal run error on agent list rows.
type RunErrorBrief struct {
	Code          string `json:"code"`
	ProviderError string `json:"providerError,omitempty"`
}

// AgentListEntry matches GET /v2/agents element format.
type AgentListEntry struct {
	ID             string          `json:"id"`
	Key            string          `json:"key"`
	Model          string          `json:"model"`
	EffectiveModel string          `json:"effectiveModel"`
	KeyScope       *string         `json:"keyScope"`
	Definition     *string         `json:"definition,omitempty"`
	RepoID         *string         `json:"repoId"`
	Branch         string          `json:"branch"`
	Running        bool            `json:"running"`
	NeedsInput     bool            `json:"needsInput"`
	LatestRun      *AgentLatestRun `json:"latestRun"`
	FailedRuns24h  int             `json:"failedRuns24h"`
	CreatedAt      int64           `json:"createdAt"`
	UpdatedAt      int64           `json:"updatedAt"`
}

// AgentDeletionRecord tracks asynchronous DELETE /v2/agents/:idOrKey progress.
type AgentDeletionRecord struct {
	Object        string  `json:"object"` // "agent_deletion"
	AgentID       string  `json:"agentId"`
	TenantID      string  `json:"-"`
	AgentKey      string  `json:"agentKey"`
	Status        string  `json:"status"` // "deleting" | "deleted" | "failed"
	DeletionID    string  `json:"deletionId"`
	StatusURL     string  `json:"statusUrl"`
	KeepRepo      bool    `json:"keepRepo"`
	RequestedAt   int64   `json:"requestedAt"`
	DeletedAt     *int64  `json:"deletedAt"`
	WorkflowState string  `json:"workflowState"`
	Error         *string `json:"error"`
}

// RunUsage meters tokens, costs, and execution durations on a run.
type RunUsage struct {
	InputTokens      int64   `json:"inputTokens"`
	OutputTokens     int64   `json:"outputTokens"`
	CacheReadTokens  int64   `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int64   `json:"cacheWriteTokens,omitempty"`
	CostUSD          float64 `json:"costUsd"`
	CostSource       string  `json:"costSource,omitempty"` // "openrouter" | "estimate"
	VmMs             int64   `json:"vmMs"`
	AgentMs          int64   `json:"agentMs"`
	BYOK             bool    `json:"byok,omitempty"`
	FirstTokenMs     *int64  `json:"firstTokenMs,omitempty"`
	FirstToolMs      *int64  `json:"firstToolMs,omitempty"`
}

// EmptyUsage returns a zero-initialized RunUsage.
func EmptyUsage() RunUsage {
	return RunUsage{}
}

// RoundUSD rounds to 8 decimal places matching v2/worker/src/tenant/shared.ts.
func RoundUSD(v float64) float64 {
	return math.Round(v*1e8) / 1e8
}

// ToolCallSummary records a tool invocation outcome on a RunRecord.
type ToolCallSummary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	OK   bool   `json:"ok"`
}

// PendingInputView represents an approval or question input on a run.
type PendingInputView struct {
	ID         string         `json:"id"`
	RunID      string         `json:"runId"`
	ToolCallID string         `json:"toolCallId"`
	Kind       string         `json:"kind"` // "approval" | "question"
	Prompt     map[string]any `json:"prompt"`
	Status     string         `json:"status"` // "pending" | "answered" | "denied" | "expired" | "superseded" | "cancelled"
	Answer     any            `json:"-"`
	ExpiresAt  int64          `json:"expiresAt"`
}

// RunErrorShape matches RunErrorShape in v2/worker/src/types.ts.
type RunErrorShape struct {
	Code          string `json:"code"`
	Message       string `json:"message"`
	ProviderError string `json:"providerError,omitempty"`
}

// RunRecord is the canonical v2 run resource representation.
type RunRecord struct {
	ID                   string             `json:"id"`
	AgentID              string             `json:"agentId"`
	TenantID             string             `json:"-"`
	Actor                string             `json:"actor,omitempty"`
	IdempotencyKey       *string            `json:"idempotencyKey"`
	StartedAt            int64              `json:"startedAt"`
	EndedAt              *int64             `json:"endedAt,omitempty"`
	QueuedAt             *int64             `json:"queuedAt,omitempty"`
	QueuePosition        *int               `json:"queuePosition,omitempty"`
	Status               RunStatus          `json:"status"`
	WhileRunning         string             `json:"-"`
	Prompt               string             `json:"-"`
	OutputSchema         json.RawMessage    `json:"-"`
	MaxSteps             int                `json:"-"`
	SpendLimitUSD        *float64           `json:"-"`
	KeyScope             *string            `json:"-"`
	BillingModel         *string            `json:"-"`
	AgentSegStartedAt    *int64             `json:"-"`
	SupersedesInputs     bool               `json:"-"`
	AdmissionState       string             `json:"-"`
	SettlementEnqueuedAt *int64             `json:"-"`
	FinalTurnCommitted   bool               `json:"-"` // Final assistant response is durable, terminal CAS still pending.
	ActiveParkID         *string            `json:"-"`
	ParkKind             string             `json:"-"`
	TextRef              *BlobRef           `json:"-"`
	Attachments          []BlobRef          `json:"-"`
	Text                 string             `json:"text"`
	Output               any                `json:"output"`
	BatchedInto          *string            `json:"batchedInto"`
	Inputs               []PendingInputView `json:"inputs"`
	ToolCalls            []ToolCallSummary  `json:"toolCalls"`
	FilesChanged         []string           `json:"filesChanged"`
	Usage                RunUsage           `json:"usage"`
	Error                *RunErrorShape     `json:"error"`
}

// NormalizeSlices guarantees non-nil JSON arrays on RunRecord.
func (r *RunRecord) NormalizeSlices() {
	if r.Inputs == nil {
		r.Inputs = []PendingInputView{}
	}
	if r.ToolCalls == nil {
		r.ToolCalls = []ToolCallSummary{}
	}
	if r.FilesChanged == nil {
		r.FilesChanged = []string{}
	}
}

// ToolCallInvocation captures an assistant-emitted tool call in message history.
type ToolCallInvocation struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	ArgumentsJSON string         `json:"argumentsJson"`
	Args          map[string]any `json:"args"`
}

// BlobRef references an immutable content-addressed payload offloaded to ObjectStore.
type BlobRef struct {
	Key       string `json:"key"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"sizeBytes"`
	MediaType string `json:"mediaType,omitempty"`
	Preview   string `json:"preview,omitempty"`
	Filename  string `json:"filename,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

// RunAttachment describes an inbound image or binary attachment on a run or tool result.
type RunAttachment struct {
	Type        string `json:"type,omitempty"`
	MediaType   string `json:"mediaType,omitempty"`
	ContentType string `json:"contentType,omitempty"`
	Data        string `json:"data,omitempty"`
	Filename    string `json:"filename,omitempty"`
}

// StoredMessageContent matches StoredMessageContent in v2/worker/src/types.ts.
type StoredMessageContent struct {
	Text         string               `json:"text,omitempty"`
	TextRef      *BlobRef             `json:"textRef,omitempty"`
	Attachments  []BlobRef            `json:"attachments,omitempty"`
	ToolCalls    []ToolCallInvocation `json:"toolCalls,omitempty"`
	ToolCallID   string               `json:"toolCallId,omitempty"`
	ToolName     string               `json:"toolName,omitempty"`
	IsError      bool                 `json:"isError,omitempty"`
	StopReason   string               `json:"stopReason,omitempty"`
	ErrorMessage string               `json:"errorMessage,omitempty"`
	Meta         map[string]any       `json:"meta,omitempty"`
}

// StoredMessage is a message returned by GET /v2/agents/:idOrKey/history.
type StoredMessage struct {
	Seq       int64                `json:"seq"`
	RunID     *string              `json:"runId"`
	Role      string               `json:"role"` // "system" | "user" | "assistant" | "tool"
	Content   StoredMessageContent `json:"content"`
	TokensEst int                  `json:"tokensEst"`
	CreatedAt int64                `json:"createdAt"`
}

// EntryKind classifies durable rows in agent_entries.
type EntryKind string

const (
	EntryUser       EntryKind = "user"
	EntryAssistant  EntryKind = "assistant"
	EntryToolResult EntryKind = "tool_result"
	EntrySystem     EntryKind = "system"
	EntryCompaction EntryKind = "compaction"
	EntryReset      EntryKind = "reset"
)

// AgentEntry is a durable append-only journal entry for conversation history.
type AgentEntry struct {
	ID        int64                `json:"id"`
	AgentID   string               `json:"agentId"`
	Seq       int64                `json:"seq"`
	RunID     *string              `json:"runId"`
	Kind      EntryKind            `json:"kind"`
	Role      string               `json:"role"`
	HeadSeq   *int64               `json:"headSeq,omitempty"`
	Content   StoredMessageContent `json:"content"`
	TokensEst int                  `json:"tokensEst"`
	CreatedAt int64                `json:"createdAt"`
}

// AgentEventRecord represents a durable or ephemeral event for SSE and WS streaming.
type AgentEventRecord struct {
	Seq       int64          `json:"seq"`
	RunID     *string        `json:"runId"`
	Type      string         `json:"type"`
	Data      map[string]any `json:"data"`
	CreatedAt int64          `json:"createdAt"`
}

// RunStep represents one intent-logged model or tool execution step inside a run.
type RunStep struct {
	ID           string          `json:"id"`
	RunID        string          `json:"runId"`
	AgentID      string          `json:"agentId"`
	StepIndex    int             `json:"stepIndex"`
	Kind         string          `json:"kind"` // "model_call" | "tool_call"
	ToolCallID   string          `json:"toolCallId"`
	ToolName     string          `json:"toolName"`
	ArgsJSON     json.RawMessage `json:"argsJson"`
	Status       string          `json:"status"`       // "pending" | "running" | "completed" | "interrupted" | "failed"
	ReplayPolicy string          `json:"replayPolicy"` // "safe" | "unsafe"
	Attempts     int             `json:"attempts"`
	ResultJSON   json.RawMessage `json:"resultJson,omitempty"`
	ErrorText    string          `json:"errorText,omitempty"`
	CreatedAt    int64           `json:"createdAt"`
	UpdatedAt    int64           `json:"updatedAt"`
}

// AgentLease represents a fencing-token lease for single-writer ownership of an agent.
type AgentLease struct {
	AgentID   string
	OwnerID   string
	Epoch     int64
	ExpiresAt int64
}

// AgentSteer represents a mid-run steering message queued for postTools boundary delivery.
type AgentSteer struct {
	ID          int64
	AgentID     string
	RunID       string
	SteerRunID  string
	Prompt      string
	TextRef     *BlobRef  `json:"textRef,omitempty"`
	Attachments []BlobRef `json:"attachments,omitempty"`
	Actor       string
	ConsumedAt  *int64
	CreatedAt   int64
}

// SettlementOutboxItem represents an idempotent charge queued atomically on run completion.
type SettlementOutboxItem struct {
	RefID         string  `json:"refId"`
	TenantID      string  `json:"tenantId"`
	AgentID       string  `json:"agentId"`
	AgentKey      string  `json:"agentKey"`
	Kind          string  `json:"kind"` // "run" | "compaction" | "dream"
	Model         string  `json:"model"`
	InputTokens   int64   `json:"inputTokens"`
	OutputTokens  int64   `json:"outputTokens"`
	CacheRead     int64   `json:"cacheReadTokens"`
	VmMs          int64   `json:"vmMs"`
	AgentMs       int64   `json:"agentMs"`
	CostUSD       float64 `json:"costUsd"`
	CostSource    string  `json:"costSource,omitempty"`
	BYOK          bool    `json:"byok,omitempty"`
	Note          string  `json:"note"`
	Actor         string  `json:"actor,omitempty"`
	CreatedAt     int64   `json:"createdAt"`
	NextAttemptAt int64   `json:"nextAttemptAt"`
	Attempts      int     `json:"attempts"`
}

// LedgerEntry represents a settled row in credit_ledger.
type LedgerEntry struct {
	ID         string  `json:"id"`
	RefID      string  `json:"refId"`
	AmountUSD  float64 `json:"amountUsd"`
	Kind       string  `json:"kind"` // "usage" | "topup" | "purchase" | "grant" | "refund"
	Note       string  `json:"note"`
	CostSource string  `json:"costSource,omitempty"`
	CreatedAt  int64   `json:"createdAt"`
	AgentID    *string `json:"agentId"`
	AgentKey   *string `json:"agentKey"`
}

// UsageDayRow aggregates daily usage per model.
type UsageDayRow struct {
	Day          string  `json:"day"`
	Model        string  `json:"model"`
	Kind         string  `json:"kind"`
	Cost         float64 `json:"cost"`
	PlatformCost float64 `json:"platformCost"`
	Responses    int64   `json:"responses"`
	Input        int64   `json:"input"`
	Output       int64   `json:"output"`
	VmMs         int64   `json:"vmMs"`
	AgentMs      int64   `json:"agentMs"`
}

// DurableJob represents a persistent queued or scheduled job.
type DurableJob struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	JobKey      string          `json:"key"`
	PayloadJSON json.RawMessage `json:"payload"`
	State       string          `json:"state"` // "pending" | "running" | "done" | "dead"
	RunAt       int64           `json:"runAt"`
	Attempts    int             `json:"attempts"`
	MaxAttempts int             `json:"maxAttempts"`
	LockedBy    string          `json:"lockedBy"`
	LockedUntil int64           `json:"lockedUntil"`
	ClaimSeq    int64           `json:"claimSeq,omitempty"`
	LastError   string          `json:"lastError"`
	CreatedAt   int64           `json:"createdAt"`
	UpdatedAt   int64           `json:"updatedAt"`
}

// SkillRecord represents a tenant-scoped skill with optional reference files.
type SkillRecord struct {
	Slug        string            `json:"slug"`
	TenantID    string            `json:"-"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Tags        []string          `json:"tags"`
	Version     int               `json:"version"`
	ContentHash string            `json:"contentHash"`
	Markdown    string            `json:"markdown"`
	Files       map[string]string `json:"files"`
	CreatedAt   int64             `json:"createdAt"`
	UpdatedAt   int64             `json:"updatedAt"`
}

// SkillSummary is the list view returned by GET /v2/skills.
type SkillSummary struct {
	Slug        string   `json:"slug"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Tags        []string `json:"tags"`
	Version     int      `json:"version"`
	ContentHash string   `json:"contentHash"`
	Files       []string `json:"files"`
	CreatedAt   int64    `json:"createdAt"`
	UpdatedAt   int64    `json:"updatedAt"`
}

// ScheduleRecord represents a recurring cron/interval or one-shot scheduled run trigger on an agent.
type ScheduleRecord struct {
	ID              string  `json:"id"`
	AgentID         string  `json:"-"`
	TenantID        string  `json:"-"`
	IntervalSeconds *int    `json:"intervalSeconds"`
	CronExpr        *string `json:"cronExpr"`
	TimeZone        string  `json:"timeZone,omitempty"`
	RunAt           *int64  `json:"runAt,omitempty"`
	Prompt          string  `json:"prompt"`
	NextDueAt       int64   `json:"nextDueAt"`
	Enabled         bool    `json:"enabled"`
}

// ParkedSignalPayload is the delivered result/error for an async wait (webhook, WS tool, MCP task, child run, human input).
type ParkedSignalPayload struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
	At     int64           `json:"at"`
}

// ParkedWait represents a durable unpinned park record stored in S3 CAS.
type ParkedWait struct {
	ID         string               `json:"id"`
	Kind       string               `json:"kind"`  // "webhook_tool" | "ws_tool" | "mcp_task" | "child_run" | "timer" | "human_input"
	State      string               `json:"state"` // "pending" | "parked" | "answered" | "expired" | "cancelled"
	TenantID   string               `json:"tenantId"`
	AgentID    string               `json:"agentId"`
	RunID      string               `json:"runId,omitempty"`
	WorkflowID string               `json:"workflowId,omitempty"`
	StepID     string               `json:"stepId,omitempty"`
	StepKey    string               `json:"stepKey,omitempty"`
	ToolCallID string               `json:"toolCallId,omitempty"`
	ToolName   string               `json:"toolName,omitempty"`
	SocketID   string               `json:"socketId,omitempty"`
	InputID    string               `json:"inputId,omitempty"`
	Actor      string               `json:"actor,omitempty"`
	ExpiresAt  int64                `json:"expiresAt"`
	NextPollAt int64                `json:"nextPollAt,omitempty"`
	Detail     json.RawMessage      `json:"detail,omitempty"`
	Signal     *ParkedSignalPayload `json:"signal,omitempty"`
	CreatedAt  int64                `json:"createdAt"`
	UpdatedAt  int64                `json:"updatedAt"`
}

// WorkflowStatus is the durable lifecycle status of a workflow execution.
type WorkflowStatus string

const (
	WorkflowStatusRunning   WorkflowStatus = "running"
	WorkflowStatusParked    WorkflowStatus = "parked"
	WorkflowStatusIdle      WorkflowStatus = "idle"
	WorkflowStatusCompleted WorkflowStatus = "completed"
	WorkflowStatusStopped   WorkflowStatus = "stopped"
	WorkflowStatusFailed    WorkflowStatus = "failed"
)

// IsTerminal reports whether s is a finished workflow status.
func (s WorkflowStatus) IsTerminal() bool {
	return s == WorkflowStatusCompleted || s == WorkflowStatusStopped || s == WorkflowStatusFailed
}

// WorkflowPhase tracks progress of a declared or runtime workflow phase.
type WorkflowPhase struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
	Status      string  `json:"status"` // "pending" | "running" | "completed"
	StartedAt   *int64  `json:"startedAt"`
	EndedAt     *int64  `json:"endedAt"`
}

// WorkflowError describes a failed workflow's error payload.
type WorkflowError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// WorkflowWaitSummary exposes open durable waits while a workflow is parked.
type WorkflowWaitSummary struct {
	ID        string         `json:"id"`
	Kind      string         `json:"kind"`
	StepKey   string         `json:"stepKey"`
	ToolName  string         `json:"toolName,omitempty"`
	ExpiresAt int64          `json:"expiresAt"`
	Prompt    map[string]any `json:"prompt,omitempty"`
	McpTask   map[string]any `json:"mcpTask,omitempty"`
}

// WorkflowJournalEntry records the deterministic delivery order and timestamps of workflow steps.
type WorkflowJournalEntry struct {
	DeliverySeq  int64           `json:"deliverySeq"`
	CallID       int64           `json:"callId"`
	DeliveredAt  int64           `json:"deliveredAt"`
	StepKey      string          `json:"stepKey"`
	Kind         string          `json:"kind"` // "sleep" | "tool" | "bash" | "agent" | "run" | "commit" | "step" | "human"
	Outcome      json.RawMessage `json:"outcome,omitempty"`
	IsError      bool            `json:"isError,omitempty"`
	ErrorMessage string          `json:"errorMessage,omitempty"`
}

// WorkflowRecord is the canonical v2 workflow resource representation.
type WorkflowRecord struct {
	WorkflowID    string                `json:"workflowId"`
	Scope         string                `json:"scope"`
	Name          string                `json:"name,omitempty"`
	Description   *string               `json:"description,omitempty"`
	Phases        []WorkflowPhase       `json:"phases,omitempty"`
	Status        WorkflowStatus        `json:"status"`
	Result        any                   `json:"result"`
	Output        any                   `json:"output"`
	Logs          []string              `json:"logs"`
	StepsExecuted int                   `json:"stepsExecuted"`
	CachedSteps   int                   `json:"cachedSteps"`
	CostUSD       float64               `json:"costUsd,omitempty"`
	Error         *WorkflowError        `json:"error"`
	StartedAt     int64                 `json:"startedAt"`
	EndedAt       *int64                `json:"endedAt"`
	ParkCount     int                   `json:"parkCount,omitempty"`
	Waiting       []WorkflowWaitSummary `json:"waiting,omitempty"`
	ResumeCount   int                   `json:"resumeCount"`
	ResumedAt     *int64                `json:"resumedAt"`

	// Internal durable state (serialized in s3store wrapper structs only, never on public wire responses).
	TenantID         string                          `json:"-"`
	AgentID          string                          `json:"-"`
	IdempotencyKey   *string                         `json:"-"`
	Code             string                          `json:"-"`
	CodeHash         string                          `json:"-"`
	PreludeHash      string                          `json:"-"`
	StartedAtVirtual int64                           `json:"-"`
	Seed             uint32                          `json:"-"`
	AttemptEpoch     int64                           `json:"-"`
	BudgetUSD        *float64                        `json:"-"`
	PauseOnBudget    bool                            `json:"-"`
	TimeoutSeconds   int                             `json:"-"`
	MaxChildren      int                             `json:"-"`
	Actor            string                          `json:"-"`
	NotifyWebhook    string                          `json:"-"`
	StepCache        map[string]WorkflowJournalEntry `json:"-"`
	Journal          []WorkflowJournalEntry          `json:"-"`
}

// EstimateTokens matches estimateTokens in v2/worker/src/types.ts.
func EstimateTokens(text string) int {
	if text == "" {
		return 0
	}
	n := (len(text) + 3) / 4
	if n < 1 {
		return 1
	}
	return n
}

// RedactAgentHeaders returns a copy of tools and mcpServers with header values replaced by "***".
func RedactAgentHeaders(tools []CustomToolSpec, mcps []McpServerSpec) ([]CustomToolSpec, []McpServerSpec) {
	var outTools []CustomToolSpec
	if tools != nil {
		outTools = make([]CustomToolSpec, len(tools))
		for i, t := range tools {
			outTools[i] = t
			if len(t.Headers) > 0 {
				h := make(map[string]string, len(t.Headers))
				for k := range t.Headers {
					h[k] = "***"
				}
				outTools[i].Headers = h
			}
		}
	} else {
		outTools = []CustomToolSpec{}
	}

	var outMcps []McpServerSpec
	if mcps != nil {
		outMcps = make([]McpServerSpec, len(mcps))
		for i, m := range mcps {
			outMcps[i] = m
			outMcps[i].URL = maskURLSecrets(m.URL)
			if len(m.Headers) > 0 {
				h := make(map[string]string, len(m.Headers))
				for k := range m.Headers {
					h[k] = "***"
				}
				outMcps[i].Headers = h
			}
		}
	} else {
		outMcps = []McpServerSpec{}
	}
	return outTools, outMcps
}

func maskURLSecrets(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if u.User != nil {
		if _, hasPass := u.User.Password(); hasPass {
			u.User = url.UserPassword(u.User.Username(), "***")
		} else if u.User.Username() != "" {
			u.User = url.User("***")
		}
	}
	q := u.Query()
	changed := false
	for k := range q {
		lk := strings.ToLower(k)
		if strings.Contains(lk, "key") || strings.Contains(lk, "token") || strings.Contains(lk, "secret") {
			q.Set(k, "***")
			changed = true
		}
	}
	if changed {
		u.RawQuery = q.Encode()
	}
	return u.String()
}

// PendingCostRecord tracks an OpenRouter cost_reported or uncosted response whose cost is resolved via /api/v1/generation.
type PendingCostRecord struct {
	RefID           string  `json:"refId"`
	TenantID        string  `json:"tenantId"`
	AgentID         string  `json:"agentId,omitempty"`
	AgentKey        string  `json:"agentKey,omitempty"`
	RunID           string  `json:"runId,omitempty"`
	Model           string  `json:"model"`
	GenerationID    *string `json:"generationId"`
	Actor           string  `json:"actor,omitempty"`
	InputTokens     int64   `json:"inputTokens"`
	OutputTokens    int64   `json:"outputTokens"`
	CacheReadTokens int64   `json:"cacheReadTokens"`
	VmMs            int64   `json:"vmMs"`
	AgentMs         int64   `json:"agentMs"`
	Note            string  `json:"note"`
	Attempts        int     `json:"attempts"`
	CreatedAt       int64   `json:"createdAt"`
	UpdatedAt       int64   `json:"updatedAt"`
	UnresolvedAt    *int64  `json:"unresolvedAt"`
	LastError       string  `json:"lastError,omitempty"`
}
