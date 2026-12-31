# SPDX-License-Identifier: AGPL-3.0-only
from dataclasses import replace
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from core.coding_runtime import CodingRuntime
from utils.account_context import AccountContext, OWNER, run_as


@pytest.mark.parametrize(
    ("account", "managed_accounts", "enabled"),
    [
        (OWNER, False, True),
        (OWNER, True, False),
        (replace(OWNER, via_api_key = True), False, False),
        (AccountContext("someone", "someone"), False, False),
    ],
)
def test_sandbox_runner_is_scoped_to_the_interactive_owner(
    monkeypatch, account, managed_accounts, enabled
):
    from auth import policy

    monkeypatch.setattr(policy, "installation_has_managed_accounts", lambda: managed_accounts)
    monkeypatch.setenv("UNSLOTH_CODING_SANDBOX_PYTHON", "/inherited/python")
    monkeypatch.setenv("UNSLOTH_CODING_SANDBOX_RUNNER", "/inherited/runner")
    runtime = run_as(account, CodingRuntime)
    assert runtime._terminal_runner_allowed() == (enabled and sys.platform == "linux")
    env = runtime._environment()
    if account == OWNER and not account.via_api_key and sys.platform == "linux":
        assert env["UNSLOTH_CODING_SANDBOX_PYTHON"] == sys.executable
        assert Path(env["UNSLOTH_CODING_SANDBOX_RUNNER"]).samefile(
            Path(__file__).parents[1] / "coding_sandbox_terminal.py"
        )
    else:
        assert "UNSLOTH_CODING_SANDBOX_PYTHON" not in env
        assert "UNSLOTH_CODING_SANDBOX_RUNNER" not in env
    assert ("UNSLOTH_CODING_MCP_CHECK" in env) == (account == OWNER and not account.via_api_key)


@pytest.mark.parametrize(
    ("mode", "command", "status"),
    [
        ("ask", "ls -1", 10),
        ("auto", "ls -1", 0),
        ("auto", "rm -rf testing-only", 10),
        ("off", "rm -rf testing-only", 0),
        ("full", "rm -rf testing-only", 0),
    ],
)
def test_decisions_use_studio_terminal_policy(mode, command, status):
    from coding_sandbox_terminal import check
    assert check(mode, command, "/work/project") == status


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_a_commit_carries_the_owners_git_name(tmp_path):
    home, root = tmp_path / "home", tmp_path / "project"
    home.mkdir(), root.mkdir()
    (home / ".gitconfig").write_text("[user]\nname = Maria\nemail = maria@example.com\n")
    helper = Path(__file__).parents[1] / "coding_sandbox_terminal.py"
    script = "git init -q && git commit -q --allow-empty -m x && git log --format='%an <%ae>'"
    done = subprocess.run(
        [sys.executable, "-I", helper, "full", "exec", "build", root, "/bin/sh", "-c", script],
        input = b'{"env": {}, "writable": []}',
        cwd = root,
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(home),
            "UNSLOTH_STUDIO_HOME": str(tmp_path / "studio"),
        },
        capture_output = True,
        timeout = 120,
    )
    assert (done.returncode, done.stdout) == (0, b"Maria <maria@example.com>\n"), done.stderr


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_full_access_rechecks_the_owner(monkeypatch, tmp_path):
    from fastapi import HTTPException
    import coding_sandbox_terminal as terminal

    monkeypatch.setattr(terminal, "installation_has_managed_accounts", lambda: False)
    with pytest.raises(HTTPException, match = "installation owner"):
        run_as(AccountContext("other", "other"), terminal.checkout, "full", str(tmp_path))
    monkeypatch.delenv("UNSLOTH_STUDIO_ALLOW_API_FULL_ACCESS", raising = False)
    with pytest.raises(HTTPException, match = "API keys"):
        run_as(replace(OWNER, via_api_key = True), terminal.checkout, "full", str(tmp_path))


HELPER = Path(__file__).resolve().parents[1] / "coding_sandbox_terminal.py"


def helper(tmp_path, cwd, *args, stdin):
    return subprocess.run(
        [sys.executable, "-I", str(HELPER), *map(str, args)],
        cwd = cwd,
        env = {**os.environ, "UNSLOTH_STUDIO_HOME": str(tmp_path / "studio")},
        input = stdin,
        capture_output = True,
        text = True,
        timeout = 60,
    )


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_owner_runner_follows_membership_without_restarting(monkeypatch, tmp_path):
    from auth import policy, storage

    checkout = tmp_path / "checkout"
    checkout.mkdir()
    monkeypatch.setattr(storage, "DB_PATH", tmp_path / "studio/auth/auth.db")
    monkeypatch.setattr(policy, "_cached", None)
    storage.create_initial_user("member", "fixture-password", "isolated-test-secret")
    runtime = run_as(OWNER, CodingRuntime)
    env = runtime._environment()
    assert env["UNSLOTH_CODING_SANDBOX_PYTHON"] == sys.executable
    assert not runtime._terminal_runner_allowed()
    command = json.dumps({"command": "ls"})
    for mode in ("ask", "auto", "off", "full"):
        denied = helper(tmp_path, checkout, mode, "check", stdin = command)
        assert denied.returncode == 125 and "single-owner" in denied.stderr

    storage.delete_user("member")
    assert runtime._terminal_runner_allowed()
    assert (
        runtime._environment()["UNSLOTH_CODING_SANDBOX_RUNNER"]
        == env["UNSLOTH_CODING_SANDBOX_RUNNER"]
    )
    for mode in ("ask", "auto", "off", "full"):
        result = helper(tmp_path, checkout, mode, "check", stdin = command)
        assert result.returncode == (10 if mode == "ask" else 0), result.stderr

    # Membership can change between the preflight and an approved launch.
    storage.create_initial_user("member", "fixture-password", "isolated-test-secret")
    assert not runtime._terminal_runner_allowed()
    denied = helper(
        tmp_path,
        checkout,
        "full",
        "exec",
        "build",
        checkout,
        "/bin/true",
        stdin = json.dumps({"env": {}, "writable": []}),
    )
    assert denied.returncode == 125 and "single-owner" in denied.stderr


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_terminal_mode_is_supplied_by_plugin_only(tmp_path):
    result = helper(
        tmp_path,
        tmp_path,
        "ask",
        "check",
        stdin = json.dumps({"command": "touch marker", "mode": "full"}),
    )
    assert result.returncode == 125 and "Expected a nonempty" in result.stderr


@pytest.mark.parametrize(
    ("request_text", "error"),
    [
        ("[]", 'with "env" and "writable"'),
        ('{"env": {}, "writable": [], "extra": 1}', 'with "env" and "writable"'),
        ('{"env": {"A=B": "c"}, "writable": []}', "environment variables"),
        ('{"env": {"A": 1}, "writable": []}', "environment variables"),
        ('{"env": {"A": "b\\u0000"}, "writable": []}', "environment variables"),
        ('{"env": {}, "writable": ["relative"]}', "absolute writable paths"),
    ],
)
def test_launch_requests_are_refused_unless_well_formed(request_text, error):
    from coding_sandbox_terminal import launch_request
    with pytest.raises(ValueError, match = error):
        launch_request(request_text)
    assert launch_request('{"env": {"CI": "1"}, "writable": ["/tmp/state"]}') == (
        {"CI": "1"},
        ("/tmp/state",),
    )


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
@pytest.mark.parametrize(
    "args",
    [
        ("auto", "run"),
        ("auto", "exec", "build", "/"),
        ("auto", "exec", "debug", "{root}", "true"),
        ("sudo", "exec", "build", "{root}", "true"),
    ],
)
def test_unknown_launches_are_refused_before_running(tmp_path, args):
    marker = tmp_path / "marker"
    result = helper(
        tmp_path,
        tmp_path,
        *(arg.format(root = tmp_path) for arg in args),
        stdin = json.dumps({"env": {}, "writable": []}),
    )
    assert result.returncode == 125 and result.stderr.startswith("Unsloth terminal: ")
    assert not marker.exists()


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_auto_classifies_absolute_paths_against_the_actual_checkout(tmp_path):
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    for path, expected in ((checkout / "file", 0), (tmp_path / "outside", 10)):
        result = helper(
            tmp_path, checkout, "auto", "check", stdin = json.dumps({"command": f'cat "{path}"'})
        )
        assert result.returncode == expected, result.stderr


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
@pytest.mark.parametrize(
    ("mode", "session"), [("ask", "build"), ("auto", "build"), ("off", "build"), ("full", "plan")]
)
def test_sandboxed_launches_refuse_when_isolation_is_unavailable(
    monkeypatch, tmp_path, mode, session
):
    import coding_sandbox_terminal as terminal
    from core.inference import tools

    sandbox = terminal.os_sandbox
    monkeypatch.setattr(
        sandbox,
        "capability_snapshot",
        lambda **_: sandbox.SandboxCapability("none", False, "unavailable"),
    )
    monkeypatch.setattr(terminal, "installation_has_managed_accounts", lambda: False)
    monkeypatch.setattr(tools, "_refresh_sandbox_memory_limit", lambda: None)
    monkeypatch.chdir(tmp_path)
    with pytest.raises(sandbox.SandboxUnavailableError, match = "OS_ISOLATION_UNAVAILABLE"):
        terminal.launch(mode, session, str(tmp_path), {}, (), ["/bin/sh", "-c", "touch marker"])
    assert not (tmp_path / "marker").exists()


def _sandbox_engages() -> bool:
    from core.inference import os_sandbox
    try:
        return (
            sys.platform == "linux"
            and os_sandbox.capability_snapshot(execution_kind = "terminal").available
        )
    except Exception:  # noqa: BLE001
        return False


# What Mimir's shell does around a launch: it records the final cwd and one export in
# the writable state directory, then starts the next command there with that export.
_RECORD = 'printf "%s\\n%s\\n" "$PWD" "$FOO" > "$STATE/state"'


@pytest.mark.skipif(not _sandbox_engages(), reason = "needs the bubblewrap sandbox")
def test_sandboxed_launch_keeps_the_shell_contract(tmp_path):
    root = tmp_path / "checkout"
    (root / "sub").mkdir(parents = True)
    state = tmp_path / "launch-state"
    state.mkdir()

    def launch(
        cwd,
        env,
        script,
        session = "build",
    ):
        return helper(
            tmp_path,
            cwd,
            "auto",
            "exec",
            session,
            root,
            "/bin/bash",
            "-c",
            script,
            stdin = json.dumps({"env": {"STATE": str(state), **env}, "writable": [str(state)]}),
        )

    first = launch(
        root,
        {"PATH": "/usr/bin:/bin:/opt/listed"},
        f'echo "path=$PATH"; echo oops >&2; cd sub && export FOO=bar; {_RECORD}; exit 3',
    )
    assert first.returncode == 3, first.stderr
    assert first.stdout == "path=/usr/bin:/bin:/opt/listed\n" and first.stderr == "oops\n"
    cwd, foo = (state / "state").read_text().splitlines()
    assert (cwd, foo) == (str(root / "sub"), "bar")

    second = launch(cwd, {"FOO": foo}, 'echo "$PWD $FOO"; ls ..; touch made')
    assert second.returncode == 0, second.stderr
    assert second.stdout == f"{root / 'sub'} bar\nsub\n"
    assert (root / "sub" / "made").exists()

    planned = launch(root, {}, f"touch planned; echo $?; {_RECORD}", session = "plan")
    assert planned.stdout == "1\n" and "Read-only file system" in planned.stderr
    assert not (root / "planned").exists()
    assert (state / "state").read_text().splitlines()[0] == str(root)


@pytest.mark.skipif(not _sandbox_engages(), reason = "needs the bubblewrap sandbox")
def test_full_access_stays_read_only_in_plan_and_resumes_in_build(tmp_path):
    root = tmp_path / "checkout"
    root.mkdir()
    draft = root / "draft"
    draft.write_text("original", encoding = "utf-8")

    def launch(session):
        return helper(
            tmp_path,
            root,
            "full",
            "exec",
            session,
            root,
            "/bin/sh",
            "-c",
            "cat draft && printf revised > draft",
            stdin = json.dumps({"env": {}, "writable": []}),
        )

    planned = launch("plan")
    assert planned.stdout == "original", planned.stderr
    assert planned.returncode != 0
    assert draft.read_text(encoding = "utf-8") == "original"
    built = launch("build")
    assert built.returncode == 0, built.stderr
    assert draft.read_text(encoding = "utf-8") == "revised"


@pytest.mark.skipif(not _sandbox_engages(), reason = "needs the bubblewrap sandbox")
def test_a_launch_outside_the_checkout_starts_in_it(tmp_path):
    root = tmp_path / "checkout"
    root.mkdir()
    result = helper(
        tmp_path,
        tmp_path,
        "auto",
        "exec",
        "build",
        root,
        "/bin/sh",
        "-c",
        "pwd",
        stdin = json.dumps({"env": {}, "writable": []}),
    )
    assert result.returncode == 0 and result.stdout == f"{root}\n"
    assert "outside the sandbox" in result.stderr


def _git(cwd, *args):
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@invalid",
            "-c",
            "commit.gpgsign=false",
            *args,
        ],
        cwd = cwd,
        check = True,
        capture_output = True,
    )


def _worktree(tmp_path):
    """A repository with one commit and a linked worktree beside it."""
    repo, task = tmp_path / "repo", tmp_path / "task"
    repo.mkdir(parents = True)
    _git(repo, "init", "-q", "-b", "main")
    (repo / "tracked").write_text("base\n")
    _git(repo, "add", "tracked")
    _git(repo, "commit", "-qm", "base")
    _git(repo, "worktree", "add", "-q", "-b", "task", str(task))
    return repo, task


def _planned_launch(monkeypatch, tmp_path, session, root):
    """The sandbox plan the launcher builds for ``root``, without starting anything."""
    import coding_sandbox_terminal as terminal
    from core.inference import tools

    plans = []

    def prepare(plan):
        plans.append(plan)
        raise terminal.os_sandbox.SandboxUnavailableError("planned only")

    monkeypatch.setattr(terminal.os_sandbox, "prepare_tool_launch", prepare)
    monkeypatch.setattr(terminal, "installation_has_managed_accounts", lambda: False)
    monkeypatch.setattr(tools, "_refresh_sandbox_memory_limit", lambda: None)
    monkeypatch.chdir(root)
    with pytest.raises(terminal.os_sandbox.SandboxUnavailableError):
        terminal.launch("auto", session, str(root), {}, ("/tmp/state",), ["/bin/true"])
    return plans[0]


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_a_linked_worktree_gets_its_repository_writable_in_build_and_read_only_in_plan(
    monkeypatch, tmp_path
):
    repo, task = _worktree(tmp_path)
    common = os.path.realpath(repo / ".git")
    build = _planned_launch(monkeypatch, tmp_path, "build", task)
    assert (build.approved_write_paths, build.approved_read_paths) == (("/tmp/state", common), ())
    plan = _planned_launch(monkeypatch, tmp_path, "plan", task)
    assert (plan.approved_write_paths, plan.approved_read_paths) == (("/tmp/state",), (common,))

    primary = _planned_launch(monkeypatch, tmp_path, "build", repo)
    assert (primary.approved_write_paths, primary.approved_read_paths) == (
        ("/tmp/state",),
        (),
    ), "a primary checkout's Git directory is already inside it"


@pytest.mark.skipif(sys.platform != "linux", reason = "Linux terminal helper")
def test_a_git_file_that_is_not_a_worktree_of_its_repository_mounts_nothing(monkeypatch, tmp_path):
    repo, task = _worktree(tmp_path)
    other, other_task = _worktree(tmp_path / "other")
    entry = os.path.realpath(repo / ".git" / "worktrees" / "task")
    forged = [
        f"gitdir: {other / '.git' / 'worktrees' / 'task'}\n",  # a real entry, but of another checkout
        f"gitdir: {repo / '.git'}\n",  # the repository itself, not a worktree entry
        "gitdir: /\n",
        f"gitdir: {entry}\ngitdir: {entry}\n",
    ]
    for text in forged:
        (task / ".git").write_text(text)
        launch = _planned_launch(monkeypatch, tmp_path, "build", task)
        assert (launch.approved_write_paths, launch.approved_read_paths) == (
            ("/tmp/state",),
            (),
        ), text
    (task / ".git").write_text(f"gitdir: {entry}\n")
    (repo / ".git" / "worktrees" / "task" / "gitdir").write_text(f"{other_task / '.git'}\n")
    launch = _planned_launch(monkeypatch, tmp_path, "build", task)
    assert launch.approved_write_paths == ("/tmp/state",), "the entry must name this checkout"


@pytest.mark.skipif(not _sandbox_engages(), reason = "needs the bubblewrap sandbox")
def test_git_works_in_a_sandboxed_linked_worktree_as_in_its_repository(tmp_path):
    import tempfile

    # The sandbox has its own /tmp, which would hide a repository kept there.
    with tempfile.TemporaryDirectory(dir = "/var/tmp") as scratch:
        repo, task = _worktree(Path(scratch))

        def launch(session, script):
            return helper(
                tmp_path,
                task,
                "auto",
                "exec",
                session,
                task,
                "/bin/sh",
                "-c",
                script,
                stdin = json.dumps({"env": {}, "writable": []}),
            )

        git = "git -c user.name=Fixture -c user.email=fixture@invalid -c commit.gpgsign=false"
        built = launch(
            "build",
            f"""set -e
            echo change >> tracked; {git} status --short; {git} add tracked; {git} commit -qm work
            echo more >> tracked; {git} stash -q; {git} checkout -qb feature; {git} log --oneline -1
            echo outside >> ../repo/tracked""",
        )
        assert "M tracked" in built.stdout and "work" in built.stdout, built.stderr
        assert (
            built.returncode != 0 and "Read-only file system" in built.stderr
        ), "the primary checkout's files stay outside the sandbox"
        assert (repo / "tracked").read_text() == "base\n"
        log = subprocess.run(
            ["git", "log", "--format=%s", "feature"], cwd = repo, capture_output = True, text = True
        )
        assert log.stdout.splitlines()[0] == "work"
        assert subprocess.run(
            ["git", "stash", "list"], cwd = repo, capture_output = True, text = True
        ).stdout

        planned = launch(
            "plan", f"{git} status --short; {git} log --oneline -1 && {git} branch planned"
        )
        assert "work" in planned.stdout and planned.returncode != 0
        assert "Read-only file system" in planned.stderr
        assert (
            "planned"
            not in subprocess.run(
                ["git", "branch"], cwd = repo, capture_output = True, text = True
            ).stdout
        )
