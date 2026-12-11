// Package store defines portable persistence and object-storage interfaces
// replacing Cloudflare Durable Objects, R2, and Queues.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/model"
)

var (
	// ErrNotFound indicates a missing record.
	ErrNotFound = errors.New("not found")
	// ErrLeaseLost indicates another worker holds a higher fencing epoch or released the lease.
	ErrLeaseLost = errors.New("agent lease lost (fenced)")
	// ErrLeaseHeld indicates another live worker holds an unexpired lease.
	ErrLeaseHeld = errors.New("agent lease held by active owner")
	// ErrConflict indicates a uniqueness/CAS conflict (e.g., If-None-Match: *).
	ErrConflict = errors.New("conflict")
)

// Store is the complete persistence interface implemented purely on S3-compatible ObjectStore CAS.
type Store interface {
	auth.Verifier

	Migrate(ctx context.Context) error
	Close() error
	Ping(ctx context.Context) error

	// Tenants, keys, settings, providers, definitions, environments
	CreateTenant(ctx context.Context, p CreateTenantParams) (*model.Tenant, error)
	GetTenant(ctx context.Context, tenantID string) (*model.Tenant, error)
	UpdateTenantSettings(ctx context.Context, tenantID string, patch TenantSettingsPatch) (*model.Tenant, error)
	MarkFirstAPIKeyRun(ctx context.Context, tenantID string, now int64) error

	CreateAPIKey(ctx context.Context, rec model.APIKeyRecord) error
	ListAPIKeys(ctx context.Context, tenantID string) ([]model.APIKeyRecord, error)
	DeleteAPIKey(ctx context.Context, tenantID, keyID string) (bool, error)

	UpsertProviderKey(ctx context.Context, p UpsertProviderKeyParams) error
	GetProviderKey(ctx context.Context, tenantID, scope, provider string) (*ProviderKeyRow, error)
	ListProviderKeys(ctx context.Context, tenantID, scope string) ([]ProviderKeyRow, error)
	DeleteProviderKey(ctx context.Context, tenantID, scope, provider string) error
	DeleteKeyScope(ctx context.Context, tenantID, scope string) error

	UpsertDefinition(ctx context.Context, def model.DefinitionConfig, createOnly bool) (*model.DefinitionConfig, bool, error)
	GetDefinition(ctx context.Context, tenantID, slug string) (*model.DefinitionConfig, error)
	ListDefinitions(ctx context.Context, tenantID string) ([]model.DefinitionConfig, error)
	DeleteDefinition(ctx context.Context, tenantID, slug string) (bool, error)

	CreateEnvironment(ctx context.Context, env model.EnvironmentRecord) (*model.EnvironmentRecord, error)
	GetEnvironment(ctx context.Context, tenantID, id string) (*model.EnvironmentRecord, error)
	ListEnvironments(ctx context.Context, tenantID string) ([]model.EnvironmentRecord, error)
	DeleteEnvironment(ctx context.Context, tenantID, id string) (bool, error)

	// Agents & history
	UpsertAgent(ctx context.Context, p UpsertAgentParams) (*model.AgentConfig, bool, error)
	GetAgent(ctx context.Context, tenantID, idOrKey string) (*model.AgentConfig, error)
	GetAgentByID(ctx context.Context, agentID string) (*model.AgentConfig, error)
	ListAgents(ctx context.Context, tenantID string, opts ListAgentsOptions) (*ListAgentsResult, error)
	UpdateAgentModelIfIdle(ctx context.Context, agentID, modelStr, expectedModel string, keyScope *string, hasKeyScope bool, followsDefault bool) (*model.AgentConfig, bool, error)
	UpdateAgentSpendLimitIfIdle(ctx context.Context, agentID string, spendLimitUSD, expectedSpendLimitUSD float64) (*model.AgentConfig, bool, error)
	BeginAgentDeletion(ctx context.Context, p BeginAgentDeletionParams) (*model.AgentDeletionRecord, error)
	GetAgentDeletion(ctx context.Context, tenantID, agentID string) (*model.AgentDeletionRecord, error)
	CompleteAgentDeletion(ctx context.Context, tenantID, agentID string, now int64) error

	GetHistory(ctx context.Context, agentID string, opts HistoryQuery) (*HistoryPage, error)
	ImportHistory(ctx context.Context, agentID string, messages []model.StoredMessage, appendMode bool, compaction *CompactionInput) (imported int, alreadyImported bool, count int, err error)
	ForkAgent(ctx context.Context, p ForkAgentParams) (*model.AgentConfig, error)

	// Concurrency slots & rate limiting
	CheckRateLimit(ctx context.Context, tenantID, bucketKey string, cost float64, now int64) error
	CountBusyAgents(ctx context.Context, tenantID string, now int64) (active int, limit int, queued int, err error)
	AcquireSlot(ctx context.Context, tenantID, runID, agentID string, ttl time.Duration, now int64) error
	RenewSlot(ctx context.Context, runID string, ttl time.Duration, now int64) error
	ReleaseSlot(ctx context.Context, runID string) error

	// Runs, steers, inputs, events
	CreateRun(ctx context.Context, run model.RunRecord) (*model.RunRecord, error)
	GetRun(ctx context.Context, agentID, runID string) (*model.RunRecord, error)
	GetRunByIdempotencyKey(ctx context.Context, agentID, key string) (*model.RunRecord, error)
	ListRuns(ctx context.Context, agentID string, limit int) (activeRunID *string, runs []model.RunRecord, err error)
	QueueSteer(ctx context.Context, steer model.AgentSteer, followerRun model.RunRecord) (*model.RunRecord, error)
	CancelRun(ctx context.Context, agentID, runID string, now int64) (*model.RunRecord, error)
	AbortRuns(ctx context.Context, agentID string, keepQueued, supersedeInputs bool, now int64) (cancelled []string, err error)
	ListPendingInputRuns(ctx context.Context, agentID string) ([]model.RunRecord, error)
	RespondToInput(ctx context.Context, agentID, inputID string, p RespondInputParams) (*model.RunRecord, error)
	ListRunSteps(ctx context.Context, runID string) ([]model.RunStep, error)
	ListAgentEntries(ctx context.Context, agentID string) ([]model.AgentEntry, error)
	ListActiveAgentEntries(ctx context.Context, agentID string) ([]model.AgentEntry, error)
	GetEvents(ctx context.Context, agentID string, after int64, latest bool, runID string, limit int) (events []model.AgentEventRecord, nextAfter int64, err error)
	AppendEvent(ctx context.Context, agentID string, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error)

	// Lease fencing & durable worker claims
	ClaimRunnableRuns(ctx context.Context, limit int, now int64) ([]RunnableRun, error)
	AcquireAgentLease(ctx context.Context, agentID, ownerID string, ttl time.Duration, now int64) (model.AgentLease, error)
	RenewAgentLease(ctx context.Context, lease model.AgentLease, ttl time.Duration, now int64) (model.AgentLease, error)
	ReleaseAgentLease(ctx context.Context, lease model.AgentLease) error

	// Fenced engine state mutations (require valid lease epoch)
	BumpAgentCrashStrikesFenced(ctx context.Context, lease model.AgentLease, windowMs int64, now int64) (strikes int, err error)
	ClearAgentCrashStrikesFenced(ctx context.Context, lease model.AgentLease) error
	BeginRunFenced(ctx context.Context, lease model.AgentLease, runID, prompt, billingModel string, now int64) (*model.AgentEntry, *model.AgentEventRecord, error)
	CreateRunStepFenced(ctx context.Context, lease model.AgentLease, step model.RunStep) error
	UpdateRunStepFenced(ctx context.Context, lease model.AgentLease, step model.RunStep) error
	CommitModelTurnFenced(ctx context.Context, lease model.AgentLease, p CommitModelTurnParams) (*model.AgentEntry, error)
	CommitToolResultFenced(ctx context.Context, lease model.AgentLease, p CommitToolResultParams) (*model.AgentEntry, error)
	DrainSteersFenced(ctx context.Context, lease model.AgentLease, runID string, now int64) ([]model.AgentEntry, error)
	ParkRunForInputFenced(ctx context.Context, lease model.AgentLease, p ParkRunForInputParams) (*model.AgentEventRecord, error)
	AppendEntryFenced(ctx context.Context, lease model.AgentLease, entry model.AgentEntry) (model.AgentEntry, error)
	AppendEventFenced(ctx context.Context, lease model.AgentLease, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error)
	CommitCompactionFenced(ctx context.Context, lease model.AgentLease, entry model.AgentEntry, settlement *model.SettlementOutboxItem) (model.AgentEntry, error)
	CommitRunTerminalFenced(ctx context.Context, lease model.AgentLease, p CommitRunTerminalParams) (*model.AgentEventRecord, error)

	// Billing, ledger & durable outbox/jobs
	AddCredits(ctx context.Context, tenantID string, amountUSD float64, refID, kind, note string, now int64) (balanceUSD float64, applied bool, err error)
	GetMonthSpendUSD(ctx context.Context, tenantID string, now int64) (float64, error)
	ListLedger(ctx context.Context, tenantID string, limit int) ([]model.LedgerEntry, error)
	SettleUsage(ctx context.Context, item model.SettlementOutboxItem, now int64) (applied bool, err error)
	ClaimDueSettlements(ctx context.Context, limit int, claimDuration time.Duration, now int64) ([]model.SettlementOutboxItem, error)
	MarkSettlementDone(ctx context.Context, refID string, now int64) error
	ScheduleSettlementRetry(ctx context.Context, refID string, attempts int, nextAttemptAt int64) error
	ListPendingSettlementsForAgent(ctx context.Context, agentID string) ([]model.SettlementOutboxItem, error)

	EnqueueJob(ctx context.Context, job model.DurableJob) error
	ClaimJobs(ctx context.Context, ownerID string, limit int, lockDuration time.Duration, now int64) ([]model.DurableJob, error)
	CompleteJob(ctx context.Context, jobID string, now int64) error
	FailJob(ctx context.Context, jobID string, errMsg string, nextRunAt int64, dead bool, now int64) error
	CompleteJobFenced(ctx context.Context, jobID, ownerID string, claimSeq int64, now int64) error
	FailJobFenced(ctx context.Context, jobID, ownerID string, claimSeq int64, errMsg string, nextRunAt int64, dead bool, now int64) error
	ReconcileActiveAgents(ctx context.Context, now int64) (int, error)

	// OpenRouter pending generation costs & unresolved-model pause
	RecordPendingCost(ctx context.Context, rec model.PendingCostRecord, baseDelayMs int64) (created bool, err error)
	GetPendingCost(ctx context.Context, tenantID, refID string) (*model.PendingCostRecord, error)
	ListPendingCosts(ctx context.Context, tenantID string) ([]model.PendingCostRecord, error)
	HasUnresolvedPendingCost(ctx context.Context, tenantID, modelID string) (*model.PendingCostRecord, error)
	UpdatePendingCostAttempt(ctx context.Context, tenantID, refID string, attempts int, lastErr string, unresolvedAt *int64, now int64) error
	DeletePendingCost(ctx context.Context, tenantID, refID string) error
	ResolvePendingCost(ctx context.Context, tenantID, refID, action string, costUSD *float64, reason, operator string, now int64) error

	// Skills
	UpsertSkill(ctx context.Context, tenantID, slug string, p UpsertSkillParams) (*model.SkillRecord, error)
	GetSkill(ctx context.Context, tenantID, slug string) (*model.SkillRecord, error)
	ListSkills(ctx context.Context, tenantID, prefix, tag string) ([]model.SkillSummary, error)
	DeleteSkill(ctx context.Context, tenantID, slug string) (bool, error)

	// Schedules
	UpsertSchedule(ctx context.Context, sched model.ScheduleRecord, now int64) (*model.ScheduleRecord, error)
	ListSchedules(ctx context.Context, agentID string) ([]model.ScheduleRecord, error)
	GetSchedule(ctx context.Context, agentID, schedID string) (*model.ScheduleRecord, error)
	DeleteSchedule(ctx context.Context, agentID, schedID string) (bool, error)
	AdvanceSchedule(ctx context.Context, agentID, schedID string, nextDueAt *int64, disable bool, now int64) error

	// Unpinned Parked Waits & Signals
	MarkParkedWait(ctx context.Context, wait model.ParkedWait) error
	GetParkedWait(ctx context.Context, agentID, waitID string) (*model.ParkedWait, error)
	GetParkedWaitByInputID(ctx context.Context, agentID, inputID string) (*model.ParkedWait, error)
	ListParkedWaits(ctx context.Context, agentID string) ([]model.ParkedWait, error)
	ClearParkedWait(ctx context.Context, agentID, waitID string, keepTombstone bool) error
	UpdateParkedWait(ctx context.Context, agentID, waitID string, mutate func(*model.ParkedWait) error) (*model.ParkedWait, error)
	ParkRunForWaitFenced(ctx context.Context, lease model.AgentLease, p ParkRunForWaitParams) (*model.ParkedSignalPayload, *model.AgentEventRecord, error)
	ClearRunParkFenced(ctx context.Context, lease model.AgentLease, runID string) error
	DeliverParkedSignal(ctx context.Context, agentID, waitID, tenantID, runID string, sig model.ParkedSignalPayload, now int64) (string, *model.ParkedWait, error)
	ExpireParkedWait(ctx context.Context, agentID, waitID string, now int64) (bool, *model.ParkedWait, error)
	FailParkedWaitsBySocket(ctx context.Context, agentID, socketID, errMsg string, now int64) (int, error)
	RegisterChildRunWaiter(ctx context.Context, childRunID string, ref ChildWaiterRef) error
	PopChildRunWaiter(ctx context.Context, childRunID string) (*ChildWaiterRef, error)

	// Workflows
	CreateWorkflow(ctx context.Context, wf model.WorkflowRecord) (*model.WorkflowRecord, bool, error)
	GetWorkflow(ctx context.Context, agentID, workflowID string) (*model.WorkflowRecord, error)
	ListWorkflows(ctx context.Context, agentID, status string, limit int) ([]model.WorkflowRecord, error)
	UpdateWorkflowCAS(ctx context.Context, agentID, workflowID string, expectedEpoch int64, mutate func(*model.WorkflowRecord) error) (*model.WorkflowRecord, error)

	// Text runs dedupe
	ClaimTextRunKey(ctx context.Context, tenantID, key string, now int64) error
}

// CreateTenantParams initializes a new tenant and its initial API key.
type CreateTenantParams struct {
	TenantID         string
	Name             string
	Tier             string
	BillingMode      string
	InitialCredits   float64
	StarterCreditUSD float64
	InfraCreditUSD   float64
	MonthlyCapUSD    float64
	ConcurrencyLimit int
	RateLimitRPM     int
	KeyID            string
	KeyName          string
	KeyPrefix        string
	KeyHash          string
	Now              int64
}

// TenantSettingsPatch updates tenant settings.
type TenantSettingsPatch struct {
	HasDefaultModel bool
	DefaultModel    *string
	HasSetupState   bool
	SetupState      *string
}

// UpsertProviderKeyParams stores sealed provider credentials.
type UpsertProviderKeyParams struct {
	TenantID          string
	Scope             string
	Provider          string
	SealedAPIKey      string
	BaseURL           string
	ModelAliasesJSON  string
	SealedHeadersJSON string
	APIStyle          string
	ModelsJSON        string
	UpdatedAt         int64
}

// ProviderKeyRow is the stored row returned by Get/ListProviderKeys.
type ProviderKeyRow struct {
	TenantID          string
	Scope             string
	Provider          string
	SealedAPIKey      string
	BaseURL           string
	ModelAliasesJSON  string
	SealedHeadersJSON string
	APIStyle          string
	ModelsJSON        string
	UpdatedAt         int64
}

// UpsertAgentParams creates or updates an agent row.
type UpsertAgentParams struct {
	Config     model.AgentConfig
	CreateOnly bool
}

// ListAgentsOptions configures GET /v2/agents listing & pagination.
type ListAgentsOptions struct {
	Prefix       string
	DefinitionID string
	Order        string // "recent" | "id"
	Limit        int
	Cursor       string
	Paged        bool
}

// ListAgentsResult returns agent list items and counts.
type ListAgentsResult struct {
	Agents            []model.AgentListEntry
	NextCursor        *string
	Total             int
	Failures24hRuns   int
	Failures24hAgents int
	CountsTotal       int
	CountsNeedsInput  int
	CountsFailed      int
}

// BeginAgentDeletionParams records an async agent deletion request.
type BeginAgentDeletionParams struct {
	TenantID   string
	AgentID    string
	AgentKey   string
	DeletionID string
	KeepRepo   bool
	Now        int64
}

// HistoryQuery configures GET /v2/agents/:idOrKey/history.
type HistoryQuery struct {
	After  int64
	Before *int64
	Limit  int
}

// CompactionInput represents an imported compaction summary.
type CompactionInput struct {
	ID      string `json:"id"`
	UpToSeq int64  `json:"upToSeq"`
	Summary string `json:"summary"`
}

// HistoryPage is returned by GetHistory.
type HistoryPage struct {
	Messages   []model.StoredMessage
	Compaction *CompactionInput
	NextAfter  int64
	NextBefore *int64
}

// ForkAgentParams configures POST /v2/agents/:idOrKey/fork.
type ForkAgentParams struct {
	SourceTenantID string
	SourceAgentID  string
	NewAgentID     string
	NewKey         string
	TokenHash      string
	SealedToken    string
	AtSeq          *int64
	Instructions   *string
	ToolIdentity   *model.ToolIdentity
	Now            int64
}

// RespondInputParams resolves a pending input on a run.
type RespondInputParams struct {
	Approved *bool
	Answer   any
	Message  string
	Actor    string
	Now      int64
}

// RunnableRun identifies an active/queued run ready to be claimed by a worker.
type RunnableRun struct {
	RunID   string
	AgentID string
	Status  model.RunStatus
}

// CommitModelTurnParams atomically persists a model turn outcome.
type CommitModelTurnParams struct {
	RunID         string
	StepID        string
	AssistantText string
	ToolCalls     []model.ToolCallInvocation
	StopReason    string
	ErrorMessage  string
	Usage         model.RunUsage
	PendingTools  []model.RunStep
	Now           int64
}

// CommitToolResultParams atomically persists a tool result entry and step update.
type CommitToolResultParams struct {
	RunID       string
	StepID      string
	StepStatus  string // "completed" | "interrupted" | "failed"
	ToolCallID  string
	ToolName    string
	ResultText  string
	TextRef     *model.BlobRef
	Attachments []model.BlobRef
	IsError     bool
	ErrorText   string
	ToolSummary model.ToolCallSummary
	Now         int64
}

// ParkRunForInputParams atomically pauses a run awaiting human/client input.
type ParkRunForInputParams struct {
	RunID      string
	InputID    string
	ToolCallID string
	Kind       string // "approval" | "question"
	Prompt     map[string]any
	ExpiresAt  int64
	Usage      model.RunUsage
	Now        int64
}

// CommitRunTerminalParams atomically settles a run as terminal, enqueues billing,
// records a durable event, and releases its concurrency slot.
type CommitRunTerminalParams struct {
	RunID            string
	Status           model.RunStatus
	Text             string
	OutputJSON       json.RawMessage
	Usage            model.RunUsage
	Error            *model.RunErrorShape
	Settlement       *model.SettlementOutboxItem
	EventType        string
	EventData        map[string]any
	ClearCrashStrike bool
	Now              int64
}

// UpsertSkillParams creates or updates a tenant skill.
type UpsertSkillParams struct {
	Name        string
	Description string
	Tags        []string
	Markdown    string
	Files       map[string]string
	Now         int64
}

// ParkRunForWaitParams atomically parks a running agent turn on an external wait (releasing the concurrency slot).
type ParkRunForWaitParams struct {
	RunID       string
	WaitID      string
	Kind        string
	StepID      string
	ToolCallID  string
	ToolName    string
	ExpiresAt   int64
	NextPollAt  int64
	PollJobKind string // optional: e.g. "mcp_task_poll"; empty defaults to "park_timeout" at ExpiresAt
	Usage       model.RunUsage
	Now         int64
}

// ChildWaiterRef links a child run ID back to its parked parent run or workflow wait.
type ChildWaiterRef struct {
	ParentAgentID    string `json:"parentAgentId"`
	ParentTenantID   string `json:"parentTenantId"`
	ParentRunID      string `json:"parentRunId,omitempty"`
	ParentWorkflowID string `json:"parentWorkflowId,omitempty"`
	WaitID           string `json:"waitId"`
}
