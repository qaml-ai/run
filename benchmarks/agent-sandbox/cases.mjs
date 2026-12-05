// The benchmark's cases. Each one is an environment configuration plus one shell command the agent is asked to run.
// A case passes when the command's output contains `expect`. Every `expect` is computed by the shell (`$((40+2))`)
// or printed by the installed program, so it never appears in the prompt itself: a model that echoes the command
// back, or invents an answer, cannot pass.
//
// `apt` cases install system packages through each vendor's own environment `packages` field, so they measure the
// vendor's environment build. The other cases have no packages: they measure boot, and the sandbox's own network
// and CPU for the work customers most often do in a fresh sandbox (pip, npm, git).
//
// `network`:
//   "open"    — unrestricted egress (Anthropic `unrestricted`, OpenAI `enabled`).
//   "limited" — egress only to package managers plus one host unique to this run (Anthropic `limited` with
//               `allow_package_managers`, OpenAI `restricted` with that host in `allowed_domains`). The unique host
//               makes every run's environment configuration new on every vendor, so no vendor can serve a build it
//               made for an earlier run of this benchmark. A customer creating a new environment gets the same.
export const CASES = {
  plain: {
    title: "Plain boot",
    description: "No packages: create an environment, then `echo` in a new session.",
    network: "open",
    apt: [],
    cmd: "echo plain-$((40+2))",
    expect: "plain-42",
  },
  apt_small: {
    title: "apt: units",
    description: "One small Debian package (`units`, ~1 MB) installed by the environment.",
    network: "limited",
    apt: ["units"],
    cmd: "units -t '1 mile' km",
    expect: "1.609344",
  },
  apt_large: {
    title: "apt: texlive-latex-base",
    description: "A large Debian package with many dependencies (`texlive-latex-base`) installed by the environment.",
    network: "limited",
    apt: ["texlive-latex-base"],
    cmd: "pdflatex --version | head -1",
    expect: "pdfTeX",
  },
  pip: {
    title: "pip install",
    description: "`pip install requests numpy pandas` into a fresh target directory, then import them.",
    network: "open",
    apt: [],
    // --target installs fresh even where an image already ships these packages, so every vendor downloads and
    // unpacks the same wheels. PIP_BREAK_SYSTEM_PACKAGES is ignored by pip versions that predate PEP 668. A new
    // mktemp directory rather than `rm -rf`: OpenAI's shell tool refuses commands containing `rm -rf`.
    cmd:
      "d=$(mktemp -d) && PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install --quiet --disable-pip-version-check " +
      "--target \"$d\" requests numpy pandas && PYTHONPATH=\"$d\" python3 -c 'import requests, numpy, pandas' " +
      "&& echo pip-$((40+2))",
    expect: "pip-42",
  },
  npm: {
    title: "npm install",
    description: "`npm install express lodash typescript` into a new project, then require them.",
    network: "open",
    apt: [],
    cmd:
      "cd \"$(mktemp -d)\" && npm init -y >/dev/null && " +
      "npm install --no-audit --no-fund --silent express lodash typescript && " +
      "node -e \"require('express'); require('lodash'); require('typescript')\" && echo npm-$((40+2))",
    expect: "npm-42",
  },
  git: {
    title: "git clone",
    description: "Full-history `git clone` of a mid-size public repository (github.com/pallets/flask).",
    network: "open",
    apt: [],
    cmd:
      "d=$(mktemp -d) && git clone --quiet https://github.com/pallets/flask.git \"$d/flask\" && " +
      "test -f \"$d/flask/pyproject.toml\" && echo git-$((40+2))",
    expect: "git-42",
  },
};

export const SYSTEM_PROMPT =
  "You are a benchmark harness. Run the exact shell command the user gives with your shell tool, once, without " +
  "changing it, then reply with its output.";

export const userPrompt = (cmd) => `Run this command:\n\n${cmd}`;
