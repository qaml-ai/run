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
        script = B.verifier_script(plan, bundle=False, root_users=True)
        self.assertIn("if [ -d /app ]; then mkdir -p /tmp/cr-verifier/app && cp -a /app/. /tmp/cr-verifier/app/;", script)
        self.assertIn("if [ -d /app/scripts ]; then mkdir -p /tmp/cr-verifier/app/scripts && cp -a /app/scripts/. /tmp/cr-verifier/app/scripts/;", script)
        self.assertIn("if [ -d /app/src ]; then mkdir -p /tmp/cr-verifier/app/src && cp -a /app/src/. /tmp/cr-verifier/app/src/;", script)
        self.assertIn("elif [ -e /app/package.json ] || [ -L /app/package.json ]; then mkdir -p /tmp/cr-verifier/app && cp -a /app/package.json /tmp/cr-verifier/app/package.json; fi", script)
        self.assertIn("/usr/local/bin/$_n", script)
        self.assertIn("/opt/camelrun/env/npm/bin/$_n", script)


class TestAlwaysRoot(unittest.TestCase):
    """Every sandbox VM is root of its user namespace: no `workspace.rootUsers`, no `unshare -Ur` in the verifier."""

    def _plan(self, **kw):
        return B.Plan(task="t", sandbox={"packages": {}}, seeds=[], bootstrap=[], workdir="/app", **kw)

    def test_payload_never_sends_deprecated_root_users(self):
        body = B.agent_payload(self._plan(), "m", None, "i", "repo", ["bash"])
        self.assertNotIn("workspace", body)
        body = B.agent_payload(self._plan(), "m", None, "i", "repo", ["bash"], root_users=True)
        self.assertNotIn("workspace", body)

    def test_default_verifier_keeps_the_vm_uid_map(self):
        script = B.verifier_script(self._plan(verifier_fresh=["/app"]), bundle=False)
        self.assertNotIn("unshare -Ur", script)
        self.assertNotIn("mount -t tmpfs", script)
        self.assertIn("unshare -m --kill-child", script)
        self.assertNotIn("unshare", B.verifier_script(self._plan(), bundle=False))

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

    def test_idempotent_users(self):
        out = B.idempotent_users("useradd -m -s /bin/bash coq && echo 'coq ALL=(ALL) NOPASSWD:ALL' >> /etc/sudoers")
        self.assertTrue(out.startswith("{ id -u coq >/dev/null 2>&1 || useradd "))
        self.assertIn("&& echo 'coq ALL=(ALL) NOPASSWD:ALL' >> /etc/sudoers", out)
        self.assertIn("getent group dev", B.idempotent_users("groupadd dev"))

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
