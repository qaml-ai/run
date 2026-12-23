// Package workflow implements deterministic JS workflow and codemode execution
// on QuickJS-NG in WASM (wazero) with S3 CAS step caching, journaled virtual clock/PRNG, and unpinned parking.
package workflow

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

const (
	MaxWorkflowCodeBytes = 512 * 1024
	MaxChildrenHard      = 64
	MaxPhases            = 64
	MaxTimeoutSeconds    = 86400
	MaxResumeAttempts    = 5
	DefaultSleepParkMs   = 2000
	DefaultSleepMaxMs    = 10000
	MaxWorkflowWallMs    = 6 * 60 * 60 * 1000
)

// Issue describes a syntax, lint, or option validation error/warning.
type Issue struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Line    int    `json:"line,omitempty"`
	FixHint string `json:"fixHint,omitempty"`
}

// ValidateOptions carries optional start parameters validated alongside code.
type ValidateOptions struct {
	Code           string      `json:"code"`
	Name           string      `json:"name,omitempty"`
	Description    *string     `json:"description,omitempty"`
	Phases         []PhaseSpec `json:"phases,omitempty"`
	TimeoutSeconds *int        `json:"timeoutSeconds,omitempty"`
	MaxChildren    *int        `json:"maxChildren,omitempty"`
	IdempotencyKey string      `json:"idempotencyKey,omitempty"`
	BudgetUSD      *float64    `json:"budgetUsd,omitempty"`
}

// PhaseSpec declares an optional workflow phase on start/validate.
type PhaseSpec struct {
	ID          string  `json:"id,omitempty"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}

// ValidateResult matches POST /v2/workflows/validate response shape.
type ValidateResult struct {
	Valid    bool     `json:"valid"`
	Errors   []Issue  `json:"errors"`
	Warnings []Issue  `json:"warnings"`
	Methods  []string `json:"methods"`
}

var wfHintMethods = map[string]string{
	"wait":       "use wf.sleep(ms) for pauses",
	"delay":      "use wf.sleep(ms)",
	"sleepMs":    "use wf.sleep(ms)",
	"exec":       "use wf.bash(command, { timeoutSeconds })",
	"shell":      "use wf.bash(command, { timeoutSeconds })",
	"sh":         "use wf.bash(command, { timeoutSeconds })",
	"runCommand": "use wf.bash(command, { timeoutSeconds })",
	"spawn":      "use wf.run(target, prompt, opts)",
	"delegate":   "use wf.run(target, prompt, opts)",
	"subagent":   "use wf.run(target, prompt, opts)",
	"all":        "use wf.parallel(tasks) or wf.map(items, fn)",
	"fanOut":     "use wf.map(items, (item, i, itemWf) => ...)",
	"forEach":    "use wf.map(items, (item, i, itemWf) => ...)",
	"stage":      "use wf.phase(name, fn)",
}

var wfCallRe = regexp.MustCompile(`\b(?:wf|camelrun)\.([A-Za-z_][A-Za-z0-9_]*)\b`)

// SupportedMethods lists all valid `wf.*` workflow methods.
var SupportedMethods = []string{
	"agent", "askHuman", "bash", "commit", "map", "parallel", "phase", "run", "sleep", "step", "tool",
}

// Validate compiles and lints a workflow script and its start options without executing anything.
func Validate(opts ValidateOptions) ValidateResult {
	return (&Engine{}).Validate(context.Background(), opts)
}

func (e *Engine) Validate(ctx context.Context, opts ValidateOptions) ValidateResult {
	var errs []Issue
	var warns []Issue

	code := opts.Code
	if strings.TrimSpace(code) == "" {
		errs = append(errs, Issue{
			Code:    "code_required",
			Message: "`code` is required: the body of an async function with wf in scope",
			FixHint: "send the script as a string in `code`",
		})
	} else if len(code) > MaxWorkflowCodeBytes {
		errs = append(errs, Issue{
			Code:    "code_too_large",
			Message: fmt.Sprintf("The script is over %d bytes", MaxWorkflowCodeBytes),
			FixHint: "move large data payloads out of the script",
		})
	} else {
		wrapped := "(async function(wf, camelrun) {\n" + code + "\n})"
		if err := e.validateWorkflowSyntaxCtx(ctx, wrapped); err != nil {
			errs = append(errs, Issue{
				Code:    "syntax_error",
				Message: err.Error(),
				FixHint: "fix the JavaScript syntax error in `code`",
			})
		}

		// Lint wf.<method> calls
		supportedSet := make(map[string]bool, len(SupportedMethods))
		for _, m := range SupportedMethods {
			supportedSet[m] = true
		}
		for lineIdx, line := range strings.Split(code, "\n") {
			for _, match := range wfCallRe.FindAllStringSubmatch(line, -1) {
				method := match[1]
				if !supportedSet[method] {
					hint := wfHintMethods[method]
					if hint == "" {
						hint = "use one of: wf." + strings.Join(SupportedMethods, ", wf.")
					}
					errs = append(errs, Issue{
						Code:    "unknown_wf_method",
						Message: fmt.Sprintf("wf.%s is not a valid workflow method", method),
						Line:    lineIdx + 1,
						FixHint: hint,
					})
				}
			}
		}
	}

	if len(opts.Name) > 128 {
		errs = append(errs, Issue{Code: "invalid_request", Message: "`name` must be at most 128 characters"})
	}
	if opts.Description != nil && len(*opts.Description) > 512 {
		errs = append(errs, Issue{Code: "invalid_request", Message: "`description` must be at most 512 characters"})
	}
	if len(opts.Phases) > MaxPhases {
		errs = append(errs, Issue{Code: "invalid_request", Message: fmt.Sprintf("`phases` must contain at most %d items", MaxPhases)})
	}
	if opts.TimeoutSeconds != nil && (*opts.TimeoutSeconds < 1 || *opts.TimeoutSeconds > MaxTimeoutSeconds) {
		errs = append(errs, Issue{Code: "invalid_request", Message: fmt.Sprintf("`timeoutSeconds` must be between 1 and %d", MaxTimeoutSeconds)})
	}
	if opts.MaxChildren != nil && (*opts.MaxChildren < 1 || *opts.MaxChildren > MaxChildrenHard) {
		errs = append(errs, Issue{Code: "invalid_request", Message: fmt.Sprintf("`maxChildren` must be between 1 and %d", MaxChildrenHard)})
	}
	if len(opts.IdempotencyKey) > 200 {
		errs = append(errs, Issue{Code: "invalid_request", Message: "`idempotencyKey` must be at most 200 characters"})
	}
	if opts.BudgetUSD != nil && *opts.BudgetUSD <= 0 {
		errs = append(errs, Issue{Code: "invalid_request", Message: "`budgetUsd` must be positive"})
	}

	if errs == nil {
		errs = []Issue{}
	}
	if warns == nil {
		warns = []Issue{}
	}
	return ValidateResult{
		Valid:    len(errs) == 0,
		Errors:   errs,
		Warnings: warns,
		Methods:  SupportedMethods,
	}
}
