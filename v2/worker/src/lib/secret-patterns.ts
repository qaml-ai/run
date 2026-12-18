const NON_CR_LIVE_PATTERNS =
  /\b(?:(?:cr_repo|agt_tok|whsec|CRAK|aro|github_pat|[sr]k_(?:live|test)|gh[pous])_[A-Za-z0-9_.-]+|(?:AKIA|ASIA)[0-9A-Z]{16}|sk-[a-z0-9_-]+)/gi;
const ALL_TOKEN_PATTERNS =
  /\b(?:(?:cr_live|cr_repo|agt_tok|whsec|CRAK|aro|github_pat|[sr]k_(?:live|test)|gh[pous])_[A-Za-z0-9_.-]+|(?:AKIA|ASIA)[0-9A-Z]{16}|sk-[a-z0-9_-]+)/gi;

export function redactSecretPatterns(text: string, opts?: { preserveCrLive?: boolean }): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[^\s,;"'<>]+/gi, "$1 [redacted]")
    .replace(opts?.preserveCrLive ? NON_CR_LIVE_PATTERNS : ALL_TOKEN_PATTERNS, "[redacted]")
    // Split at the first colon. This avoids retrying every colon in a password as a separator.
    .replace(/\b(?:postgres(?:ql)?:\/\/|https?:\/\/[^\s/?#:]*:[^\s/?#]*@)[^\s"'<>]+/gi, "[redacted]")
    .replace(/\/console\/invite\/[^\s"'<>#?&]+/g, "/console/invite/[redacted]");
}
