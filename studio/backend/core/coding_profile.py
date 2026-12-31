# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
"""Owner-editable defaults shared by Code and the native agent."""

from __future__ import annotations

import hashlib
import json
import os
import stat
import tempfile
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from core import coding_install


class Subagents(BaseModel):
    model_config = ConfigDict(strict = True, extra = "forbid")
    enabled: bool = False
    maxConcurrent: int = Field(default = 4, ge = 1, le = 9007199254740991)


class WebTools(BaseModel):
    model_config = ConfigDict(strict = True, extra = "forbid")
    webTools: bool = False
    webSearchProvider: Literal["parallel", "exa", "firecrawl"] = "parallel"


class Profile(BaseModel):
    model_config = ConfigDict(extra = "forbid")
    subagents: Subagents = Field(default_factory = Subagents)
    runtime: WebTools = Field(default_factory = WebTools)


def _windows_key(path: str) -> bytes:
    # Rust canonicalize retains the verbatim prefix that Python normally removes.
    if not path.startswith("\\\\?\\"):
        path = "\\\\?\\UNC\\" + path[2:] if path.startswith("\\\\") else "\\\\?\\" + path
    return path.encode("utf-16-le")


@contextmanager
def _writer(path: Path):
    # Share the native config/json_io.rs writer lock with the terminal.
    if os.name == "nt":
        root = Path(os.environ["LOCALAPPDATA"]) / "mimir" / "config-write-locks"
        root.mkdir(parents = True, exist_ok = True)
        key = _windows_key(str(path))
    else:
        root = Path(f"/tmp/mimir-config-write-locks-{os.geteuid()}")
        root.mkdir(mode = 0o700, exist_ok = True)
        info = root.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise PermissionError("Invalid profile lock directory")
        key = os.fsencode(path)
    lock = root / (hashlib.sha256(key).hexdigest() + ".lock")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(lock, flags, 0o600), "r+b") as stream:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def _read(path: Path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def profile(bundled: bool, patch: Profile | None = None) -> Profile:
    directory = coding_install.profile_dir()
    if not bundled and not os.environ.get("MIMIR_CODING_AGENT_DIR"):
        directory = Path.home() / ".mimir" / "agent"
    path = (directory / "settings.json").resolve()
    with _writer(path) if patch else nullcontext():
        original = _read(path)
        data = json.loads(original) if original is not None else {}
        if not isinstance(data, dict):
            raise ValueError("Expected a settings object")
        changes = patch.model_dump(exclude_unset = True) if patch else {}
        visible = {}
        for section, model in (("subagents", Subagents), ("runtime", WebTools)):
            values = data.get(section, {})
            if not isinstance(values, dict):
                raise ValueError("Expected an object in settings")
            if changes.get(section):
                values.update(changes[section])
                data[section] = values
            visible[section] = {k: values[k] for k in model.model_fields if k in values}
        provider = visible["runtime"].get("webSearchProvider")
        if isinstance(provider, str):
            visible["runtime"]["webSearchProvider"] = provider.strip().lower()
        result = Profile.model_validate(visible)
        if any(changes.values()):
            path.parent.mkdir(parents = True, exist_ok = True)
            temp = tempfile.NamedTemporaryFile(dir = path.parent, delete = False)
            temporary = Path(temp.name)
            try:
                with temp:
                    temp.write((json.dumps(data, indent = 2, allow_nan = False) + "\n").encode())
                    temp.flush()
                    os.fsync(temp.fileno())
                if _read(path) != original:
                    raise BlockingIOError("Profile changed")
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok = True)
        return result
