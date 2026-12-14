### Bash timeouts now point out malformed heredoc terminators

If a command times out with an unclosed heredoc, the bash tool flags a line like `PY > /dev/null`
and explains that `PY` must be alone on its line. Put the redirection on the opening command instead.
Commands and timeout durations are unchanged.
