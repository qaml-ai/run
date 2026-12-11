// Package apierr defines the canonical v2 API error codes, HTTP status
// mapping, and JSON error envelope writer matching v2/worker/src/lib/error-codes.ts.
package apierr

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
)

// CodeInfo describes the HTTP status and retryability of a canonical error code.
type CodeInfo struct {
	Status    int
	Retryable bool
}

// Codes maps canonical API error codes to their HTTP status and retryability.
// Kept aligned with v2/worker/src/lib/error-codes.ts.
var Codes = map[string]CodeInfo{
	"unauthorized":               {Status: http.StatusUnauthorized},
	"forbidden":                  {Status: http.StatusForbidden},
	"access_required":            {Status: http.StatusForbidden},
	"invalid_request":            {Status: http.StatusBadRequest},
	"invalid_json":               {Status: http.StatusBadRequest},
	"invalid_cursor":             {Status: http.StatusBadRequest},
	"invalid_actor":              {Status: http.StatusBadRequest},
	"invalid_amount":             {Status: http.StatusBadRequest},
	"invalid_approval":           {Status: http.StatusBadRequest},
	"invalid_at_commit":          {Status: http.StatusBadRequest},
	"invalid_attachments":        {Status: http.StatusBadRequest},
	"invalid_credentials":        {Status: http.StatusBadRequest},
	"invalid_credit_ref":         {Status: http.StatusBadRequest},
	"invalid_environment":        {Status: http.StatusBadRequest},
	"invalid_spend_limit":        {Status: http.StatusBadRequest},
	"invalid_webhook_url":        {Status: http.StatusBadRequest},
	"confirmation_required":      {Status: http.StatusBadRequest},
	"not_found":                  {Status: http.StatusNotFound},
	"method_not_allowed":         {Status: http.StatusMethodNotAllowed},
	"deadline_exceeded":          {Status: http.StatusRequestTimeout, Retryable: true},
	"conflict":                   {Status: http.StatusConflict},
	"cas_conflict":               {Status: http.StatusConflict, Retryable: true},
	"idempotency_conflict":       {Status: http.StatusConflict},
	"duplicate_request":          {Status: http.StatusConflict},
	"cannot_revoke_active_key":   {Status: http.StatusConflict},
	"payload_too_large":          {Status: http.StatusRequestEntityTooLarge},
	"request_too_large":          {Status: http.StatusRequestEntityTooLarge},
	"rate_limited":               {Status: http.StatusTooManyRequests, Retryable: true},
	"concurrency_limit_exceeded": {Status: http.StatusTooManyRequests, Retryable: true},
	"admission_queue_full":       {Status: http.StatusTooManyRequests, Retryable: true},
	"admission_queue_timeout":    {Status: http.StatusRequestTimeout, Retryable: true},

	"tenant_not_found":     {Status: http.StatusNotFound},
	"tenant_suspended":     {Status: http.StatusForbidden},
	"missing_tenant":       {Status: http.StatusBadRequest},
	"vault_secret_missing": {Status: http.StatusServiceUnavailable},
	"vault_key_missing":    {Status: http.StatusInternalServerError},

	"definition_exists":     {Status: http.StatusPreconditionFailed},
	"definition_not_found":  {Status: http.StatusNotFound},
	"environment_not_found": {Status: http.StatusNotFound},

	"agent_not_found":             {Status: http.StatusNotFound},
	"agent_not_initialized":       {Status: http.StatusNotFound},
	"agent_exists":                {Status: http.StatusConflict},
	"agent_busy":                  {Status: http.StatusConflict, Retryable: true},
	"agent_deleting":              {Status: http.StatusConflict},
	"agent_deleted":               {Status: http.StatusConflict},
	"agent_seeding":               {Status: http.StatusConflict},
	"deletion_not_found":          {Status: http.StatusNotFound},
	"deletion_keep_repo_conflict": {Status: http.StatusConflict},
	"redacted_value_unmatched":    {Status: http.StatusBadRequest},
	"dockerfile_unmapped":         {Status: http.StatusBadRequest},

	"run_not_found":             {Status: http.StatusNotFound},
	"run_changed":               {Status: http.StatusConflict},
	"task_running":              {Status: http.StatusConflict},
	"fork_point_invalid":        {Status: http.StatusNotFound},
	"fork_point_running":        {Status: http.StatusConflict},
	"fork_source_deleted":       {Status: http.StatusConflict},
	"fork_cross_tenant_refused": {Status: http.StatusForbidden},

	"input_not_found":               {Status: http.StatusNotFound},
	"input_actor_mismatch":          {Status: http.StatusForbidden},
	"input_already_resolved":        {Status: http.StatusConflict},
	"input_closed":                  {Status: http.StatusConflict},
	"input_expired":                 {Status: http.StatusGone},
	"input_answer_too_large":        {Status: http.StatusRequestEntityTooLarge},
	"tool_identity_unavailable":     {Status: http.StatusServiceUnavailable, Retryable: true},
	"invalid_callback_token":        {Status: http.StatusUnauthorized},
	"skill_not_found":               {Status: http.StatusNotFound},
	"invalid_skill":                 {Status: http.StatusBadRequest},
	"invalid_skill_slug":            {Status: http.StatusBadRequest},
	"schedule_not_found":            {Status: http.StatusNotFound},
	"workflow_timeout":              {Status: http.StatusGatewayTimeout, Retryable: true},
	"workflow_not_found":            {Status: http.StatusNotFound},
	"workflow_replay_divergence":    {Status: http.StatusUnprocessableEntity},
	"workflow_prelude_mismatch":     {Status: http.StatusConflict},
	"workflow_resume_limit":         {Status: http.StatusUnprocessableEntity},
	"workflow_budget_exceeded":      {Status: http.StatusPaymentRequired},
	"workflow_runtime_incompatible": {Status: http.StatusConflict},
	"budget_required":               {Status: http.StatusBadRequest},
	"invalid_task_id":               {Status: http.StatusBadRequest},
	"mcp_auth_expired":              {Status: http.StatusForbidden},
	"mcp_task_limit_exceeded":       {Status: http.StatusTooManyRequests, Retryable: true},
	"invalid_mcp_audience":          {Status: http.StatusBadRequest},
	"tool_call_closed":              {Status: http.StatusGone},
	"tool_denied":                   {Status: http.StatusForbidden},
	"tool_not_enabled":              {Status: http.StatusForbidden},
	"tool_timeout":                  {Status: http.StatusGatewayTimeout, Retryable: true},
	"client_tool_declined":          {Status: http.StatusForbidden},
	"url_not_allowed":               {Status: http.StatusForbidden},

	"unknown_model":           {Status: http.StatusBadRequest},
	"model_provider_required": {Status: http.StatusBadRequest},
	"model_not_found":         {Status: http.StatusBadRequest},
	"model_unavailable":       {Status: http.StatusBadRequest},
	"model_retired":           {Status: http.StatusBadRequest},
	"model_price_unknown":     {Status: http.StatusBadRequest},
	"model_context_unknown":   {Status: http.StatusBadRequest},
	"model_changed":           {Status: http.StatusConflict},
	"model_required":          {Status: http.StatusConflict},
	"model_error":             {Status: http.StatusBadGateway},
	"missing_provider_key":    {Status: http.StatusServiceUnavailable},
	"model_key_missing":       {Status: http.StatusServiceUnavailable},
	"model_cost_unresolved":   {Status: http.StatusServiceUnavailable, Retryable: true},
	"compaction_failed":       {Status: http.StatusBadGateway},
	"context_too_large":       {Status: http.StatusBadRequest},
	"output_schema_invalid":   {Status: http.StatusUnprocessableEntity},
	"runaway_output":          {Status: http.StatusBadGateway},

	"insufficient_credits": {Status: http.StatusPaymentRequired},
	"monthly_cap_exceeded": {Status: http.StatusPaymentRequired},
	"spend_limit":          {Status: http.StatusPaymentRequired},
	"spend_limit_exceeded": {Status: http.StatusPaymentRequired},
	"spend_limit_changed":  {Status: http.StatusConflict},
	"settlement_failed":    {Status: http.StatusServiceUnavailable, Retryable: true},
	"settlement_pending":   {Status: http.StatusServiceUnavailable, Retryable: true},

	"repo_not_found":        {Status: http.StatusNotFound},
	"file_not_found":        {Status: http.StatusNotFound},
	"owner_unavailable":     {Status: http.StatusServiceUnavailable, Retryable: true},
	"owner_outcome_unknown": {Status: http.StatusGatewayTimeout, Retryable: false},
	"internal_error":        {Status: http.StatusInternalServerError},
}

// Error is a structured API error serialized as { "error": { ... } }.
type Error struct {
	Status            int    `json:"-"`
	Code              string `json:"code"`
	Message           string `json:"message"`
	Retryable         bool   `json:"-"`
	RetryAfterSeconds *int   `json:"retryAfterSeconds,omitempty"`
	UnavailableReason string `json:"unavailableReason,omitempty"`
	Replacement       string `json:"replacement,omitempty"`
	ProviderError     string `json:"providerError,omitempty"`
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	return e.Code + ": " + e.Message
}

// New constructs an Error using the status registered for code (default 500).
func New(code, message string) *Error {
	info, ok := Codes[code]
	status := info.Status
	if !ok || status == 0 {
		status = http.StatusInternalServerError
	}
	return &Error{
		Status:    status,
		Code:      code,
		Message:   message,
		Retryable: info.Retryable,
	}
}

// WithStatus constructs an Error with an explicit HTTP status override.
func WithStatus(status int, code, message string) *Error {
	info := Codes[code]
	return &Error{
		Status:    status,
		Code:      code,
		Message:   message,
		Retryable: info.Retryable,
	}
}

// WriteJSON writes the standard v2 error envelope to w.
func WriteJSON(w http.ResponseWriter, err error) {
	var apiErr *Error
	if !errors.As(err, &apiErr) {
		apiErr = &Error{
			Status:  http.StatusInternalServerError,
			Code:    "internal_error",
			Message: err.Error(),
		}
	}
	if apiErr.RetryAfterSeconds != nil && *apiErr.RetryAfterSeconds > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(*apiErr.RetryAfterSeconds))
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(apiErr.Status)
	_ = json.NewEncoder(w).Encode(struct {
		Error *Error `json:"error"`
	}{Error: apiErr})
}
