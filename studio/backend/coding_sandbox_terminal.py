# SPDX-License-Identifier: AGPL-3.0-only
"""Check a Mimir terminal command, or launch one in the selected Linux checkout."""

import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys

# Invoked as python -I with a user checkout as cwd. Import from the installed backend.
sys.path.insert(0, str(Path(__file__).resolve().parent))
# The backend logs to sys.stdout, and a launch's stdout is the command's output.
sys.stdout = open(os.devnull, "w", encoding = "utf-8")

from fastapi import HTTPException

from auth.policy import installation_has_managed_accounts
from core.coding_worktree import worktree_repository
from core.inference import os_sandbox
from state import tool_policy


def checkout(mode: str, path: str) -> str:
    if sys.platform != "linux":
        raise ValueError("The Code terminal requires Linux.")
    if installation_has_managed_accounts():
        raise ValueError("The Code terminal requires a single-owner Unsloth Studio installation.")

    tool_policy.require_tool_access(mode)
    from core.inference import sandbox_linux
    from core.rag.folder_sync import validate_folder_path

    root = validate_folder_path(path)
    if sandbox_linux._holds_studio_state(root):
        raise ValueError("Select a project checkout outside Unsloth storage.")
    return root


def check(mode: str, command: str, cwd: str) -> int:
    # Checkout eligibility still applies to every mode. Only Ask and Auto
    # need the command classifier and its tool dependencies.
    if mode in {"off", "full"}:
        return 0
    from core import coding_command_policy as command_policy

    if mode == "auto" and command_policy.reads_only_inside(command, cwd):
        return 0
    ask = tool_policy.needs_tool_confirmation(
        confirm_tool_calls = True,
        bypass_permissions = False,
        permission_mode = mode,
        name = "terminal",
        arguments = {"command": command},
        sandbox_level = "high",
    )
    return 10 if ask else 0


def launch_request(text: str) -> tuple[dict[str, str], tuple[str, ...]]:
    """The variables and writable paths Mimir sends a shell launcher on stdin."""
    request = json.loads(text)
    if not isinstance(request, dict) or set(request) != {"env", "writable"}:
        raise ValueError('Expected a launch request with "env" and "writable".')
    env, writable = request["env"], request["writable"]
    if not isinstance(env, dict) or not all(
        isinstance(name, str)
        and isinstance(value, str)
        and name
        and "=" not in name
        and "\x00" not in name + value
        for name, value in env.items()
    ):
        raise ValueError("Expected the launch's environment variables.")
    if not isinstance(writable, list) or not all(
        isinstance(path, str) and os.path.isabs(path) and "\x00" not in path for path in writable
    ):
        raise ValueError("Expected absolute writable paths.")
    return env, tuple(writable)


def launch(
    mode: str,
    session: str,
    root: str,
    env: dict[str, str],
    writable: tuple[str, ...],
    command: list[str],
) -> int:
    """Run the shell argv Mimir appended, confined to the checkout unless Full access builds."""
    from core.inference import tools

    root = checkout(mode, root)
    cwd = os.getcwd()
    safe_env = tools._build_safe_env(root, private_temp_dir = "/tmp")
    # HOME is the checkout here, so Git would not find who is committing.
    safe_env |= tools._git_identity_env(command[-1], root)
    if mode == "full" and session == "build":
        # In place, so the command stays in the process group Mimir owns.
        os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
        os.execvpe(command[0], command, safe_env | env)
    start = cwd if os.path.commonpath((cwd, root)) == root else root
    if start != cwd:
        print(
            f"Unsloth terminal: {cwd} is outside the sandbox, so this command starts in {root}.",
            file = sys.stderr,
            flush = True,
        )
    # A linked worktree's Git lives in its repository, which follows the checkout:
    # writable in Build, read-only in Plan.
    repository = worktree_repository(root)
    git_dirs = (repository,) if repository else ()
    # Mimir's timeout_seconds owns the launch's lifetime: a non-number leaves RLIMIT_CPU unset.
    os.environ["UNSLOTH_STUDIO_SANDBOX_CPU_S"] = "unlimited"
    tools._refresh_sandbox_memory_limit()
    prepared = os_sandbox.prepare_tool_launch(
        os_sandbox.ToolLaunchPlan(
            # env applies the listed variables after the sandbox sets HOME, PATH and TMPDIR.
            argv = (
                "env",
                "-C",
                start,
                *(f"{name}={value}" for name, value in env.items()),
                *command,
            ),
            workdir = root,
            env = safe_env,
            preexec_fn = tools._sandbox_preexec,
            requested_mode = "required",
            execution_kind = "terminal",
            share_model_storage = False,
            approved_write_paths = writable + (git_dirs if session == "build" else ()),
            approved_read_paths = git_dirs if session == "plan" else (),
        )
    )
    proc = None
    try:
        if session == "plan":
            # Plan reads the project: remount its checkout bind read-only before the command starts.
            separator = prepared.argv.index("--")
            prepared.argv = (
                *prepared.argv[:separator],
                "--remount-ro",
                root,
                *prepared.argv[separator:],
            )
        options = tools._apply_prepared_launch(prepared, {"stdin": subprocess.DEVNULL})
        proc = os_sandbox.spawn_prepared_launch(prepared, **options)
        signal.signal(signal.SIGTERM, lambda *_: tools._killpg_captured(proc.pid))
        status = proc.wait()
        return status if status >= 0 else 128 - status
    finally:
        if proc is not None:
            # Each launch owns its process group, which can outlive its shell.
            tools._killpg_captured(proc.pid)
            proc.wait()
        prepared.cleanup()


def main() -> int:
    try:
        mode, operation, *rest = sys.argv[1:] if len(sys.argv) >= 3 else ("", "")
        if mode not in {"ask", "auto", "off", "full"}:
            raise ValueError("Unknown terminal permission mode.")
        if operation == "exec" and len(rest) >= 3 and rest[0] in {"build", "plan"}:
            session, root, *command = rest
            env, writable = launch_request(sys.stdin.read())
            return launch(mode, session, root, env, writable, command)
        if operation != "check" or rest:
            raise ValueError(
                "Expected check, or exec with a session mode, a checkout and a command."
            )
        request = json.load(sys.stdin)
        if (
            not isinstance(request, dict)
            or set(request) != {"command"}
            or not isinstance(request["command"], str)
            or not request["command"].strip()
            or "\x00" in request["command"]
        ):
            raise ValueError('Expected a nonempty terminal "command".')
        cwd = checkout(mode, os.getcwd())
        if mode == "ask":
            from core import coding_command_policy as command_policy
            try:
                prefixes = command_policy.allowlists().get(cwd, [])
            except sqlite3.Error:
                prefixes = []
            # An always-allowed command still asks whenever Auto would ask.
            if command_policy.allows(request["command"], cwd, prefixes):
                mode = "auto"
        # This short-lived policy process classifies absolute checkout paths
        # against the same root the separate launch process will mount.
        os.environ["UNSLOTH_STUDIO_SANDBOX_HOME"] = cwd
        return check(mode, request["command"], cwd)
    except HTTPException as exc:
        print(f"Unsloth terminal: {exc.detail}", file = sys.stderr)
        return 125
    except (OSError, ValueError, os_sandbox.SandboxUnavailableError) as exc:
        print(f"Unsloth terminal: {exc}", file = sys.stderr)
        return 125


if __name__ == "__main__":
    raise SystemExit(main())
