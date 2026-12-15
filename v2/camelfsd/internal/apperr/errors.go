package apperr

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
)

type Code string

const (
	CodeNotFound       Code = "not_found"
	CodeVMStopped      Code = "vm_stopped"
	CodeVMLost         Code = "vm_lost"
	CodeCASConflict    Code = "cas_conflict"
	CodeRefLeased      Code = "ref_leased"
	CodeInvalidRequest Code = "invalid_request"
	CodeUnauthorized   Code = "unauthorized"
	CodeInternal       Code = "internal"
)

type Error struct {
	Code    Code
	Status  int
	Message string
	Err     error
}

func (e *Error) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("%s: %s (%v)", e.Code, e.Message, e.Err)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func (e *Error) Unwrap() error {
	return e.Err
}

func NotFound(msg string) *Error {
	return &Error{Code: CodeNotFound, Status: http.StatusNotFound, Message: msg}
}

func NotFoundf(format string, args ...any) *Error {
	return NotFound(fmt.Sprintf(format, args...))
}

func VMStopped(vmID string) *Error {
	return &Error{Code: CodeVMStopped, Status: http.StatusGone, Message: fmt.Sprintf("vm %q has stopped", vmID)}
}

func VMLost(vmID string) *Error {
	return &Error{
		Code: CodeVMLost, Status: http.StatusGone,
		Message: fmt.Sprintf("vm %q was lost. An interrupted command may have run. A new VM starts from the last committed workspace", vmID),
	}
}

func CASConflict(msg string) *Error {
	return &Error{Code: CodeCASConflict, Status: http.StatusConflict, Message: msg}
}

func CASConflictf(format string, args ...any) *Error {
	return CASConflict(fmt.Sprintf(format, args...))
}

func WorkspaceInUse(lineage, ref, holder, vmID string) *Error {
	slog.Info("camelfs_ref_leased", "lineage", lineage, "ref", ref, "holder", holder, "vmId", vmID)
	return &Error{
		Code: CodeRefLeased, Status: http.StatusConflict,
		Message: "The workspace VM is currently in use by another agent. Retry shortly or use a separate branch or workspace.",
	}
}

func StaleLease(lineage, ref string, expected, current int64) *Error {
	slog.Info("camelfs_stale_lease", "lineage", lineage, "ref", ref, "expected", expected, "current", current)
	return &Error{Code: CodeRefLeased, Status: http.StatusConflict, Message: "The workspace lease changed. Refresh the lease before retrying."}
}

func InvalidRequest(msg string) *Error {
	return &Error{Code: CodeInvalidRequest, Status: http.StatusBadRequest, Message: msg}
}

func InvalidRequestf(format string, args ...any) *Error {
	return InvalidRequest(fmt.Sprintf(format, args...))
}

func Unauthorized(msg string) *Error {
	return &Error{Code: CodeUnauthorized, Status: http.StatusUnauthorized, Message: msg}
}

func Forbidden(msg string) *Error {
	return &Error{Code: CodeUnauthorized, Status: http.StatusForbidden, Message: msg}
}

func Internal(msg string, err error) *Error {
	return &Error{Code: CodeInternal, Status: http.StatusInternalServerError, Message: msg, Err: err}
}

func As(err error) (*Error, bool) {
	var ae *Error
	if errors.As(err, &ae) {
		return ae, true
	}
	return nil, false
}

func IsCode(err error, code Code) bool {
	ae, ok := As(err)
	return ok && ae.Code == code
}
