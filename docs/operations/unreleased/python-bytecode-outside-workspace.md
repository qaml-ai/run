### Workspaces: Python bytecode is no longer committed

Sandboxes now set `PYTHONPYCACHEPREFIX` to the VM's cache directory, beside the workspace (where the pip and npm
download caches already are). `.pyc` files no longer land in `__pycache__` directories in the workspace, so they are
never committed: a `pip install` of requests, numpy and pandas into a workspace venv commits about a third fewer files
and bytes.

- Python rebuilds bytecode on import when it is missing, so a new VM compiles only the modules it imports (`import
  pandas` once per VM: about 3 s on `standard-2`). The image's standard library comes precompiled.
- An agent or environment that sets `PYTHONPYCACHEPREFIX` itself keeps its own value.
- Needs the new camelFS container image. No API change.
