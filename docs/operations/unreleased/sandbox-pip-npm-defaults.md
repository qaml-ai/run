### Sandbox: pip no longer byte-compiles what it installs, and pip and npm skip their version checks

Every VM's shell now sets four package manager defaults:

- `PIP_COMPILE=false`. pip byte-compiled every module it installed, on one vCPU. `pip install requests numpy
  pandas` from local wheels took 15.0 s with compilation and 3.0 s without, measured on a production VM on
  2026-12-04. Python now compiles a module the first time it is imported, and only that module: the first `import
  requests, numpy, pandas` took 2.5 s instead of 0.75 s, so the pair took 5.5 s instead of 15.7 s. uv does not compile
  by default either. `pip install --compile` still compiles.
- `PIP_DISABLE_PIP_VERSION_CHECK=1` and `npm_config_update_notifier=false`. These drop the request that asks whether
  a newer pip or npm exists.
- `npm_config_fund=false`. This drops the funding message after every install.

An environment's `env` or the agent's own variables still win (for example `PIP_COMPILE=true`).

#### Config changes

None. The change ships in the camelFS container image (`v2/camelfsd`).
