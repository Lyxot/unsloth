# SPDX-License-Identifier: AGPL-3.0-only
"""Deterministic incarnation authentication and uncertain-acquire reconciliation."""

import asyncio
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Request

from auth import storage
from core.coding_local_models import CodingLocalServing
from core.coding_runtime import CodingRuntime, CodingRuntimeError
from .coding_component_fixtures import catalog, development_bundle
from .test_coding import coding_app


def body(operation = "op-1"):
    return dict(
        incarnation = "incarnation",
        operation_id = operation,
        conversation_id = "session",
        request_id = operation,
        model_id = "local-model",
        api_model = "wire",
    )


@pytest.mark.asyncio
async def test_browser_and_other_incarnation_cannot_control_protections(coding_app, monkeypatch):
    app, headers = coding_app
    key, _ = storage.create_api_key("unsloth", "mimir coding incarnation", internal = True)
    other, _ = storage.create_api_key("unsloth", "unrelated workflow", internal = True)
    serving = CodingLocalServing("incarnation", key, "unsloth")
    app.state.coding_runtime = SimpleNamespace(local_serving = serving)
    monkeypatch.setattr("core.coding_local_models.local_catalog", _empty_catalog)
    async with httpx.AsyncClient(
        transport = httpx.ASGITransport(app = app), base_url = "http://test"
    ) as client:
        for credential in (headers, {"Authorization": "Bearer " + other}):
            for method, path, payload in (
                ("GET", "/catalog", None),
                ("POST", "/acquire", body()),
                ("POST", "/inspect", dict(incarnation = "incarnation", operation_id = "op-1")),
                ("POST", "/release", dict(incarnation = "incarnation", operation_id = "op-1")),
            ):
                response = await client.request(
                    method, "/api/coding/local-models" + path, json = payload, headers = credential
                )
                assert response.status_code == 403
                assert key not in response.text
        native = {"Authorization": "Bearer " + key}
        response = await client.get("/api/coding/local-models/catalog", headers = native)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert key not in response.text
        assert (
            await client.post(
                "/api/coding/local-models/inspect",
                headers = native,
                json = dict(incarnation = "other", operation_id = "op-1"),
            )
        ).status_code == 403
    assert not serving.operations


@pytest.mark.asyncio
async def test_native_memory_shares_chat_facts_and_respects_conversation_preferences(
    coding_app, monkeypatch, tmp_path
):
    from routes import coding
    from core import chat_memory
    from storage import studio_db

    app, owner = coding_app
    key, _ = storage.create_api_key("unsloth", "mimir coding current", internal = True)
    serving = CodingLocalServing("current", key, "unsloth")
    app.state.coding_runtime = SimpleNamespace(local_serving = serving)
    native = {"Authorization": "Bearer " + key}
    chat = "first"
    path = "/api/coding/conversations/first/memory"
    cwd = str(coding._chat_workspaces() / "first")

    async def state(request, method, params):
        return {"info": {"cwd": cwd}}

    monkeypatch.setattr(coding, "_command", state)
    async with httpx.AsyncClient(
        transport = httpx.ASGITransport(app = app), base_url = "http://test"
    ) as client:

        async def call(
            action = "context",
            conversation_id = None,
            expected = 200,
            **params,
        ):
            body = dict(incarnation = "current", conversation_id = conversation_id or chat, cwd = cwd)
            response = await client.post(
                "/api/coding/memory/action",
                headers = native,
                json = dict(body, action = action, **params),
            )
            assert response.status_code == expected, response.text
            return response.json()

        async def edit(value, revision):
            return await call(
                "update", arguments = {"key": "editor", "value": value}, revision = revision
            )

        studio_db.upsert_app_settings({"learned_memory_enabled": True}, read_back = False)
        languages = "French " * 140 + "and English"
        initial = chat_memory.update(None, "language", languages, 0)
        long_fact = await call("read", arguments = {"lookup": "language"}, context_length = 4096)
        assert languages in long_fact["text"]
        too_large = await call("read", arguments = {"lookup": "language"}, context_length = 1024)
        assert too_large["error"] and languages not in too_large["text"]
        saved = await edit("Vim", initial)
        assert not saved["error"] and saved["revision"] > initial
        assert (await call("read", arguments = {"lookup": "editor"}, revision = initial))["error"]
        keys = (await call("read", arguments = {"lookup": "i"}))["text"]
        assert "language" in keys and "editor" in keys and "French" not in keys
        assert (await edit("stale", initial))["error"]
        assert "Vim" in (await call())["text"]
        edited = await edit("Emacs", saved["revision"])
        assert chat_memory.read()["entries"]["editor"]["value"] == "Emacs"
        found = (await call("read", arguments = {"lookup": "macs"}))["text"]
        assert "Emacs" in found and "French" not in found
        assert (await client.put(path, headers = owner, json = {"thread_enabled": False})).is_success
        assert not (await client.get(path, headers = owner)).json()["thread_enabled"]
        assert not (await call())["enabled"]
        assert (await edit(None, edited["revision"]))["error"]
        assert "Emacs" in (await call("read", "second"))["text"]
        await client.put(path, headers = owner, json = {"thread_enabled": True})
        assert not (await edit(None, edited["revision"]))["error"]
        assert "editor" not in chat_memory.read()["entries"]
        probe = dict(cwd = cwd, incarnation = "retired", conversation_id = "first", action = "read")
        assert (
            await client.post("/api/coding/memory/action", headers = native, json = probe)
        ).status_code == 403
        assert (await client.get(path, headers = owner)).json()["project_mode"] is None
        assert (await call("read", arguments = {"scope": "project"}))["error"]
        first, second = tmp_path / "a" / "repo", tmp_path / "b" / "repo"
        first.mkdir(parents = True)
        second.mkdir(parents = True)
        chat_memory.update(None, "editor", "Kate", (await call())["revision"])

        async def project_edit(snapshot, value):
            return await call(
                "update",
                revision = snapshot["revision"],
                project = snapshot["project"],
                arguments = {"scope": "project", "key": "editor", "value": value},
            )

        async def mode(snapshot, value):
            data = {"project_id": snapshot["project"]["id"], "project_mode": value}
            return await client.put(
                f"/api/coding/conversations/{chat}/memory", headers = owner, json = data
            )

        cwd, chat = str(first), "alpha"
        a = await project_edit(await call(), "Nano")
        assert "Nano" in (await call(conversation_id = "other"))["text"]
        assert (await project_edit(a, "Micro"))["project"]["revision"] == 2
        assert (await project_edit(a, "Stale"))["error"]
        a = await call()
        assert "Micro" in a["text"] and "Kate" in a["text"]
        cwd, chat = str(second), "beta"
        previous = "/api/coding/conversations/alpha/memory"
        assert (await client.get(previous, headers = owner)).status_code == 409
        await call(conversation_id = "alpha", expected = 409)
        assert "Micro" not in (await call())["text"]
        assert (await mode(a, "off")).status_code == 409
        b = await project_edit(await call(), "Zed")
        assert (await project_edit(b, "Vim"))["project"]["revision"] == 2
        assert (await project_edit(a, None))["error"]
        assert (await mode(b, "project_only")).is_success
        isolated = await call()
        assert "Vim" in isolated["text"] and "Kate" not in isolated["text"]
        assert (
            await call(
                "read", arguments = {"scope": "personal"}, project = isolated["project"], revision = 0
            )
        )["error"]
        assert (await project_edit(isolated, None))["text"] == "Forgot editor."
        assert not (await call())["text"]
        assert (await mode(isolated, "off")).is_success
        assert not (await call(conversation_id = "other-beta"))["enabled"]
        cwd, chat = str(first), "alpha"
        assert (await call())["text"] == a["text"]
        monkeypatch.setattr("state.tool_policy.get_tool_policy", lambda: False)
        assert not (await call())["enabled"]
        monkeypatch.setattr("state.tool_policy.get_tool_policy", lambda: True)
        monkeypatch.setattr("utils.host_policy.tunnel_connector_active", lambda: True)
        monkeypatch.setattr(
            "utils.remote_access_settings.remote_access_allows_tools", lambda: False
        )
        assert not (await call())["enabled"]
        assert not (await client.get(previous, headers = owner)).json()["available"]
        monkeypatch.setattr("utils.remote_access_settings.remote_access_allows_tools", lambda: True)
        assert (await call())["enabled"]
        studio_db.upsert_app_settings({"learned_memory_enabled": False}, read_back = False)
        assert not (await call("read"))["enabled"]


async def _empty_catalog(subject):
    return dict(id = "studio-local", name = "Studio local", models = [])


@pytest.mark.asyncio
async def test_disconnected_acquire_and_early_release_reconcile_exact_operation(monkeypatch):
    from core.inference import llama_keepwarm

    released = []
    monkeypatch.setattr(llama_keepwarm, "release_coding_model", released.append)
    started, finish = asyncio.Event(), asyncio.Event()
    serving = CodingLocalServing("incarnation", "private-key", "unsloth")

    async def load(data, request, operation):
        started.set()
        await finish.wait()
        operation.state = "protected"
        operation.result = dict(
            token = data["operation_id"], model_id = data["model_id"], api_model = data["api_model"]
        )
        return operation.result

    monkeypatch.setattr(serving, "_load", load)
    acquisition = asyncio.create_task(serving.acquire(body(), None))
    await started.wait()
    acquisition.cancel()
    with pytest.raises(asyncio.CancelledError):
        await acquisition
    assert serving.inspect("op-1")["state"] == "pending"
    release = asyncio.create_task(serving.release("op-1"))
    await asyncio.sleep(0)
    assert not release.done()
    assert released == []
    finish.set()
    assert await release == {"state": "released"}
    assert released == ["op-1"]
    assert await serving.release("op-1") == {"state": "released"}
    assert released == ["op-1"]
    with pytest.raises(CodingRuntimeError, match = "already released"):
        await serving.acquire(body(), None)
    await serving.release("not-delivered")
    with pytest.raises(CodingRuntimeError, match = "already released"):
        await serving.acquire(body("not-delivered"), None)


@pytest.mark.asyncio
async def test_receipt_capacity_fences_unadmitted_acquires_without_blocking_cleanup(monkeypatch):
    monkeypatch.setattr("core.coding_local_models.LOCAL_RECEIPT_LIMIT", 1)
    serving = CodingLocalServing("incarnation", "private-key", "unsloth")
    await serving.release("original")
    with pytest.raises(CodingRuntimeError, match = "Too many local model loads"):
        await serving.acquire(body("fresh"), None)
    assert serving.inspect("fresh") == {"state": "released"}
    assert await serving.release("fresh") == {"state": "released"}
    assert tuple(serving.operations) == ("original",)
    with pytest.raises(CodingRuntimeError, match = "Too many local model loads"):
        await serving.acquire(body("fresh"), None)
    await serving.close(clean = True)


@pytest.mark.asyncio
async def test_failed_cleanup_never_marks_released_or_drops_another_request(monkeypatch):
    from core.inference import llama_keepwarm

    serving = CodingLocalServing("incarnation", "private-key", "unsloth")

    async def load(data, request, operation):
        operation.state = "protected"
        operation.result = dict(
            token = data["operation_id"], model_id = "local-model", api_model = "wire"
        )
        return operation.result

    monkeypatch.setattr(serving, "_load", load)
    await serving.acquire(body(), None)
    await serving.acquire(body("op-2"), None)

    def fail(identifier):
        raise RuntimeError("failed cleanup fixture")

    monkeypatch.setattr(llama_keepwarm, "release_coding_model", fail)
    with pytest.raises(RuntimeError, match = "cleanup"):
        await serving.release("op-1")
    assert serving.inspect("op-1")["state"] == "protected"
    assert serving.inspect("op-2")["state"] == "protected"
    await serving.close(clean = False)
    assert serving.inspect("op-1")["state"] == "protected"
    assert serving.inspect("op-2")["state"] == "protected"


@pytest.mark.asyncio
async def test_host_origin_is_socket_not_browser_host_and_key_is_revoked(coding_app, monkeypatch):
    app, _ = coding_app
    runtime = CodingRuntime()
    scope = dict(
        type = "http",
        app = app,
        server = ("0.0.0.0", 8800),
        headers = [(b"host", b"credential-exfil.invalid")],
    )
    request = Request(scope)
    monkeypatch.delenv("UNSLOTH_MIMIR_STUDIO_URL", raising = False)
    await configure_local(runtime, app, request)
    assert runtime._local_origin == "http://127.0.0.1:8800"
    key = runtime.local_serving.key
    assert storage.validate_api_key(key) == "unsloth"
    await runtime.close()
    assert storage.validate_api_key(key) is None


@pytest.mark.asyncio
async def test_cold_events_configure_local_serving_before_native_start(coding_app, monkeypatch):
    app, headers = coding_app
    runtime = CodingRuntime()
    app.state.coding_runtime = runtime
    monkeypatch.setenv("UNSLOTH_MIMIR_STUDIO_URL", "http://127.0.0.1:8800")

    async def subscribe(identifier, *, expected_generation = None):
        assert expected_generation == 1, "SSE must preserve the opened owner's runtime fence"
        assert (
            runtime.local_serving is not None
        ), "SSE must configure serving before starting native execution"
        raise CodingRuntimeError("not_found", "Unknown saved conversation")

    monkeypatch.setattr(runtime, "subscribe", subscribe)
    async with httpx.AsyncClient(
        transport = httpx.ASGITransport(app = app), base_url = "http://test", headers = headers
    ) as client:
        response = await client.get("/api/coding/conversations/unknown/events")
        assert response.status_code == 404
    await runtime.close()


async def configure_local(
    runtime,
    app,
    request = None,
):
    from fastapi.security import HTTPAuthorizationCredentials
    from auth.authentication import create_access_token, get_current_credential

    await get_current_credential(
        HTTPAuthorizationCredentials(scheme = "Bearer", credentials = create_access_token("unsloth"))
    )
    if request is None:
        request = Request(dict(type = "http", app = app, server = ("127.0.0.1", 8800), headers = []))
    await runtime.configure_local_serving(request)


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True, "twice"])
async def test_inflight_credential_mint_is_reconciled_on_shutdown_or_cancellation(
    coding_app, monkeypatch, cancel
):
    import threading

    app, _ = coding_app
    runtime = CodingRuntime()
    entered, proceed, minted = threading.Event(), threading.Event(), threading.Event()
    original = storage.create_api_key
    keys = []

    def create(*args, **kwargs):
        entered.set()
        assert proceed.wait(5)
        result = original(*args, **kwargs)
        keys.append(result[0])
        minted.set()
        return result

    monkeypatch.setattr(storage, "create_api_key", create)
    monkeypatch.delenv("UNSLOTH_MIMIR_STUDIO_URL", raising = False)
    setup = asyncio.create_task(configure_local(runtime, app))
    assert await asyncio.to_thread(entered.wait, 5)
    if cancel:
        setup.cancel()
        if cancel == "twice":
            await asyncio.sleep(0)  # first cancellation enters mint reconciliation
            setup.cancel()
        closing = None
    else:
        closing = asyncio.create_task(runtime.close())
        await asyncio.sleep(0)
    proceed.set()
    await asyncio.gather(setup, *([closing] if closing else []), return_exceptions = True)
    assert await asyncio.to_thread(minted.wait, 5)
    assert len(keys) > 0
    active_credentials = sum(storage.validate_api_key(key) is not None for key in keys)
    assert active_credentials == 0
    assert runtime._local_key_id is None


@pytest.mark.asyncio
async def test_already_reaped_process_retires_key_but_retains_failed_cleanup_holds(coding_app):
    from core.coding_local_models import LocalOperation

    app, _ = coding_app
    runtime = CodingRuntime()
    await configure_local(runtime, app)
    serving = runtime.local_serving
    key = serving.key
    serving.operations["unconfirmed"] = LocalOperation((), state = "protected")
    reader = asyncio.StreamReader()
    reader.feed_eof()

    async def wait():
        return 1

    runtime.process = SimpleNamespace(
        stdout = reader, stdin = SimpleNamespace(close = lambda: None), returncode = 1, wait = wait
    )
    await runtime._read_responses()
    assert runtime._shutdown_task is not None
    await runtime._shutdown_task
    assert storage.validate_api_key(key) is None
    assert serving.inspect("unconfirmed")["state"] == "protected"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "origin",
    [
        "https://remote.invalid",
        "http://user:secret@localhost:8800",
        "http://localhost:8800/path",
        "http://localhost:8800?key=secret",
        "http://localhost:8800",
        "https://127.0.0.1:8800",
        "https://[::1]:8800",
        "http://127.0.0.1:bad",
        "http://127.0.0.1:65536",
        "http://[invalid]:8800",
    ],
)
async def test_unsafe_serving_origins_refused_without_minting_key(coding_app, monkeypatch, origin):
    app, _ = coding_app
    runtime = CodingRuntime()
    monkeypatch.setenv("UNSLOTH_MIMIR_STUDIO_URL", origin)

    def forbidden_mint(*args, **kwargs):
        raise AssertionError(
            "An unsupported native serving origin must be refused before credential creation"
        )

    monkeypatch.setattr(storage, "create_api_key", forbidden_mint)
    request = Request(dict(type = "http", app = app, headers = []))
    with pytest.raises(CodingRuntimeError) as refused:
        await configure_local(runtime, app, request)
    assert refused.value.code == "invalid"
    assert runtime._local_key_id is None
    assert runtime.local_serving is None


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["http://127.0.0.1:8800", "http://[::1]:8800/"])
async def test_supported_native_serving_origins_mint_and_retire_key(
    coding_app, monkeypatch, origin
):
    app, _ = coding_app
    runtime = CodingRuntime()
    monkeypatch.setenv("UNSLOTH_MIMIR_STUDIO_URL", origin)
    await configure_local(runtime, app)
    assert runtime._local_origin == origin.rstrip("/")
    key = runtime.local_serving.key
    assert storage.validate_api_key(key) == "unsloth"
    await runtime.close()
    assert storage.validate_api_key(key) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("package", [False, True])
@pytest.mark.parametrize("outcome", ["success", "error", "cancel"])
async def test_private_bootstrap_pipe_never_exports_key_and_closes_on_every_spawn_outcome(
    monkeypatch, tmp_path, package, outcome
):
    import json
    import os
    import stat
    from unittest.mock import AsyncMock

    runtime = CodingRuntime("bounded-native-fixture")
    runtime.bundle = development_bundle(tmp_path) if package else None
    runtime._local_origin = "http://127.0.0.1:8800"
    runtime.local_serving = CodingLocalServing(
        "4d6bb14e-2af3-446c-bfe3-c94d7cd08b55", "bounded-bootstrap-fixture", "unsloth"
    )
    monkeypatch.setenv("MIMIR_STUDIO_LOCAL_FD", "ambient-inherited-fixture")
    descriptors = []
    calls = []

    async def spawn(*args, **kwargs):
        environment = kwargs["env"]
        calls.append(args[2])
        assert "bounded-bootstrap-fixture" not in str(environment)
        if args[2] in {"install", "list"}:
            assert "MIMIR_STUDIO_LOCAL_FD" not in environment
            assert not kwargs.get("pass_fds")
            return SimpleNamespace(
                communicate = AsyncMock(return_value = (json.dumps(catalog()).encode(), None)),
                returncode = 0,
            )
        number = int(environment["MIMIR_STUDIO_LOCAL_FD"])
        if os.name == "nt":
            import msvcrt

            assert kwargs["startupinfo"].lpAttributeList == {"handle_list": [number]}
            assert os.get_handle_inheritable(number)
            descriptor = msvcrt.open_osfhandle(number, os.O_RDONLY)
        else:
            (descriptor,) = kwargs["pass_fds"]
            assert descriptor == number
        descriptors.append(descriptor)
        assert stat.S_ISFIFO(os.fstat(descriptor).st_mode)
        payload = os.read(descriptor, 16385)
        assert os.read(descriptor, 1) == b"", "The writer must be closed before native startup"
        assert json.loads(payload) == {
            "origin": runtime._local_origin,
            "key": "bounded-bootstrap-fixture",
            "incarnation": runtime.local_serving.incarnation,
        }
        if outcome == "error":
            raise OSError("bounded spawn failure")
        if outcome == "cancel":
            raise asyncio.CancelledError()
        return SimpleNamespace(stdin = None, returncode = 0, wait = AsyncMock(return_value = 0))

    async def idle_reader():
        return

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    monkeypatch.setattr(runtime, "_read_responses", idle_reader)
    monkeypatch.setattr(runtime, "_drain_stderr", idle_reader)
    try:
        if outcome == "success":
            await runtime.start()
            assert runtime.process is not None
        elif outcome == "error":
            with pytest.raises(CodingRuntimeError, match = "couldn't start its coding agent"):
                await runtime.start()
        else:
            with pytest.raises(asyncio.CancelledError):
                await runtime.start()
        assert calls == (["install"] * 3 if package else []) + ["list", "run"]
        assert len(descriptors) == 1
        with pytest.raises(OSError):
            os.fstat(descriptors[0])
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_a_child_reads_the_handed_over_pipe_and_its_own_child_does_not():
    import os
    import sys

    from core.coding_runtime import _hand_over

    read = """
import os, subprocess, sys
number = int(sys.argv[1])
if os.name == "nt":
    import msvcrt
    try: number = msvcrt.open_osfhandle(number, os.O_RDONLY)
    except OSError: sys.exit("closed")
try: print(os.read(number, 4096).decode())
except OSError: sys.exit("closed")
if len(sys.argv) > 2: sys.exit(subprocess.run([sys.executable, "-c", sys.argv[2], sys.argv[1]], stdout = subprocess.DEVNULL).returncode + 40)
"""
    read_fd, write_fd = os.pipe()
    try:
        os.write(write_fd, b"the key")
        os.close(write_fd)
        number, options = _hand_over(read_fd)
        child = await asyncio.create_subprocess_exec(
            sys.executable, "-c", read, str(number), read, stdout = asyncio.subprocess.PIPE, **options
        )
        output, _ = await child.communicate()
    finally:
        os.close(read_fd)
    assert output.decode().strip() == "the key"
    assert child.returncode == 41


@pytest.mark.asyncio
async def test_failed_mint_retirement_is_reconciled_before_replacement_key(coding_app, monkeypatch):
    import threading

    app, _ = coding_app
    runtime = CodingRuntime()
    entered, proceed = threading.Event(), threading.Event()
    create = storage.create_api_key
    revoke = storage.revoke_internal_api_key
    keys = []
    key_ids = []
    revocations = []

    def mint(*args, **kwargs):
        if not keys:
            entered.set()
            assert proceed.wait(5)
        result = create(*args, **kwargs)
        keys.append(result[0])
        key_ids.append(result[1]["id"])
        return result

    def retire(identifier):
        revocations.append(identifier)
        if len(revocations) == 1:
            raise RuntimeError("bounded retirement failure")
        return revoke(identifier)

    monkeypatch.setattr(storage, "create_api_key", mint)
    monkeypatch.setattr(storage, "revoke_internal_api_key", retire)
    monkeypatch.delenv("UNSLOTH_MIMIR_STUDIO_URL", raising = False)
    setup = asyncio.create_task(configure_local(runtime, app))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        setup.cancel()
        proceed.set()
        with pytest.raises(RuntimeError, match = "bounded retirement failure"):
            await setup
        assert runtime._local_key_id is not None
        assert runtime.local_serving is None
        await configure_local(runtime, app)
        original_active = storage.validate_api_key(keys[0]) is not None
        assert (
            not original_active
        ), "The retired credential must be reconciled before its ownership ID is replaced"
        assert len(keys) == 2
        await runtime.close()
        active_credentials = sum(storage.validate_api_key(key) is not None for key in keys)
        assert active_credentials == 0
    finally:
        proceed.set()
        await asyncio.gather(setup, return_exceptions = True)
        await runtime.close()
        for identifier in key_ids:
            revoke(identifier)
