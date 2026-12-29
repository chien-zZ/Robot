"""Offline tests for role-specific delegation and Windows host verification."""

import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import check_agents
import check_delegate_host as host
import delegate

SESSION = "01234567-89ab-cdef-0123-456789abcdef"
MODEL = "gpt-6.3-astra"
NEON = "gemini-4-neon-high"
ANSWER = "Done\n"


class DevelopmentModels(unittest.TestCase):
    def test_governance_detects_each_role_drifting(self):
        lines = check_agents.AGENTS.read_text(encoding="utf-8").splitlines()
        for rid in ("0.0", "7.4", "7.5", "7.6"):
            token = {"0.0": "FINGERPRINT_GATE=PASS", "7.6": NEON}.get(rid, MODEL)
            changed = [line.replace(token, "other") if line.startswith(f"- {rid} ") else line for line in lines]
            with self.subTest(rid=rid), patch.object(check_agents, "errors", []) as errors:
                check_agents.check_development_models(changed)
                self.assertTrue(errors)

    def test_codex_commands(self):
        self.assertEqual(delegate.ROLES["backend"]["binary"], "codex")
        for plan, session in ((False, None), (True, None), (False, SESSION)):
            with self.subTest(plan=plan, session=session):
                cmd = delegate.build_command("backend", "codex", plan, False, Path("run.log"), session)
                sandbox = "read-only" if plan else "workspace-write"
                prefix = ["codex", "exec"] + (["resume", SESSION] if session else [])
                self.assertEqual(cmd, prefix + [
                    "-m", MODEL, "-c", 'model_reasoning_effort="high"', "-c", 'approval_policy="never"',
                    "-c", f'sandbox_mode="{sandbox}"', "-o", "run.md", "-",
                ])

    def test_antigravity_commands(self):
        self.assertEqual(delegate.ROLES["frontend"]["binary"], "agy")
        for plan, interactive, mode in ((True, False, "plan"), (False, False, "auto"), (False, True, "accept-edits"), (True, True, "plan")):
            for session in (None, SESSION):
                with self.subTest(mode=mode, interactive=interactive, session=session):
                    cmd = delegate.build_command("frontend", "agy", plan, interactive, Path("run.log"), session)
                    prefix = ["agy", "--model", NEON, "--effort", "high", "--mode", mode]
                    if session:
                        prefix += ["--conversation", session]
                    tail = ["--log-file", "run.log", "--prompt-interactive"] if interactive else ["--output-format", "json", "--print-timeout", "0", "--print"]
                    self.assertEqual(cmd, prefix + tail)

    def test_reject_session_option_injection(self):
        for role, config in delegate.ROLES.items():
            with self.assertRaises(ValueError):
                delegate.build_command(role, config["binary"], False, False, Path("x.log"), "--model=other")

    def test_drift_stops_before_launch(self):
        for role in ("backend", "frontend"):
            for setting in ({"binary": "other"}, {"model": "other"}):
                binary = delegate.ROLES[role]["binary"]
                with patch.dict(delegate.ROLES[role], setting), self.assertRaises(ValueError):
                    delegate.build_command(role, binary, False, False, Path("run.log"))
        with self.assertRaises(ValueError):
            delegate.build_command("frontend", "codex", False, False, Path("run.log"))
        with patch.object(delegate, "EFFORT", "medium"), self.assertRaises(ValueError):
            delegate.build_command("frontend", "agy", False, False, Path("run.log"))

    def test_resume_ignores_old_session_files(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(delegate, "SESSION_DIR", Path(folder)):
            Path(folder, f"frontend-{MODEL}.last").write_text(SESSION, encoding="utf-8")
            for role in ("backend", "frontend"):
                Path(folder, f"{role}.last").write_text("stale", encoding="utf-8")
                self.assertIsNone(delegate.last_session(role))
                delegate.remember_session(role, SESSION)
                self.assertEqual(delegate.last_session(role), SESSION)
            self.assertTrue(Path(folder, f"frontend-{NEON}.last").is_file())

    def test_smoke_does_not_accept_echoed_prompt_or_failed_process(self):
        for role in ("backend", "frontend"):
            binary = delegate.ROLES[role]["binary"]
            with tempfile.TemporaryDirectory() as folder, patch.object(delegate, "ROOT", Path(folder)):
                log = Path(folder) / "probe.log"
                log.write_text(delegate.SMOKE_REPLY.format(role.upper()), encoding="utf-8")
                log.with_suffix(".md").write_text(ANSWER, encoding="utf-8")
                with patch.object(delegate, "run_logged", return_value=(0, None)) as run:
                    self.assertEqual(delegate.smoke(role, binary, log), 4)
                    cmd = run.call_args.args[0]
                    if role == "backend":
                        self.assertEqual(cmd[:6], ["codex", "exec", "--skip-git-repo-check", "--ephemeral", "-m", MODEL])
                    else:
                        self.assertEqual(cmd, delegate.build_command("frontend", "agy", True, False, log))
                    reply = delegate.SMOKE_REPLY.format(role.upper())
                    log.with_suffix(".md").write_text(ANSWER.replace("Done", reply), encoding="utf-8")
                    self.assertEqual(delegate.smoke(role, binary, log), 0)
                    run.return_value = (13, None)
                    self.assertEqual(delegate.smoke(role, binary, log), 13)

    @patch.object(delegate, "host_fingerprint", return_value="fresh receipt\n")
    def test_header_and_final_answer_are_independent_of_echoed_prompt(self, _gate):
        for model, reply, expected in ((MODEL, ANSWER, 0), ("other", ANSWER, 4), ("", ANSWER, 4),
                                       (MODEL, ANSWER.replace("Done", "[EXECUTION BLOCKED]"), 4),
                                       (MODEL, "  ", 4), (MODEL, "", 4)):
            with self.subTest(model=model, reply=reply), tempfile.TemporaryDirectory() as folder:
                log = Path(folder) / "run.log"
                log.with_suffix(".md").write_text(reply, encoding="utf-8")
                proc = Mock()
                header = f"model: {model}\n" if model else ""
                proc.stdout = io.StringIO(f"{header}session id: {SESSION}\n--------\nuser\nmodel: {MODEL}\n")
                proc.wait.return_value = 0
                with patch.object(delegate.subprocess, "Popen", return_value=proc), patch("sys.stdout", io.StringIO()):
                    actual = delegate.run_logged(["codex"], folder, log, "task", "backend")
                self.assertEqual(actual, (expected, None if expected else SESSION))
                self.assertEqual(proc.terminate.called, model != MODEL)
                self.assertTrue(proc.stdin.write.call_args.args[0].startswith("fresh receipt\n"))

    def test_failed_repair_stops_without_fallback(self):
        for role in ("backend", "frontend"):
            with patch.object(delegate, "host_verify", return_value=["fail"]), patch.object(delegate, "snapshot", return_value={}):
                with patch.object(delegate, "run_logged", return_value=(4, None)) as run:
                    binary = delegate.ROLES[role]["binary"]
                    self.assertEqual(delegate.verify_and_fix(role, binary, [], {}, SESSION), ([], 4))
                    run.assert_called_once()
                    cmd = run.call_args.args[0]
                    if role == "backend":
                        self.assertEqual(cmd[:6], ["codex", "exec", "resume", SESSION, "-m", MODEL])
                    else:
                        self.assertEqual(cmd[:9], ["agy", "--model", NEON, "--effort", "high", "--mode", "auto", "--conversation", SESSION])

    @patch.object(delegate, "host_fingerprint", return_value="fresh receipt\n")
    def test_antigravity_accepts_only_a_successful_matching_conversation(self, gate):
        result = {"status": "SUCCESS", "response": ANSWER, "conversation_id": SESSION}
        cases = [
            (result, 0, 0), (result, 7, 7), ("garbage", 0, 4), ([], 0, 4),
            ({**result, "status": "ERROR"}, 0, 4), ({**result, "response": " "}, 0, 4),
            ({**result, "response": "[EXECUTION BLOCKED]"}, 0, 4), ({**result, "model": MODEL}, 0, 4),
            ({**result, "model_id": NEON, "effort": "high"}, 0, 0), ({**result, "effort": "medium"}, 0, 4),
            ({**result, "conversation_id": "invalid"}, 0, 4), ({**result, "conversation_id": SESSION.upper()}, 0, 4),
        ]
        for payload, code, expected in cases:
            with self.subTest(payload=payload, code=code), tempfile.TemporaryDirectory() as folder:
                log = Path(folder) / "run.log"
                cmd = delegate.build_command("frontend", "agy", False, False, log, SESSION)
                output = Mock(returncode=code, stdout=json.dumps(payload), stderr="")
                with patch.object(delegate.subprocess, "run", return_value=output) as run:
                    actual = delegate.run_logged(cmd, folder, log, "task\nline 2", "frontend")
                self.assertEqual(actual, (expected, None if expected else SESSION))
                self.assertEqual(run.call_args.args[0], [*cmd, "fresh receipt\ntask\nline 2"])
                self.assertNotIn("task\nline 2", log.read_text(encoding="utf-8"))
                self.assertEqual(log.with_suffix(".md").exists(), not expected)
        self.assertEqual(gate.call_count, len(cases))

    @unittest.skipUnless(os.name == "nt", "Windows install path")
    def test_uses_local_agy_executable_when_missing_from_path(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, LOCALAPPDATA=folder):
            native = Path(folder) / "agy/bin/agy.exe"
            native.parent.mkdir(parents=True)
            with patch.object(delegate.shutil, "which", side_effect=lambda name: None if name.endswith(".exe") else "agy.cmd"):
                self.assertIsNone(delegate.find_binary("agy"))
            native.touch()
            with patch.object(delegate.shutil, "which", return_value=None):
                for interactive in (True, False):
                    self.assertEqual(delegate.find_binary("agy", interactive), str(native))
                    self.assertIsNone(delegate.find_binary("codex", interactive))

    def test_frontend_repairs_are_scoped_to_original_conversation(self):
        paths = ["frontend/src/model.js"]
        before = {paths[0]: "before"}
        with tempfile.TemporaryDirectory() as folder, patch.object(delegate, "LOG_DIR", Path(folder)):
            with patch.object(delegate, "snapshot", return_value={paths[0]: "after"}), patch.object(delegate, "host_verify") as verify:
                verify.side_effect = [["failed"], ["still failed"], []]
                with patch.object(delegate, "run_logged", return_value=(0, SESSION)) as run:
                    self.assertEqual(delegate.verify_and_fix("frontend", "agy", paths, before, SESSION), (paths, 0))
                    self.assertEqual(run.call_count, 2)
                    for call in run.call_args_list:
                        expected = delegate.build_command("frontend", "agy", False, False, call.args[2], SESSION)
                        self.assertEqual(call.args[0], expected)
                        self.assertEqual(call.args[1], delegate.ROOT / "frontend")

    def test_foreign_explicit_resume_never_starts_frontend(self):
        args = Mock(role="frontend", resume=True, session=SESSION, interactive=False, plan=False)
        for row, status in [("other 1.2MB idle " + SESSION, 0), (SESSION + " 1.2MB idle", 1)]:
            with patch.object(delegate.subprocess, "run", return_value=Mock(stdout=row, returncode=status)) as listing:
                self.assertEqual(delegate.run_task(args, "agy", "foreign"), 4)
                listing.assert_called_once()
                self.assertEqual(listing.call_args.args[0], ["agy", "conversations", "list", "--limit", "0"])

    @patch.object(delegate, "host_fingerprint", return_value="checked\n")
    def test_cli_fallback_is_not_success(self, gate):
        result = json.dumps({"status": "SUCCESS", "response": ANSWER, "conversation_id": SESSION})
        warning = "warning: --mode auto is not available for this account; continuing in the default mode."
        with tempfile.TemporaryDirectory() as folder, patch.object(delegate.subprocess, "run") as run:
            run.return_value = Mock(returncode=0, stdout=result, stderr=warning)
            self.assertEqual(delegate.run_logged(["agy"], folder, Path(folder) / "x.log", "task", "frontend"), (4, None))
            run.assert_called_once()

    @patch.object(delegate, "host_fingerprint", return_value="checked\n")
    def test_interactive_rejects_unconfirmed_conversation(self, gate):
        sent = f"cli] Sending user message to conversation {SESSION}"
        with tempfile.TemporaryDirectory() as folder, patch.object(delegate.subprocess, "run", return_value=Mock(returncode=0)):
            log = Path(folder) / "terminal.log"
            for output in ("", sent.upper(), sent.replace(SESSION, SESSION.upper()), sent + "\n" + sent.replace(SESSION, SESSION.upper()),
                           sent + "\n[EXECUTION BLOCKED]", sent + "\nwarning: --mode plan not available"):
                with self.subTest(output=output):
                    log.write_text(output, encoding="utf-8")
                    self.assertEqual(delegate.run_interactive(["agy"], folder, log, "task", SESSION), (4, None))

    @patch.object(delegate, "host_fingerprint", side_effect=[None, "checked\n"])
    @patch("sys.stdin.isatty", return_value=True)
    @patch("sys.stdout.isatty", return_value=True)
    def test_interactive_requires_fresh_host_check_and_records_session(self, _out, _in, gate):
        args = Mock(role="frontend", resume=False, session=None, task="Continue.", interactive=True, plan=False)
        with tempfile.TemporaryDirectory() as folder, patch.object(delegate, "LOG_DIR", Path(folder)):
            log = Path(folder) / "approved-frontend.log"
            with patch.object(delegate, "snapshot", return_value={}), patch.object(delegate, "tree_snapshot"), patch.object(delegate, "save_patch"):
                with patch.object(delegate, "SESSION_DIR", Path(folder)), patch.object(delegate.subprocess, "run") as run:
                    self.assertEqual(delegate.run_task(args, "agy", "blocked"), 4)
                    run.assert_not_called()
                    run.return_value.returncode = 0
                    log.write_text(f"session] Forwarding user message to conversation {SESSION} (items=1)")
                    self.assertEqual(delegate.run_task(args, "agy", "approved"), 0)
                    self.assertEqual(delegate.last_session("frontend"), SESSION)
                    self.assertEqual(gate.call_count, 2)
                    run.assert_called_once()
                    cmd = run.call_args.args[0]
                    self.assertEqual(cmd[:-1], delegate.build_command("frontend", "agy", False, True, log))
                    self.assertTrue(cmd[-1].startswith("checked\nRead ../AGENTS.md"))
                    self.assertEqual(run.call_args.kwargs["cwd"], delegate.ROOT / "frontend")


class FingerprintChecks(unittest.TestCase):
    def test_requires_exact_last_line_and_zero_exit(self):
        for code, output in [(1, "FINGERPRINT_GATE=PASS"), (0, "FINGERPRINT_GATE=PASS \n"),
                             (0, "FINGERPRINT_GATE=PASS\nmore"), (0, ""), (0, "FINGERPRINT_GATE=MISMATCH")]:
            result = Mock(returncode=code, stdout=output, stderr="test")
            with patch.object(delegate.subprocess, "run", return_value=result) as run, patch.object(Path, "read_text"):
                self.assertIsNone(delegate.host_fingerprint())
                run.assert_called_once()

    def test_fresh_host_process_for_every_check(self):
        checks = [Mock(returncode=0, stdout=f"{i}\nFINGERPRINT_GATE=PASS\n") for i in (1, 2)]
        with patch.object(delegate.subprocess, "run", side_effect=checks) as run, patch.object(Path, "read_text"):
            first = delegate.host_fingerprint()
            second = delegate.host_fingerprint()
        self.assertIn(checks[0].stdout, first)
        self.assertIn(checks[1].stdout, second)
        self.assertEqual(run.call_count, 2)
        command = run.call_args.args[0]
        self.assertEqual(command[0], "pwsh")
        self.assertIn('scripts/run.mjs\' --gate "$env:TEMP/codex-fingerprint"', command[-1])

    def test_no_launch_on_gate_failure(self):
        with patch.object(delegate, "host_fingerprint", return_value=None), patch.object(delegate.subprocess, "Popen") as launch, \
                patch.object(delegate.subprocess, "run") as agy:
            for role in ("backend", "frontend"):
                self.assertEqual(delegate.run_logged([], ".", Path("no.log"), "task", role), (4, None))
            launch.assert_not_called()
            agy.assert_not_called()

    def test_gate_timeout_stops_without_retry(self):
        error = delegate.subprocess.TimeoutExpired("pwsh", 240)
        with patch.object(delegate.subprocess, "run", side_effect=error) as run, patch.object(Path, "read_text"):
            self.assertIsNone(delegate.host_fingerprint())
            run.assert_called_once()


class HostChecks(unittest.TestCase):
    def test_worker_uses_locked_environment_even_with_stale_override(self):
        local = host.ROOT.parent / "local-app-data"
        with patch.dict(os.environ, LOCALAPPDATA=str(local), ECHO_TEST_KNOWLEDGE_PYTHON="stale"):
            env = host.host_env()
            expected = host.host_base() / "knowledge"
            self.assertEqual(env["UV_PROJECT_ENVIRONMENT"], str(expected))
            self.assertEqual(env["ECHO_TEST_KNOWLEDGE_PYTHON"], str(expected / "Scripts/python.exe"))
            self.assertEqual(os.environ["ECHO_TEST_KNOWLEDGE_PYTHON"], "stale")

    def test_host_identity(self):
        for groups in ("S-1-16-4096", "CodexSandboxUsers S-1-16-8192", "S-1-16-12288"):
            with self.subTest(groups=groups), patch.object(host, "run", return_value=groups):
                with self.assertRaises(host.HostError):
                    host.host_identity()

    def test_environment_is_private_to_checks(self):
        local = host.ROOT.parent / "local-app-data"
        with patch.dict(os.environ, LOCALAPPDATA=str(local), PYTHONPATH="unexpected", UV_NO_SYNC="1"):
            env = host.host_env()
            self.assertNotIn("PYTHONPATH", env)
            self.assertNotIn("UV_NO_SYNC", env)
            self.assertEqual(os.environ["PYTHONPATH"], "unexpected")
            self.assertFalse(host.host_base().is_relative_to(host.ROOT))
        with patch.dict(os.environ, LOCALAPPDATA=str(host.ROOT)):
            with self.assertRaises(host.HostError):
                host.host_base()

    def test_failure_types(self):
        for code in (0xc0000142, -1073741502, 0xc06d007e):
            self.assertTrue(host.infrastructure_failure(code, ""))
        prefix = "E   RuntimeError: Disposable PostgreSQL Docker command failed (exit 1): "
        self.assertTrue(host.infrastructure_failure(1, prefix + "permission denied while trying to connect to the Docker API"))
        self.assertFalse(host.infrastructure_failure(1, "AssertionError: expected 'Cannot connect to the Docker daemon'"))
        self.assertTrue(host.infrastructure_failure(1, "E   assert 3221225794 == 0"))
        self.assertTrue(host.infrastructure_failure(1, "CalledProcessError: returned non-zero exit status -1066598274"))

    def test_environment_failure_never_resumes_agent(self):
        with patch.object(delegate, "host_verify", side_effect=host.HostError("Docker unavailable")):
            with patch.object(delegate, "run_logged") as agent:
                paths = ["backend/knowledge/example.py"]
                self.assertEqual(delegate.verify_and_fix("backend", None, paths, {}, "session"), (paths, 6))
                agent.assert_not_called()

    def test_scope_precedes_host_execution(self):
        with patch.object(delegate, "host_verify") as verify:
            paths = ["backend/example.py", "scripts/delegate.py"]
            self.assertEqual(delegate.verify_and_fix("backend", None, paths, {}, "session"), (paths, 3))
            verify.assert_not_called()

    def test_assertion_can_be_repaired(self):
        with patch.object(delegate, "host_verify", side_effect=[["AssertionError"], []]):
            with patch.object(delegate, "run_logged", return_value=(0, SESSION)), patch.object(delegate, "snapshot", return_value={"backend/x": "updated"}):
                paths = ["backend/x"]
                self.assertEqual(delegate.verify_and_fix("backend", "codex", paths, {}, SESSION), (paths, 0))


if __name__ == "__main__":
    unittest.main(verbosity=2)
