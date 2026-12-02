package main

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"
	"testing"
	"time"
)

// A model step can run file tools (edit, write, read, grep) while a bash command is still running in the same VM: the
// Worker's write lands as /apply_ops and its commit as /collect_delta while /exec waits on the shell. None of those
// calls may disturb the running command, and the command's own exit status must come back unchanged. An exit of 129
// is then the program's own (git-style usage exits are 129), not a hangup from camelRun: a real SIGHUP death of a
// foreground command is also reported by bash on stderr ("Hangup"), which the tool output carries.
func TestFileToolsDuringExecKeepTheCommandsExitStatus(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = false // a local test must not pause or scan unrelated uid-1000 processes
	const vm = "vm_concurrent_tools"
	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	sess, _ := d.getSession(vm)

	put := func(content string) map[string]any {
		return map[string]any{"vmId": vm, "ops": []any{map[string]any{"kind": "put", "path": "notes.txt", "base64": base64.StdEncoding.EncodeToString([]byte(content))}}}
	}
	if code, out := daemonCall(t, d.handleApplyOps, "/apply_ops", put("value=0\n")); code != http.StatusOK {
		t.Fatalf("seed: %d %v", code, out)
	}
	tools := []struct {
		name string
		call func() int
	}{
		{"edit (apply_ops)", func() int { c, _ := daemonCall(t, d.handleApplyOps, "/apply_ops", put("value=1\n")); return c }},
		{"commit (collect_delta)", func() int {
			c, _ := daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
			return c
		}},
		{"read", func() int {
			c, _ := daemonCall(t, d.handleReadFile, "/read_file", map[string]any{"vmId": vm, "path": "notes.txt"})
			return c
		}},
		{"grep", func() int {
			c, _ := daemonCall(t, d.handleGrepFiles, "/grep_files", map[string]any{"vmId": vm, "pattern": "value"})
			return c
		}},
		{"ls", func() int {
			c, _ := daemonCall(t, d.handleListFiles, "/list_files", map[string]any{"vmId": vm, "recursive": true})
			return c
		}},
	}
	commands := []struct {
		script, stdout string
		exit           int
	}{
		{"sleep 1; echo check ok; echo explain ok", "check ok\nexplain ok\n", 0},
		{"sleep 1 | cat; echo check ok; (exit 129)", "check ok\n", 129},
		{"(sleep 1; echo child ok) & wait; echo parent ok", "child ok\nparent ok\n", 0},
	}
	for _, tool := range tools {
		for _, cmd := range commands {
			type result struct {
				res *execResp
				err error
			}
			done := make(chan result, 1)
			go func() {
				res, err := sess.shell.Exec(context.Background(), cmd.script, "/workspace", nil, 30)
				done <- result{res, err}
			}()
			time.Sleep(300 * time.Millisecond) // the command is running
			if code := tool.call(); code != http.StatusOK {
				t.Errorf("%s during %q: HTTP %d", tool.name, cmd.script, code)
			}
			select {
			case r := <-done:
				if r.err != nil {
					t.Fatalf("%s during %q: exec error %v", tool.name, cmd.script, r.err)
				}
				if r.res.ExitCode != cmd.exit || r.res.Stdout != cmd.stdout || strings.Contains(r.res.Stderr, "Hangup") {
					t.Errorf("%s during %q: exit %d stdout %q stderr %q, want exit %d stdout %q",
						tool.name, cmd.script, r.res.ExitCode, r.res.Stdout, r.res.Stderr, cmd.exit, cmd.stdout)
				}
			case <-time.After(20 * time.Second):
				t.Fatalf("%s during %q: exec did not return", tool.name, cmd.script)
			}
		}
	}

}
