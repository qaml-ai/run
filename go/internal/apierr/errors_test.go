package apierr

import "testing"

func TestWorkerErrorParity(t *testing.T) {
	for code, want := range map[string]CodeInfo{
		"workflow_timeout":           {Status: 504, Retryable: true},
		"agent_exists":               {Status: 409},
		"workflow_replay_divergence": {Status: 422},
		"tool_identity_unavailable":  {Status: 503, Retryable: true},
	} {
		e := New(code, "test")
		if e.Status != want.Status || e.Retryable != want.Retryable {
			t.Errorf("%s: %+v", code, e)
		}
	}
}
