"""Unit tests for camelrun_native.run and camelrun_native.bridge (stdlib only, no network)."""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

BRIDGE_ROOT = Path(__file__).resolve().parent.parent
if str(BRIDGE_ROOT) not in sys.path:
    sys.path.insert(0, str(BRIDGE_ROOT))

from camelrun_native import bridge as B  # noqa: E402
from camelrun_native import run as R  # noqa: E402


class TestSize(unittest.TestCase):
    def test_survey_classifies_custom_maxima_and_excess(self):
        from scripts.survey import classify

        row = dict(gpus=0, cpus=8, memory_mb=24576, storage_mb=40000, base="debian:trixie",
                   family="debian", privileged=False, devices=False, caps=[], sidecars=[], mm_conda=False,
                   unsupported=[], system_writes=[], build_from_source=[], copy_mb=0, py_mismatch=None,
                   rk_worker=False, py_redirect=False, internet_off=False, verifier_net=[], sol_apt=False)
        self.assertEqual(classify(row), ("A", []))
        for field in ("cpus", "memory_mb", "storage_mb"):
            bucket, reasons = classify({**row, field: row[field] + 1})
            self.assertEqual(bucket, "C")
            self.assertEqual(len(reasons), 1)

    def test_larger_sizes_require_opt_in(self):
        self.assertEqual(B.pick_size(1, 2048), ("standard-2", None))
        self.assertEqual(B.pick_size(4, 12288, 20000, custom=True), ("standard-4", None))
        name, note = B.pick_size(8, 24576, 40000)
        self.assertEqual(name, "standard-4")
        self.assertIn("--custom-size", note)
        self.assertEqual(B.pick_size(8, 24576, 40000, custom=True),
                         ({"vcpu": 8, "memoryMib": 24576, "diskMb": 40000}, None))
        self.assertEqual(B.pick_size(1, 2048, 20001, custom=True),
                         ({"vcpu": 1, "memoryMib": 6144, "diskMb": 20001}, None))
        for resources in [(9, 2048, 12000), (2, 24577, 12000), (2, 2048, 40001)]:
            with self.assertRaisesRegex(ValueError, "maximum"):
                B.pick_size(*resources, custom=True)


class TestAgentKey(unittest.TestCase):
    def test_same_second_same_task_keys_differ_and_fit_limits(self):
        fixed_now = 1_765_300_000.42
        k1 = R.make_agent_key("interleaved-vigenere", "agent", now=fixed_now)
        k2 = R.make_agent_key("interleaved-vigenere", "agent", now=fixed_now)
        self.assertNotEqual(k1, k2)
        for k in (k1, k2):
            self.assertRegex(k, r"^bn-interleaved-vigenere-agent-\d+-[0-9a-f]{6}$")
            self.assertLessEqual(len(k), 64)

    def test_long_task_name_stays_within_key_length_limit(self):
        long_task = "extremely-long-benchmark-task-name-with-lots-of-segments-0123456789"
        k = R.make_agent_key(long_task, "oracle", now=1_765_399_999.0)
        self.assertRegex(k, r"^[a-z0-9-]+$")
        self.assertLessEqual(len(k), 64)

    def test_main_same_second_runs_generate_distinct_agent_keys(self):
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            task_dir = td_path / "task"
            task_dir.mkdir()
            (task_dir / "task.toml").write_text("[agent]\ntimeout_sec = 2.0\n")
            out_dir = td_path / "out"
            plan = types.SimpleNamespace(
                task="interleaved-vigenere",
                instance="standard-4",
                notes=[],
                unsupported=[],
                sandbox={"packages": {"system": []}, "setup": [], "env": {}, "layout": {}, "files": []},
                bootstrap=[],
                seeds=[],
                verifier_bootstrap=[],
                verifier_seeds=[],
                verifier_fresh=[],
                shadowed=[],
                artifacts=[],
                verifier_prefix="",
                workdir="/app",
                instruction="solve",
                verifier_timeout=1,
                translate_s=0,
            )

            seen_puts: list[str] = []

            def fake_call(method, path, body=None, timeout=900):
                if path == "/v2/repos":
                    return {"repoId": "repo_x"}
                if method == "PUT" and path.startswith("/v2/agents/"):
                    seen_puts.append(path.removeprefix("/v2/agents/"))
                    return {"id": "agt_x"}
                if method == "POST" and path.endswith("/runs"):
                    return {
                        "id": "run_x",
                        "status": "completed",
                        "usage": {"costUsd": 0.0},
                        "verification": {"status": "passed", "exitCode": 0},
                    }
                if "/events" in path:
                    return {"events": [], "nextAfter": 0}
                if method == "DELETE":
                    return {}
                raise AssertionError(f"unexpected call: {method} {path}")

            with (
                mock.patch.object(R, "OUT", out_dir),
                mock.patch.object(R, "call", side_effect=fake_call),
                mock.patch.object(B, "call", side_effect=fake_call),
                mock.patch.object(B, "plan_task", return_value=plan),
                mock.patch.object(B, "apply_cached_recommends", return_value=[]),
                mock.patch.object(B, "wait_env", return_value={"state": "ready"}),
                mock.patch.object(B, "resolve_recommends", return_value=[]),
                mock.patch.object(B, "seed_repo", return_value=None),
                mock.patch.object(B, "verifier_files", return_value=[]),
                mock.patch.object(B, "seal_bundle", side_effect=lambda files, d: (d / "x.enc", "k")),
                mock.patch.object(B, "read_reward", return_value={"reward": 1.0}),
                mock.patch.object(R.time, "time", return_value=1_765_334_028.5),
                mock.patch.object(sys, "argv", ["run", "agent", str(task_dir), "--root-users"]),
            ):
                rc1 = R.main()
                j1 = json.loads((out_dir / "interleaved-vigenere.agent.json").read_text())
                rc2 = R.main()
                j2 = json.loads((out_dir / "interleaved-vigenere.agent.json").read_text())

            self.assertEqual(rc1, 0)
            self.assertEqual(rc2, 0)
            self.assertEqual(len(seen_puts), 2)
            self.assertEqual(j1["agent_key"], seen_puts[0])
            self.assertEqual(j2["agent_key"], seen_puts[1])
            self.assertNotEqual(j1["agent_key"], j2["agent_key"])


class TestVerifierScriptFixes(unittest.TestCase):
    def test_directory_artifacts_copy_contents_without_nesting(self):
        plan = B.Plan(
            task="t",
            sandbox={},
            seeds=[],
            bootstrap=[],
            workdir="/app",
            verifier_fresh=["/app"],
            artifacts=["/app/", "/app/scripts/", "/app/src", "/app/package.json"],
            verifier_venv_bin="/opt/cr-verifier-local/venv/bin",
            has_bun=True,
        )
        plan.verifier_bootstrap = [{"command": "git clone u /app/sglang", "cwd": "/"}]
        script = B.verifier_script(plan, bundle=False, root_users=True)
        A = "/tmp/cr-verifier-artifacts"
        self.assertIn(f"if [ -d /app ]; then mkdir -p {A}/app && cp -a /app/. {A}/app/;", script)
        self.assertIn(f"if [ -d /app/scripts ]; then mkdir -p {A}/app/scripts && cp -a /app/scripts/. {A}/app/scripts/;", script)
        self.assertIn(f"if [ -d /app/src ]; then mkdir -p {A}/app/src && cp -a /app/src/. {A}/app/src/;", script)
        self.assertIn(f"elif [ -e /app/package.json ] || [ -L /app/package.json ]; then mkdir -p {A}/app && cp -a /app/package.json {A}/app/package.json; fi", script)
        # in place (inside the verifier's namespace, /app is the fresh one) only after the verifier image's runtime steps
        place = f"if [ -d {A}/app/src ]; then mkdir -p /app/src && cp -a {A}/app/src/. /app/src/;"
        self.assertIn(place, script)
        self.assertLess(script.index("git clone u /app/sglang"), script.index(place))
        self.assertLess(script.index("cp -a /app/src/. " + A), script.index("unshare"))
        self.assertIn("/usr/local/bin/$_n", script)
        self.assertIn("/opt/camelrun/env/npm/bin/$_n", script)


class TestBaseImagePython(unittest.TestCase):
    def test_playwright_python_is_the_ubuntu_releases(self):
        self.assertEqual(B.playwright_python({"image": "mcr.microsoft.com/playwright/python", "tag": "v1.52.0-noble"}), "3.12")
        self.assertEqual(B.playwright_python({"image": "mcr.microsoft.com/playwright/python", "tag": "v1.40.0-jammy"}), "3.10")
        self.assertIsNone(B.playwright_python({"image": "python", "tag": "3.12-slim"}))

    def test_vllm_images_python_on_any_tag(self):
        self.assertEqual(B.base_python({"image": "vllm/vllm-openai-cpu", "tag": "v0.21.0@sha256:fc78"}), "3.12")
        self.assertEqual(B.base_python({"image": "docker.io/vllm/vllm-openai", "tag": "latest"}), "3.12")
        self.assertEqual(B.base_python({"image": "ubuntu", "tag": "24.04"}), "3.12")
        self.assertIsNone(B.base_python({"image": "ubuntu", "tag": "25.04"}))

    def test_python_satisfies(self):
        self.assertTrue(B.python_satisfies("3.12", ">=3.12,<3.13"))
        self.assertFalse(B.python_satisfies("3.13", ">=3.12,<3.13"))
        self.assertFalse(B.python_satisfies("3.10", ">=3.11, <3.12"))
        self.assertTrue(B.python_satisfies("3.12", "==3.12.*"))
        self.assertFalse(B.python_satisfies("3.11", "==3.12.*"))
        self.assertTrue(B.python_satisfies("3.12", "~=3.11"))
        self.assertFalse(B.python_satisfies("3.12", "~=3.11.2"))
        self.assertTrue(B.python_satisfies("3.12", "!=3.11.*"))
        self.assertIsNone(B.python_satisfies("3.12", ">=3.10; os_name == 'nt'"))
        # a minor version stands for the newest 3.12.x (what `uv --python 3.12` picks)
        self.assertTrue(B.python_satisfies("3.12", ">=3.12.3"))
        self.assertTrue(B.python_satisfies("3.12", "~=3.12.2"))
        self.assertFalse(B.python_satisfies("3.12", "<=3.12.0"))
        self.assertFalse(B.python_satisfies("3.12", "==3.12.1"))
        self.assertFalse(B.python_satisfies("3.12.1", ">=3.12.3"))


class TestPinUvPython(unittest.TestCase):
    """`uv sync`/`uv venv` making an env at a layout path get the base image's python (vllm-deepseek-streaming)."""
    ROOTS = {"/opt/venv", "/opt/verifier-controller"}
    FILES = {"/opt/verifier-deps/pyproject.toml": '[project]\nname = "v"\nrequires-python = ">=3.10"\n',
             "/tmp/controller-deps/pyproject.toml": '[project]\nname = "c"\nrequires-python = ">=3.12,<3.13"\n',
             "/tmp/new/pyproject.toml": '[project]\nname = "n"\nrequires-python = ">=3.13"\n'}

    def pin(self, cmd, env=None, cwd=None, version="3.12"):
        return B.pin_uv_python(cmd, version, self.ROOTS, env or {}, self.FILES.get, cwd)

    def test_vllm_verifier_steps(self):
        self.assertEqual(self.pin("cd /opt/verifier-deps && UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --locked --inexact"),
                         "cd /opt/verifier-deps && UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --python 3.12 --locked --inexact")
        cmd = ("uv venv --python /opt/venv/bin/python /opt/verifier-controller && UV_PROJECT_ENVIRONMENT=/opt/verifier-controller "
               "uv sync --project /tmp/controller-deps --locked && rm -rf /tmp/controller-deps")
        self.assertEqual(self.pin(cmd), cmd.replace("uv sync --project", "uv sync --python 3.12 --project"))

    def test_uv_venv_at_a_layout_path(self):
        self.assertEqual(self.pin("uv venv --seed /opt/venv && x"), "uv venv --python 3.12 --seed /opt/venv && x")
        self.assertEqual(self.pin("uv venv /tmp/fetch-venv"), "uv venv /tmp/fetch-venv")   # not a layout path: rebuildable

    def test_left_alone(self):
        for cmd in ("UV_PROJECT_ENVIRONMENT=/opt/venv uv sync -p 3.11 --locked",           # names its interpreter
                    "UV_PYTHON=3.11 UV_PROJECT_ENVIRONMENT=/opt/venv uv sync",
                    "UV_PROJECT_ENVIRONMENT=/opt/other uv sync --project /opt/verifier-deps",   # not a layout path
                    "cd /tmp/new && UV_PROJECT_ENVIRONMENT=/opt/venv uv sync",                 # requires-python excludes 3.12
                    "uv pip install --python /opt/venv/bin/python x"):
            self.assertEqual(self.pin(cmd), cmd)

    def test_interpreter_the_image_names_is_kept(self):
        files = {**self.FILES, "/opt/p/pyproject.toml": '[project]\nname = "p"\n', "/opt/p/.python-version": "3.11\n"}
        cmd = "cd /opt/p && UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --locked"
        self.assertEqual(B.pin_uv_python(cmd, "3.12", self.ROOTS, {}, files.get), cmd)                       # .python-version
        self.assertEqual(B.pin_uv_python("uv venv /opt/venv", "3.12", self.ROOTS, {}, files.get, "/opt/p"), "uv venv /opt/venv")
        self.assertEqual(self.pin("uv venv /opt/venv", env={"UV_PYTHON": "3.11"}), "uv venv /opt/venv")       # ENV UV_PYTHON
        cmd = "export UV_PYTHON=3.11; uv venv /opt/venv"
        self.assertEqual(self.pin(cmd), cmd)                                                                 # an earlier export

    def test_relative_paths_and_venv_options(self):
        self.assertEqual(self.pin("cd /tmp && cd new && UV_PROJECT_ENVIRONMENT=/opt/venv uv sync"),
                         "cd /tmp && cd new && UV_PROJECT_ENVIRONMENT=/opt/venv uv sync")                     # /tmp/new: >=3.13
        self.assertEqual(self.pin("UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --project new", cwd="/tmp"),
                         "UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --project new")
        self.assertEqual(self.pin("UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --project=../new", cwd="/tmp/x"),
                         "UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --project=../new")
        self.assertEqual(self.pin("uv venv /opt/venv --prompt foo"), "uv venv --python 3.12 /opt/venv --prompt foo")
        self.assertEqual(self.pin("uv venv --prompt /opt/x /opt/venv >/dev/null"), "uv venv --python 3.12 --prompt /opt/x /opt/venv >/dev/null")
        self.assertEqual(self.pin("uv venv /tmp/v >/opt/venv"), "uv venv /tmp/v >/opt/venv")
        self.assertEqual(self.pin("cd /opt && uv venv venv"), "cd /opt && uv venv --python 3.12 venv")

    def test_project_environment_from_env_and_step_cwd(self):
        self.assertEqual(self.pin("uv sync --locked", env={"UV_PROJECT_ENVIRONMENT": "/opt/venv"}, cwd="/opt/verifier-deps"),
                         "uv sync --python 3.12 --locked")
        # the project's requires-python excludes the base image's python: uv chooses, as it would in Docker
        self.assertEqual(self.pin("uv sync --locked", env={"UV_PROJECT_ENVIRONMENT": "/opt/venv"}, cwd="/tmp/new"), "uv sync --locked")


class TestUbuntuFontconfig(unittest.TestCase):
    def test_subpixel_rgb_replaces_debians_none(self):
        import subprocess
        with tempfile.TemporaryDirectory() as tmp:
            conf_d, avail = Path(tmp, "etc/fonts/conf.d"), Path(tmp, "usr/share/fontconfig/conf.avail")
            conf_d.mkdir(parents=True)
            avail.mkdir(parents=True)
            for n in ("10-sub-pixel-none.conf", "10-sub-pixel-rgb.conf", "10-hinting-slight.conf"):
                (avail / n).write_text(n)
            for n in ("10-sub-pixel-none.conf", "10-hinting-slight.conf"):
                (conf_d / n).symlink_to(avail / n)
            cmd = B.UBUNTU_FONTCONFIG.replace("/etc/", f"{tmp}/etc/").replace("/usr/", f"{tmp}/usr/")
            subprocess.run(["bash", "-c", cmd], check=True, timeout=10)
            subprocess.run(["bash", "-c", cmd], check=True, timeout=10)   # idempotent
            self.assertEqual(sorted(p.name for p in conf_d.iterdir()), ["10-hinting-slight.conf", "10-sub-pixel-rgb.conf"])
            self.assertEqual((conf_d / "10-sub-pixel-rgb.conf").read_text(), "10-sub-pixel-rgb.conf")
        # no fontconfig installed: nothing to do
        subprocess.run(["bash", "-c", B.UBUNTU_FONTCONFIG.replace("/etc/fonts", "/nonexistent/fonts")], check=True, timeout=10)


class TestBuildCaches(unittest.TestCase):
    def test_verifier_drops_bridge_caches_after_its_image_steps(self):
        plan = B.Plan(task="t", sandbox={}, seeds=[], bootstrap=[], workdir="/app",
                      verifier_bootstrap=[{"command": "uv sync", "cwd": "/"}])
        script = B.verifier_script(plan, bundle=False, root_users=True)
        self.assertLess(script.index("uv sync"), script.index(B.DROP_CACHES))
        self.assertLess(script.index(B.DROP_CACHES), script.index("bash /tests/test.sh"))
        self.assertIn("/tmp/cr-uv-cache", B.DROP_CACHES)
        # no verifier steps: still dropped (the agent or solve.sh may have run uv/pip), and before test.sh
        bare = B.verifier_script(B.Plan(task="t", sandbox={}, seeds=[], bootstrap=[], workdir="/app"), bundle=False)
        self.assertLess(bare.index(B.DROP_CACHES), bare.index("bash /tests/test.sh"))

    def test_test_sh_uses_the_default_cache_unless_its_image_sets_one(self):
        import subprocess
        bare = B.verifier_script(B.Plan(task="t", sandbox={}, seeds=[], bootstrap=[], workdir="/app"), bundle=False)
        self.assertLess(bare.index(B.UNSET_CACHES), bare.index("bash /tests/test.sh"))
        probe = B.UNSET_CACHES + 'echo "uv=${UV_CACHE_DIR-unset} pip=${PIP_CACHE_DIR-unset}"'
        r = subprocess.run(["bash", "-c", probe], capture_output=True, text=True, timeout=10,
                           env={"PATH": "/usr/bin:/bin", "UV_CACHE_DIR": B.UV_CACHE, "PIP_CACHE_DIR": "/opt/image-pip-cache"})
        self.assertEqual(r.stdout.strip(), "uv=unset pip=/opt/image-pip-cache")


class TestFailedChecks(unittest.TestCase):
    def test_failed_checks_from_ctrf(self):
        doc = {"results": {"tests": [{"name": "a", "status": "passed"}, {"name": "b", "status": "failed", "message": "AssertionError: x"}]}}
        with mock.patch.object(B, "call", return_value={"content": json.dumps(doc)}):
            self.assertEqual(B.read_failed_checks("r"), [{"name": "b", "message": "AssertionError: x"}])
        with mock.patch.object(B, "call", side_effect=B.ApiError(404, "nf")):
            self.assertEqual(B.read_failed_checks("r"), [])

    def test_malformed_ctrf_is_no_diagnostics(self):
        for doc in ({"results": {"tests": None}}, {"results": {"tests": ["x", None, {"name": "b", "status": "failed"}]}}, [1]):
            with mock.patch.object(B, "call", return_value={"content": json.dumps(doc)}):
                got = B.read_failed_checks("r")
            self.assertIn(got, ([], [{"name": "b", "message": ""}]))
        with mock.patch.object(B, "call", side_effect=OSError("reset")):
            self.assertEqual(B.read_failed_checks("r"), [])


class TestAlwaysRoot(unittest.TestCase):
    """Every sandbox VM is root of its user namespace: no `workspace.rootUsers`, no `unshare -Ur` in the verifier."""

    def _plan(self, **kw):
        return B.Plan(task="t", sandbox={"packages": {}}, seeds=[], bootstrap=[], workdir="/app", **kw)

    def test_payload_never_sends_deprecated_root_users(self):
        body = B.agent_payload(self._plan(), "m", None, "i", "repo", ["bash"])
        self.assertNotIn("workspace", body)
        body = B.agent_payload(self._plan(), "m", None, "i", "repo", ["bash"], root_users=True)
        self.assertNotIn("workspace", body)

    def test_staged_artifacts_are_gone_before_test_sh(self):
        plan = self._plan(verifier_fresh=["/app"], artifacts=["/app/out.bin"])
        script = B.verifier_script(plan, bundle=False)
        place = f"elif [ -e {B.VARTIFACTS}/app/out.bin ] || [ -L {B.VARTIFACTS}/app/out.bin ]; then mkdir -p /app && cp -a {B.VARTIFACTS}/app/out.bin /app/out.bin; fi"
        drop = f"\nrm -rf {B.VARTIFACTS}\n"
        self.assertLess(script.index(place), script.index(drop))
        self.assertLess(script.index(drop), script.index("bash /tests/test.sh"))
        self.assertNotIn(drop, B.verifier_script(self._plan(), bundle=False))   # nothing staged

    def test_default_verifier_keeps_the_vm_uid_map(self):
        script = B.verifier_script(self._plan(verifier_fresh=["/app"]), bundle=False)
        self.assertNotIn("unshare -Ur", script)
        self.assertNotIn("mount -t tmpfs", script)
        self.assertIn("unshare -m --kill-child", script)
        # with nothing to bind, the private mount namespace only gives /run/rewardkit a disk-backed directory
        plain = B.verifier_script(self._plan(), bundle=False)
        self.assertNotIn("unshare -Ur", plain)
        self.assertIn("unshare -m --kill-child", plain)
        self.assertIn(B.RUN_ON_DISK, plain)

    def test_run_on_disk_binds_only_rewardkits_directory(self):
        self.assertIn("findmnt -n -o FSTYPE /run", B.RUN_ON_DISK)
        # the rest of /run (daemons' sockets: /run/postgresql/.s.PGSQL.5432) stays the VM's live tmpfs
        self.assertNotIn("cp -a /run/.", B.RUN_ON_DISK)
        self.assertNotIn("/run; fi", B.RUN_ON_DISK)
        self.assertTrue(B.RUN_ON_DISK.rstrip().endswith(f"&& mount --bind {B.VRUN} /run/rewardkit; fi"))
        self.assertFalse(B.VRUN.startswith("/tmp/"))   # verifiers scan /tmp
        self.assertIn(f"cp -a /run/rewardkit/. {B.VRUN}/ 2>/dev/null || true; }} && chmod 711 {B.VRUN}", B.RUN_ON_DISK)
        self.assertNotIn(B.RUN_ON_DISK, B.in_verifier_ns("x", ["/opt/a"], root_users=True))   # setup steps: no

    def test_run_on_disk_backing_dir_is_removed_and_exit_code_kept(self):
        import subprocess
        script = B.verifier_script(self._plan(), bundle=False)
        self.assertLess(script.index(B.RUN_ON_DISK_PRE), script.index("unshare -m"))
        self.assertIn("rc=$?; " + B.RUN_ON_DISK_POST + "; ", script)
        self.assertTrue(script.rstrip().endswith("exit $rc"))
        with tempfile.TemporaryDirectory() as tmp:
            for pre_existing in (False, True):
                rk, vrun = Path(tmp, "run/rewardkit"), Path(tmp, "var/run-backing")
                rk.parent.mkdir(exist_ok=True)
                if pre_existing:
                    rk.mkdir()
                pre = B.RUN_ON_DISK_PRE.replace(B.RUNTIME_DIR, str(rk))
                post = B.RUN_ON_DISK_POST.replace(B.RUNTIME_DIR, str(rk)).replace(B.VRUN, str(vrun))
                # the namespace step made the mount point and the backing directory, and failed with 7
                body = f"{pre}\nmkdir -p {rk} {vrun}/x; (exit 7)\nrc=$?; {post}; exit $rc"
                r = subprocess.run(["bash", "-c", body], timeout=10)
                self.assertEqual(r.returncode, 7)
                self.assertFalse(vrun.exists())
                self.assertEqual(rk.exists(), pre_existing)   # only the mount point the verifier made goes

    def test_root_users_flag_is_a_no_op(self):
        self.assertTrue(R.ROOT_USERS)


class TestBuildVersusRuntime(unittest.TestCase):
    def test_system_writes(self):
        self.assertEqual(B.system_writes("echo 'eval \"$(opam env)\"' >> /etc/bash.bashrc"), ["/etc/bash.bashrc"])
        self.assertEqual(B.system_writes("gcc -O2 -static /tmp/l.c -lm -o /usr/local/bin/legacy-score"), ["/usr/local/bin/legacy-score"])
        self.assertEqual(B.system_writes("install -m 755 /tmp/opam /usr/local/bin/opam && rm /tmp/opam"), ["/usr/local/bin/opam"])
        self.assertIn("/usr/local/bin/gcc", B.system_writes("chmod 0755 /usr/local/libexec/pc && ln -s /usr/local/libexec/pc /usr/local/bin/gcc"))
        # cleanups, reads and /dev/null are not writes the build cannot do
        self.assertEqual(B.system_writes("uv sync --locked && rm -rf /tmp/uv /root/.cache/uv"), [])
        self.assertEqual(B.system_writes("cp /usr/share/dict/words /app/ && python x.py 2>/dev/null"), [])

    def test_link_right_under_opt_is_a_system_write(self):
        self.assertEqual(B.system_writes("ln -s /usr/lib/*/libnss_wrapper.so /opt/libnss_wrapper.so"), ["/opt/libnss_wrapper.so"])
        self.assertEqual(B.system_writes("ln -s /opt/venv/bin/python /opt/venv/bin/python3"), [])

    def test_file_output_right_under_opt_is_a_system_write(self):
        self.assertEqual(B.system_writes("gcc -O2 -o /opt/verifier-legacy-score /tests/p.c -lm && chmod 0700 /opt/verifier-legacy-score"),
                         ["/opt/verifier-legacy-score"])
        self.assertEqual(B.system_writes("echo x > /opt/marker"), ["/opt/marker"])
        # outputs inside an /opt directory stay layout writes
        self.assertEqual(B.system_writes("gcc -o /opt/tools/bin/x x.c && curl -o /opt/dl/f.tgz u"), [])

    def test_fedora_rpm_install_picks_newest_build_of_each_name(self):
        import subprocess
        import tempfile
        step = B.fedora_rpm_install("42", ["verilator", "verilator-devel"])
        with tempfile.TemporaryDirectory() as tmp:
            bin_ = Path(tmp, "bin")
            bin_.mkdir()
            listing = ('<a href="verilator-5.032-2.fc42.x86_64.rpm"> <a href="verilator-5.046-3.fc42.x86_64.rpm"> '
                       '<a href="verilator-devel-5.046-3.fc42.x86_64.rpm"> <a href="verilator-doc-5.046-3.fc42.noarch.rpm">')
            # updates/42 is gone (end of life): the first mirror 404s, the archive has the packages
            (bin_ / "curl").write_text(
                "#!/bin/sh\nfor a; do u=$a; done\ncase \"$u\" in */pub/fedora/linux/updates/*) exit 22;; */) echo '"
                + listing + "';; *) out=; p=; for a; do [ \"$p\" = -o ] && out=$a; p=$a; done; echo \"$u\" > \"$out\";; esac\n")
            (bin_ / "bsdtar").write_text(f"#!/bin/sh\ncat \"$2\" >> {tmp}/got\n")
            for f in bin_.iterdir():
                f.chmod(0o755)
            r = subprocess.run(["bash", "-c", step.replace(B.FEDORA_ROOT, f"{tmp}/root")], capture_output=True, text=True,
                               env={"PATH": f"{bin_}:/usr/bin:/bin"}, timeout=30)
            self.assertEqual(r.returncode, 0, r.stderr)
            got = Path(tmp, "got").read_text().split()
        self.assertEqual([u.rsplit("/", 1)[1] for u in got], ["verilator-5.046-3.fc42.x86_64.rpm", "verilator-devel-5.046-3.fc42.x86_64.rpm"])
        self.assertTrue(all("/archive/fedora/linux/updates/42/" in u for u in got))
        self.assertIn("ln -sfn", B.fedora_rpm_links())
        self.assertIn("--proto =https --proto-redir =https", step)

    def test_fedora_release_and_names_are_safe_in_the_shell(self):
        self.assertEqual(B.fedora_release({"image": "fedora", "tag": "42", "family": "fedora"}), "42")
        self.assertEqual(B.fedora_release({"image": "registry.fedoraproject.org/fedora", "tag": "41", "family": "fedora"}), "41")
        for img, tag in (("fedora", "latest"), ("fedora", "rawhide"), ("rockylinux", "9"), ("centos", "7"), ("amazonlinux", "2023"), ("almalinux", "9")):
            self.assertIsNone(B.fedora_release({"image": img, "tag": tag, "family": "fedora"}), (img, tag))
        with self.assertRaises(ValueError):
            B.fedora_rpm_install("42; rm -rf /", ["verilator"])
        step = B.fedora_rpm_install("42", ["g++"])
        self.assertIn("'href=\"g\\+\\+-[0-9]", step)   # a regex metacharacter in a name is escaped, single-quoted

    def test_fedora_rpm_links_put_files_at_fedora_paths(self):
        import subprocess
        with tempfile.TemporaryDirectory() as tmp:
            root, usr = Path(tmp, "root"), Path(tmp, "sys/usr")
            for d in ("bin", "share/pkgconfig", "share/zoneinfo"):
                (usr / d).mkdir(parents=True)
            cmd = B.fedora_rpm_links().replace(B.FEDORA_ROOT + "/usr/", "@R@").replace("/usr/", f"{usr}/").replace("@R@", f"{root}/usr/")
            subprocess.run(["bash", "-c", cmd], check=True, timeout=10)   # nothing unpacked: nothing linked
            self.assertEqual(sorted(p.name for p in (usr / "bin").iterdir()), [])
            for f in ("usr/bin/verilator", "usr/bin/verilator_bin", "usr/share/verilator/include/verilated.h",
                      "usr/share/pkgconfig/verilator.pc", "usr/share/doc/verilator/README", "usr/share/zoneinfo/x"):
                Path(root, f).parent.mkdir(parents=True, exist_ok=True)
                Path(root, f).write_text(f)
            for _ in range(2):   # idempotent
                subprocess.run(["bash", "-c", cmd], check=True, timeout=10)
            self.assertEqual(sorted(p.name for p in (usr / "bin").iterdir()), ["verilator", "verilator_bin"])
            self.assertEqual((usr / "share/verilator/include/verilated.h").read_text(), "usr/share/verilator/include/verilated.h")
            self.assertEqual((usr / "share/pkgconfig/verilator.pc").read_text(), "usr/share/pkgconfig/verilator.pc")
            self.assertFalse((usr / "share/doc").exists())
            self.assertFalse((usr / "share/zoneinfo").is_symlink())   # Debian's own directory stays
            self.assertFalse((usr / "share/verilator/verilator").exists())   # no link inside the link on a rerun

    def test_pip_target_variable_is_a_system_write(self):
        self.assertEqual(B.system_writes('uv pip install --target "$verifier_site" --no-deps -r r.txt'), ["$verifier_site"])
        self.assertEqual(B.system_writes("uv pip install -r r.txt"), [])

    def test_idempotent_users(self):
        out = B.idempotent_users("useradd -m -s /bin/bash coq && echo 'coq ALL=(ALL) NOPASSWD:ALL' >> /etc/sudoers")
        self.assertTrue(out.startswith("{ id -u coq >/dev/null 2>&1 || useradd "))
        self.assertIn("&& echo 'coq ALL=(ALL) NOPASSWD:ALL' >> /etc/sudoers", out)
        self.assertIn("getent group dev", B.idempotent_users("groupadd dev"))
        out = B.idempotent_users("useradd --system --uid 10001 --no-create-home verifier-runner")
        self.assertEqual(out, "{ id -u verifier-runner >/dev/null 2>&1 || useradd --system --uid 10001 --no-create-home verifier-runner"
                              " || useradd --system --no-create-home verifier-runner; }")

    def test_useradd_home_mode_of_the_base_image(self):
        bookworm = {"image": "debian", "tag": "bookworm-slim", "family": "debian"}
        self.assertEqual(B.base_home_mode(bookworm), "0755")
        self.assertEqual(B.base_home_mode({"image": "python", "tag": "3.12-slim-bookworm", "family": "debian"}), "0755")
        self.assertEqual(B.base_home_mode({"image": "ubuntu", "tag": "24.04", "family": "ubuntu"}), "0750")
        self.assertIsNone(B.base_home_mode({"image": "debian", "tag": "trixie-slim", "family": "debian"}))
        self.assertIsNone(B.base_home_mode({"image": "python", "tag": "3.12-slim", "family": "debian"}))
        self.assertEqual(B.base_home_mode({"image": "debian", "tag": "12-slim", "family": "debian"}), "0755")
        out = B.idempotent_users("useradd -m -s /bin/bash coq && echo x", "0755")
        self.assertTrue(out.startswith("{ id -u coq >/dev/null 2>&1 || useradd -K HOME_MODE=0755 -m -s /bin/bash coq; }"), out)
        self.assertNotIn("HOME_MODE", B.idempotent_users("useradd --system svc", "0755"))
        self.assertNotIn("HOME_MODE", B.idempotent_users("useradd -m coq"))
        # combined short flags create the home too; -M does not
        self.assertIn("useradd -K HOME_MODE=0755 -ms /bin/bash app;", B.idempotent_users("useradd -ms /bin/bash app", "0755"))
        self.assertIn("-K HOME_MODE=0755 -rm app", B.idempotent_users("useradd -rm app", "0755"))
        self.assertNotIn("HOME_MODE", B.idempotent_users("useradd -rM app", "0755"))
        # Ubuntu added HOME_MODE 0750 in 21.04; 20.04 makes 0755 homes
        self.assertEqual(B.base_home_mode({"image": "ubuntu", "tag": "20.04", "family": "ubuntu"}), "0755")
        self.assertEqual(B.base_home_mode({"image": "ubuntu", "tag": "focal-20240101", "family": "ubuntu"}), "0755")
        self.assertEqual(B.base_home_mode({"image": "mcr.microsoft.com/playwright/python", "tag": "v1.40.0-focal", "family": "ubuntu"}), "0755")
        self.assertEqual(B.base_home_mode({"image": "ubuntu", "tag": "22.04", "family": "ubuntu"}), "0750")
        self.assertEqual(B.base_home_mode({"image": "ubuntu", "tag": "latest", "family": "ubuntu"}), "0750")
        # other images on Ubuntu: their numeric tag is their own version, the codename is Ubuntu's
        self.assertEqual(B.base_home_mode({"image": "node", "tag": "20.11-noble", "family": "ubuntu"}), "0750")
        self.assertEqual(B.base_home_mode({"image": "postgres", "tag": "16.4-jammy", "family": "ubuntu"}), "0750")
        self.assertEqual(B.base_home_mode({"image": "node", "tag": "18.20-focal", "family": "ubuntu"}), "0755")
        self.assertEqual(B.base_home_mode({"image": "docker.io/library/ubuntu", "tag": "18.04", "family": "ubuntu"}), "0755")

    def test_venv_on_base_python(self):
        self.assertEqual(B.venv_on("python3 -m venv /opt/biped-env", "3.12"), "uv venv --seed --python 3.12 /opt/biped-env")
        self.assertEqual(B.venv_on("python3 -m venv --without-pip /opt/v && x", "3.11"), "uv venv --python 3.11 /opt/v && x")
        self.assertEqual(B.venv_on("/opt/v/bin/python -m pip install x", "3.11"), "/opt/v/bin/python -m pip install x")


class TestSiteArtifacts(unittest.TestCase):
    def test_site_packages_artifact_goes_venv_to_venv_less_excludes(self):
        a = "/usr/local/lib/python3.11/site-packages/nemo/lightning"
        plan = B.Plan(task="t", sandbox={}, seeds=[], bootstrap=[], workdir="/app", artifacts=[a, "/app/x"],
                      artifact_excludes={a: ["./megatron_parallel.py", "__pycache__"]},
                      agent_venv_bin="/opt/cr-usr-local/venv/bin", verifier_venv_bin="/opt/cr-verifier-local/venv/bin")
        cmds = B.site_artifact_copies(plan)
        self.assertEqual(len(cmds), 1)
        self.assertIn("tar -C /opt/cr-usr-local/venv/lib/python3.11/site-packages/nemo/lightning --exclude=./megatron_parallel.py --exclude=__pycache__ -cf - .", cmds[0])
        self.assertIn("tar -C /opt/cr-verifier-local/venv/lib/python3.11/site-packages/nemo/lightning -xf -", cmds[0])
        self.assertIn(cmds[0], B.verifier_script(plan, bundle=False))
        plan.verifier_venv_bin = None
        self.assertEqual(B.site_artifact_copies(plan), [])

    def test_python_open_for_write_of_a_system_path(self):
        self.assertEqual(B.system_writes("python3 -c \"open('/etc/pth_manifest.txt', 'w').write('x')\""), ["/etc/pth_manifest.txt"])
        self.assertEqual(B.system_writes("python3 -c \"open('/etc/os-release').read()\""), [])


class TestUvCopiesAndFiles(unittest.TestCase):
    def test_copied_uv_binaries_are_the_sandbox_uv(self):
        dests = B.uv_copy_dests("FROM x\nCOPY --from=ghcr.io/astral-sh/uv@sha256:9 /uv /tmp/controller-uv\nCOPY --from=ghcr.io/astral-sh/uv /uv /uvx /bin/\n")
        self.assertEqual(dests, {"/tmp/controller-uv": "uv", "/bin/uv": "uv", "/bin/uvx": "uvx"})
        self.assertEqual(B.uv_copies_to_uv("/tmp/controller-uv venv /opt/r && rm -rf /tmp/controller-uv /tmp/w", dests), "uv venv /opt/r && rm -rf /tmp/w")
        # `rm -r` (no -f) of a binary that is not there would fail the build (freecad-platform-drawing)
        self.assertEqual(B.uv_copies_to_uv("UV_X=1 /tmp/uv sync && rm -r /tmp/uv /tmp/deps", {}), "UV_X=1 uv sync && rm -r /tmp/deps")
        self.assertEqual(B.uv_copies_to_uv("x && rm /tmp/uv", {}), "x && true ")

    def test_oversized_files_go_as_one_tarball(self):
        import base64, gzip, io, tarfile
        small = [{"path": "cr/env.sh", "data": B.b64(b"x")}, {"path": "cr/ctx/0", "data": B.b64(b"a" * 10)}]
        self.assertEqual(B.bundle_files(small), (small, None))
        big = [{"path": "cr/env.sh", "data": B.b64(b"x")}] + [{"path": f"cr/ctx/{i}", "data": B.b64((b"lock line\n" * 50000))} for i in range(2)]
        files, unpack = B.bundle_files(big)
        self.assertEqual(unpack, "tar -xzf cr/ctx.tgz")
        self.assertEqual([f["path"] for f in files], ["cr/env.sh", "cr/ctx.tgz"])
        with tarfile.open(fileobj=io.BytesIO(gzip.decompress(base64.b64decode(files[1]["data"])))) as tf:
            self.assertEqual(sorted(tf.getnames()), ["cr/ctx/0", "cr/ctx/1"])


class TestPlanTaskWithFakeTranslator(unittest.TestCase):
    """plan_task end to end with a fake POST /v2/sandbox/dockerfile (no network)."""

    def _task(self, td: Path, dockerfile: str, files: dict[str, bytes]) -> Path:
        t = td / "task"
        (t / "environment").mkdir(parents=True)
        (t / "tests").mkdir()
        (t / "solution").mkdir()
        (t / "task.toml").write_text("[verifier]\ntimeout_sec = 60\n")
        (t / "instruction.md").write_text("do it in /app\n")
        (t / "tests/test.sh").write_text("true\n")
        (t / "environment/Dockerfile").write_text(dockerfile)
        for k, v in files.items():
            (t / "environment" / k).parent.mkdir(parents=True, exist_ok=True)
            (t / "environment" / k).write_bytes(v)
        return t

    def _fake(self, steps):
        def translate(dockerfile, context, layout=None):
            return {"sandbox": {"packages": {}, "setup": [{"command": c} for c in steps], "env": {}}, "unmapped": [],
                    "base": {"image": "ubuntu", "tag": "24.04", "family": "ubuntu"}, "suggestedLayout": {"paths": {"/app": {"source": "workspace"}}, "workdir": "/app"}}
        return translate

    def test_root_steps_and_system_copies_run_after_the_build(self):
        steps = ["mkdir -p '/root/data' && cp -a '.dockerfile-context/data/p.yaml' '/root/data/p.yaml'",
                 "useradd -m coq", "echo x >> /etc/bash.bashrc", "make -j2", "cat /root/data/p.yaml"]
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM ubuntu:24.04\n", {"data/p.yaml": b"a: 1\n"})
            with mock.patch.object(B, "translate", side_effect=self._fake(steps)):
                plan = B.plan_task(t)
        boot = [s["command"] for s in plan.bootstrap]
        self.assertIn("mkdir -p /root/data && cp -a /workspace/.cr-sys/agent/root/data/p.yaml /root/data/p.yaml", boot)
        self.assertIn("{ id -u coq >/dev/null 2>&1 || useradd -K HOME_MODE=0750 -m coq; }", boot)   # ubuntu's home mode
        self.assertEqual(plan.sandbox["layout"]["workdir"], "/app")
        self.assertIn("echo x >> /etc/bash.bashrc", boot)
        self.assertIn("cat /root/data/p.yaml", boot)   # reads what a runtime step put there
        self.assertIn(".cr-sys/agent/root/data/p.yaml", [p["path"] for p in plan.seeds])
        setup = [s["command"] for s in plan.sandbox["setup"]]
        self.assertIn("make -j2", setup)
        self.assertFalse(any("useradd" in c or "/root/data" in c for c in setup))
        self.assertEqual(plan.unsupported, [])


class TestPlanStandIns(TestPlanTaskWithFakeTranslator):
    """Base-image stand-ins in plan_task, with a fake translator for a given base image."""

    def _plan(self, dockerfile, base, steps, pip=(), system=()):
        def translate(df, context, layout=None):
            return {"sandbox": {"packages": {"pip": list(pip), "system": list(system)}, "setup": [{"command": c} for c in steps], "env": {}},
                    "unmapped": [], "base": base, "suggestedLayout": {"paths": {"/app": {"source": "workspace"}}, "workdir": "/app"}}
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), dockerfile, {})
            with mock.patch.object(B, "translate", side_effect=translate):
                return B.plan_task(t)

    def test_playwright_venv_has_the_images_playwright_and_pip_installs(self):
        base = {"image": "mcr.microsoft.com/playwright/python", "tag": "v1.52.0-noble", "family": "ubuntu"}
        plan = self._plan("FROM mcr.microsoft.com/playwright/python:v1.52.0-noble\nRUN pip install pillow==11.0.0\n", base,
                          ["mkdir -p /app"], pip=["pillow==11.0.0"])
        setup = [s["command"] for s in plan.sandbox["setup"]]
        venv = B.AGENT_VENV
        inst = next(i for i, c in enumerate(setup) if f"uv pip install -q --python {venv}/bin/python playwright==1.52.0 pillow==11.0.0" in c)
        self.assertLess(next(i for i, c in enumerate(setup) if f"uv venv --seed --python 3.12 {venv}" in c), inst)
        self.assertLess(inst, next(i for i, c in enumerate(setup) if "python -m playwright install chromium" in c))
        # a Dockerfile pinning its own playwright keeps that pin
        plan = self._plan("FROM x\n", base, ["mkdir -p /app"], pip=["playwright==1.50.0"])
        setup = " ".join(s["command"] for s in plan.sandbox["setup"])
        self.assertIn(f"--python {venv}/bin/python playwright==1.50.0", setup)
        self.assertNotIn("playwright==1.52.0", setup)
        for own in ("Playwright==1.50.0", "playwright", "playwright[extra]>=1.4", "playwright ; python_version>'3'"):
            plan = self._plan("FROM x\n", base, ["mkdir -p /app"], pip=[own])
            self.assertNotIn("playwright==1.52.0", " ".join(s["command"] for s in plan.sandbox["setup"]), own)
        # another distribution whose name starts with playwright is no pin of playwright
        plan = self._plan("FROM x\n", base, ["mkdir -p /app"], pip=["playwright-stealth==1.0.6"])
        self.assertIn(f"--python {venv}/bin/python playwright==1.52.0 playwright-stealth==1.0.6", " ".join(s["command"] for s in plan.sandbox["setup"]))

    def test_fedora_rpms_for_a_multiline_dnf_install(self):
        base = {"image": "fedora", "tag": "42", "family": "fedora"}
        df = "FROM fedora:42\nRUN dnf install -y \\\n    make \\\n    verilator && dnf clean all\nRUN verilator --version > /app/v.txt\n"
        plan = self._plan(df, base, ["dnf install -y make verilator && dnf clean all", "cd /tmp && verilator --version"])
        self.assertIn(B.FEDORA_ROOT, plan.sandbox["layout"]["paths"])
        setup = [s["command"] for s in plan.sandbox["setup"]]
        i = next(i for i, c in enumerate(setup) if c.startswith(f"set -e; mkdir -p {B.FEDORA_ROOT}"))
        later = next(c for c in setup if c.endswith("verilator --version"))
        self.assertLess(i, setup.index(later))
        self.assertIn(f'export PATH="$PATH:{B.FEDORA_ROOT}/usr/bin"; ', later)   # the build step finds Fedora's verilator
        self.assertIn(B.fedora_rpm_links(), [s["command"] for s in plan.bootstrap])
        self.assertEqual([s for s in plan.verifier_bootstrap if s["command"] == B.fedora_rpm_links()], [])
        self.assertNotIn("verilator", plan.sandbox["packages"]["system"])
        self.assertIn("make", plan.sandbox["packages"]["system"])

    def test_verifier_only_fedora_links_only_in_the_verifier(self):
        fedora = {"image": "fedora", "tag": "42", "family": "fedora"}
        debian = {"image": "debian", "tag": "trixie-slim", "family": "debian"}

        def translate(df, context, layout=None):
            fed = df.startswith("FROM fedora")
            return {"sandbox": {"packages": {"system": []}, "setup": [{"command": "dnf install -y verilator" if fed else "mkdir -p /app"}], "env": {}},
                    "unmapped": [], "base": fedora if fed else debian,
                    "suggestedLayout": {"paths": {"/app": {"source": "workspace"}}, "workdir": "/app"}}
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM debian:trixie-slim\n", {})
            (t / "tests/Dockerfile").write_text("FROM fedora:42\nRUN dnf install -y verilator\n")
            with mock.patch.object(B, "translate", side_effect=translate):
                plan = B.plan_task(t)
        links = B.fedora_rpm_links()
        self.assertTrue(any(links in s["command"] for s in plan.verifier_bootstrap), plan.notes)
        self.assertFalse(any(links in s["command"] for s in plan.bootstrap))

    def test_fedora_latest_and_rhel_family_keep_debians_package(self):
        for image, tag in (("fedora", "latest"), ("rockylinux", "9")):
            base = {"image": image, "tag": tag, "family": "fedora"}
            plan = self._plan(f"FROM {image}:{tag}\nRUN dnf install -y verilator\n", base, ["dnf install -y verilator"])
            self.assertNotIn(B.FEDORA_ROOT, plan.sandbox["layout"]["paths"])
            self.assertFalse(any(B.FEDORA_ROOT in s["command"] for s in plan.sandbox["setup"] + plan.bootstrap))
            self.assertIn("verilator", plan.sandbox["packages"]["system"])
            self.assertTrue(any("Debian's verilator" in n for n in plan.notes), plan.notes)

    def test_opt_output_used_as_a_directory_stays_a_layout_path(self):
        base = {"image": "ubuntu", "tag": "24.04", "family": "ubuntu"}
        plan = self._plan("FROM ubuntu:24.04\n", base, ["cd /tmp && 7z x a.7z -o/opt/tool && /opt/tool/bin/t --version"])
        self.assertIn("/opt/tool", plan.sandbox["layout"]["paths"])
        # ... and the step writing it is a build step, not deferred to the runtime
        self.assertTrue(any(c["command"].endswith("7z x a.7z -o/opt/tool && /opt/tool/bin/t --version") for c in plan.sandbox["setup"]))
        self.assertFalse(any("7z x" in c["command"] for c in plan.bootstrap))
        plan = self._plan("FROM ubuntu:24.04\n", base, ["gcc -O2 -o /opt/legacy-score /tmp/l.c"])
        self.assertNotIn("/opt/legacy-score", plan.sandbox["layout"]["paths"])


    def test_vllm_cpu_image_is_its_venv_with_vllm(self):
        """vllm/vllm-openai-cpu:v<X>: /opt/venv (3.12) with vLLM X's CPU wheel, first on PATH, in both images; the
        verifier's is its own (the agent image's bootstrap moves the vllm package out of its /opt/venv)."""
        base = {"image": "vllm/vllm-openai-cpu", "tag": "v0.21.0@sha256:fc78", "family": "gpu-ml"}
        wheel, sha = B.VLLM_CPU_WHEELS["0.21.0"]

        def translate(df, context, layout=None):
            tests = "pytest" in df
            return {"sandbox": {"packages": {"pip": ["pytest==9.1.1"] if tests else []}, "setup": [{"command": "mkdir -p /app/x"}], "env": {}}, "base": base,
                    "unmapped": [{"instruction": "FROM", "line": 1, "reason": "base image docker.io/vllm/vllm-openai-cpu:v0.21.0 (gpu-ml): the sandbox is one Debian 13 image"}],
                    "suggestedLayout": {"paths": {"/app": {"source": "workspace"}}, "workdir": "/app"}}
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM vllm/vllm-openai-cpu:v0.21.0\n", {})
            (t / "tests/Dockerfile").write_text("FROM vllm/vllm-openai-cpu:v0.21.0\nRUN pip install pytest==9.1.1\n")
            (t / "task.toml").write_text('[verifier]\ntimeout_sec = 60\nenvironment_mode = "separate"\n')
            with mock.patch.object(B, "translate", side_effect=translate), mock.patch("urllib.request.urlopen") as net:
                plan = B.plan_task(t)
        net.assert_not_called()                                   # a pinned release: no GitHub API call
        self.assertEqual(plan.unsupported, [])                    # docker.io/ in the reason too
        self.assertIn("/opt/venv", plan.sandbox["layout"]["paths"])
        self.assertEqual(plan.shadowed, ["/opt/venv"])
        install = B.vllm_cpu_install(wheel, sha)
        self.assertIn(f"printf '%s  %s\\n' {sha} /tmp/cr-wheels/vllm-0.21.0+cpu-cp38-abi3-manylinux_2_34_x86_64.whl | sha256sum -c - && ", install)
        self.assertIn("curl --proto =https --proto-redir =https -fsSL --retry 3 -o", install)
        self.assertIn("uv venv --seed --python 3.12 /opt/venv && uv pip install", install)
        self.assertIn(f"--extra-index-url {B.TORCH_CPU_INDEX}", install)
        self.assertLess(install.index("sha256sum -c"), install.index("uv pip install"))
        setup = [s["command"] for s in plan.sandbox["setup"]]
        self.assertIn(install, setup)                                                        # the agent image's (no pip)
        verifier = [c for c in setup if c.startswith("unshare") and "uv venv --seed --python 3.12 /opt/venv" in c]
        self.assertEqual(len(verifier), 1)                                                   # the verifier's, shadowed
        self.assertIn("manylinux_2_34_x86_64.whl pytest==9.1.1 && rm -rf /tmp/cr-wheels", verifier[0])   # its pip install, in /opt/venv
        self.assertIn("/opt/venv/bin", plan.verifier_path)
        self.assertEqual(plan.verifier_env.get("VIRTUAL_ENV"), "/opt/venv")
        env_sh = next(f for f in plan.sandbox["files"] if f["path"] == "cr/env.sh")
        import base64
        text = base64.b64decode(env_sh["data"]).decode()
        self.assertIn("/opt/venv/bin", text)
        self.assertIn("export VIRTUAL_ENV=/opt/venv", text)

    def test_vllm_cpu_versions_and_wheel(self):
        self.assertEqual(B.vllm_cpu_version({"image": "docker.io/vllm/vllm-openai-cpu", "tag": "v0.21.0"}), "0.21.0")
        self.assertIsNone(B.vllm_cpu_version({"image": "vllm/vllm-openai-cpu", "tag": "latest"}))
        self.assertIsNone(B.vllm_cpu_version({"image": "vllm/vllm-openai", "tag": "v0.21.0"}))   # the CUDA image: not stood in
        self.assertIsNone(B.vllm_cpu_version({"image": "vllm/vllm-openai-cpu", "tag": "v0.33.0rc3"}))
        self.assertEqual(B.vllm_cpu_wheel("0.21.0")[1], "f7473fcd27cc13796e0f13ac79ee55185c283d8821d747d6c9515bef4e10be64")
        import io
        dl = "https://github.com/vllm-project/vllm/releases/download/v0.99.0/"
        h = "ab" * 32

        def api(assets):
            return mock.patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps({"assets": assets}).encode()))

        def asset(n, url=None, digest=f"sha256:{h}"):
            return {"name": n, "browser_download_url": url or dl + n.replace("+", "%2B"), "digest": digest}
        good = asset("vllm-0.99.0+cpu-cp38-abi3-manylinux_2_35_x86_64.whl")
        others = [asset("vllm-0.99.0+cpu-cp38-abi3-manylinux_2_35_aarch64.whl"), asset("vllm-0.99.0+cu129-cp38-abi3-manylinux_2_35_x86_64.whl"),
                  asset("vllm-0.99.0.tar.gz")]
        with api([*others, good]):
            self.assertEqual(B.vllm_cpu_wheel("0.99.0"), (good["browser_download_url"], h))
        with api(others):
            with self.assertRaisesRegex(RuntimeError, "expected one x86_64 CPU wheel"):
                B.vllm_cpu_wheel("0.99.0")
        with api([asset(good["name"], url="https://evil.example/" + good["name"])]):
            with self.assertRaisesRegex(RuntimeError, "is not under"):
                B.vllm_cpu_wheel("0.99.0")
        for digest in ("", "md5:00", "sha256:xyz"):
            with api([asset(good["name"], digest=digest)]):
                with self.assertRaisesRegex(RuntimeError, "no sha256 digest"):
                    B.vllm_cpu_wheel("0.99.0")
        with mock.patch("urllib.request.urlopen", return_value=io.BytesIO(b"not json")):
            with self.assertRaisesRegex(RuntimeError, "cannot list the release's wheels"):
                B.vllm_cpu_wheel("0.99.0")
        with mock.patch.dict(os.environ, {"GITHUB_TOKEN": "t0k"}), api([good]) as net:
            B.vllm_cpu_wheel("0.99.0")
        self.assertEqual(net.call_args[0][0].get_header("Authorization"), "Bearer t0k")

    def test_vllm_image_venvs_on_its_python(self):
        """vllm-deepseek-streaming: the image's /opt/venv is 3.12; the sandbox's uv picked 3.13, then the controller's
        `requires-python <3.13` made `uv sync` recreate /opt/verifier-controller, a layout path it cannot remove."""
        base = {"image": "vllm/vllm-openai-cpu", "tag": "v0.21.0", "family": "gpu-ml"}
        steps = ["mkdir -p '/opt/verifier-deps' && cp -a '.dockerfile-context/pyproject.toml' '/opt/verifier-deps/pyproject.toml'",
                 "cd /opt/verifier-deps && UV_PROJECT_ENVIRONMENT=/opt/venv /tmp/uv sync --locked --inexact",
                 "mkdir -p '/tmp/controller-deps' && cp -a '.dockerfile-context/controller/pyproject.toml' '/tmp/controller-deps/pyproject.toml'",
                 "/tmp/uv venv --python /opt/venv/bin/python /opt/verifier-controller && UV_PROJECT_ENVIRONMENT=/opt/verifier-controller "
                 "/tmp/uv sync --project /tmp/controller-deps --locked --inexact"]

        def translate(df, context, layout=None):
            return {"sandbox": {"packages": {}, "setup": [{"command": c} for c in steps], "env": {}}, "unmapped": [], "base": base,
                    "suggestedLayout": {"paths": {"/app": {"source": "workspace"}}, "workdir": "/app"}}
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM vllm/vllm-openai-cpu:v0.21.0\n",
                           {"pyproject.toml": b'[project]\nname = "v"\nrequires-python = ">=3.10"\n',
                            "controller/pyproject.toml": b'[project]\nname = "c"\nrequires-python = ">=3.12,<3.13"\n'})
            with mock.patch.object(B, "translate", side_effect=translate), mock.patch.object(B, "vllm_cpu_wheel", return_value=("https://x/v.whl", "0" * 64)):
                plan = B.plan_task(t)
        self.assertIn("/opt/venv", plan.sandbox["layout"]["paths"])
        self.assertIn("/opt/verifier-controller", plan.sandbox["layout"]["paths"])
        setup = " ".join(s["command"] for s in plan.sandbox["setup"])
        self.assertIn("UV_PROJECT_ENVIRONMENT=/opt/venv uv sync --python 3.12 --locked", setup)
        self.assertIn("UV_PROJECT_ENVIRONMENT=/opt/verifier-controller uv sync --python 3.12 --project /tmp/controller-deps", setup)


    def test_oracle_apt_hoist_stops_at_redirections(self):
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM ubuntu:24.04\n", {})
            (t / "solution/solve.sh").write_text("apt-get update -qq\napt-get install -y --no-install-recommends patch >/dev/null\n"
                                                 "apt-get install -y jq curl 2>&1 | tail -1\napt-get install -y $PKGS\n")
            with mock.patch.object(B, "translate", side_effect=self._fake(["mkdir -p /app"])):
                plan = B.plan_task(t, hoist_oracle_apt=True)
        self.assertEqual(plan.sandbox["packages"]["system"], ["patch", "jq", "curl"])   # nothing after `>` or `|` (no `tail`)
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM ubuntu:24.04\n", {})
            (t / "solution/solve.sh").write_text("apt-get install -y gcc=4:13.2.0-7ubuntu1 foo=bar) jq\n")
            with mock.patch.object(B, "translate", side_effect=self._fake(["mkdir -p /app"])):
                plan = B.plan_task(t, hoist_oracle_apt=True)
        self.assertEqual(plan.sandbox["packages"]["system"], ["gcc=4:13.2.0-7ubuntu1", "jq"])   # the Worker's Debian name rule

    def test_single_image_verifier_keeps_the_images_environment(self):
        """No tests/Dockerfile: test.sh runs in the agent's image with its ENV (env.sh), not the sandbox's base PATH."""
        with tempfile.TemporaryDirectory() as td:
            t = self._task(Path(td), "FROM ubuntu:24.04\n", {})
            (t / "tests").mkdir(exist_ok=True)
            with mock.patch.object(B, "translate", side_effect=self._fake(["mkdir -p /app"])):
                plan = B.plan_task(t)
        self.assertNotIn("unset VIRTUAL_ENV", plan.verifier_prefix)
        self.assertNotIn("CR_BASE_PATH", plan.verifier_prefix)


class TestVerifierSteps(unittest.TestCase):
    def test_heredoc_step_keeps_its_terminator_alone(self):
        """vpp-loss-divergence: `RUN python - <<'PYEOF' ... PYEOF` as a verifier runtime step."""
        import subprocess
        with tempfile.TemporaryDirectory() as td:
            ok = B.verifier_step(0, {"cwd": td, "command": "export X=1; cat <<'PYEOF' > out.txt\nline $X\nPYEOF"})
            bad = B.verifier_step(1, {"cwd": td, "command": "false"})
            r = subprocess.run(["bash", "-c", ok + "\necho after"], capture_output=True, text=True)
            self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "after\n", ""))
            self.assertEqual(Path(td, "out.txt").read_text(), "line $X\n")
            r = subprocess.run(["bash", "-c", bad + "\necho after"], capture_output=True, text=True)
            self.assertEqual((r.returncode, r.stdout), (98, "##CR## verifier step 2 failed: 1\n"))


class TestRootHome(unittest.TestCase):
    def test_entries_and_prefix(self):
        self.assertTrue(B.ROOT_HOME_ENTRY.match("/root/.cargo/bin"))
        self.assertTrue(B.ROOT_HOME_ENTRY.match("/root/.elan/bin"))
        self.assertFalse(B.ROOT_HOME_ENTRY.match("/root/.local/bin"))   # uv's copy target: the sandbox has uv
        self.assertFalse(B.ROOT_HOME_ENTRY.match("/opt/venv/bin"))
        self.assertEqual(B.root_home_prefix(["/root/.cargo/bin"]), 'export HOME=/opt/cr-root-home PATH=/opt/cr-root-home/.cargo/bin:"$PATH"; ')


class TestExposeStandIn(unittest.TestCase):
    def test_base_site_packages_is_the_venvs(self):
        c = B._expose_usr_local_bin_cmd("/opt/cr-verifier-local/venv/bin", False)
        self.assertIn('_sp=$(/opt/cr-verifier-local/venv/bin/python3 -I -S -c "import sysconfig; print(sysconfig.get_path(\'purelib\'))")', c)
        self.assertIn('ln -sfn "$_vp" "$_sp"', c)
        self.assertIn("ln -sfn \"$_l\" \"$_t\"", c)   # /usr/local/lib/python3.X
        self.assertEqual(B._expose_usr_local_bin_cmd(None, False), "")


class TestShallowClone(unittest.TestCase):
    def test_pinned_clone_fetches_one_commit(self):
        sha = "51a94031042a60c70b38a818e0d26047c1008936"
        out = B.shallow_pinned_clone(f"git clone https://github.com/sgl-project/sglang.git /app/sglang && git -C /app/sglang checkout --detach {sha}")
        self.assertEqual(out, "git init -q /app/sglang && git -C /app/sglang remote add origin https://github.com/sgl-project/sglang.git"
                              f" && git -C /app/sglang fetch -q --depth 1 origin {sha} && git -C /app/sglang checkout -q --detach FETCH_HEAD")
        self.assertEqual(B.shallow_pinned_clone("git clone https://x/y.git /app/y"), "git clone https://x/y.git /app/y")


class TestSharedRootSteps(unittest.TestCase):
    def test_env_sensitive(self):
        self.assertTrue(B.ENV_SENSITIVE.search("python3 -c 'import site'"))
        self.assertTrue(B.ENV_SENSITIVE.search("uv sync"))
        self.assertFalse(B.ENV_SENSITIVE.search("su - coq -c 'opam init --disable-sandboxing -y'"))
        self.assertFalse(B.ENV_SENSITIVE.search("ln -sf /home/coq/.opam/x/bin/coqc /usr/local/bin/coqc"))


class TestFlattenStages(unittest.TestCase):
    DF = "\n".join([
        "FROM ubuntu:24.04@sha256:aa AS input-builder",
        "WORKDIR /app",
        "COPY data /root/data",
        "RUN python3 /root/data/gen.py",
        "FROM ubuntu:24.04@sha256:aa",
        "COPY --from=ghcr.io/astral-sh/uv /uv /tmp/uv",
        "RUN uv sync",
        "WORKDIR /app",
        "COPY --from=input-builder /app/input /app/input",
        "COPY --from=input-builder /app/a.yaml /app/b.yaml",
    ])

    def test_same_base_merges_and_keeps_lines(self):
        out, notes = B.flatten_stages(self.DF)
        lines = out.split("\n")
        self.assertEqual(len(lines), 10)
        self.assertEqual(lines[4], "WORKDIR /")          # a stage starts in /
        self.assertTrue(lines[5].startswith("COPY --from=ghcr.io"))   # an image COPY is left to the translator
        self.assertTrue(lines[8].startswith("# "))       # same path: already there
        self.assertEqual(lines[9], "RUN mkdir -p /app && cp -a /app/a.yaml /app/b.yaml")
        self.assertEqual(len(notes), 1)

    def test_other_base_is_left_alone(self):
        df = self.DF.replace("FROM ubuntu:24.04@sha256:aa\n", "FROM debian:bookworm\n")
        self.assertEqual(B.flatten_stages(df), (df, []))
        self.assertEqual(B.flatten_stages("FROM x\nRUN y"), ("FROM x\nRUN y", []))


class TestContextNames(unittest.TestCase):
    def test_small_context_unchanged(self):
        self.assertEqual(B.context_names("COPY . /tests/", ["a", "b"]), ["a", "b"])

    def test_large_context_keeps_what_copy_names(self):
        ctx = [f"cases/c{i}.txt" for i in range(150)] + ["test.sh", "pyproject.toml", "deep/x/y.bin"]
        names = B.context_names("FROM x\nCOPY pyproject.toml /tmp/d/\nCOPY deep/x/y.bin /opt/y\nCOPY . /tests/\n", ctx)
        self.assertLessEqual(len(names), 100)
        for n in ("pyproject.toml", "deep/x/y.bin", "test.sh"):
            self.assertIn(n, names)
        self.assertEqual(len([n for n in names if n.startswith("cases/")]), 1)


if __name__ == "__main__":
    unittest.main()
