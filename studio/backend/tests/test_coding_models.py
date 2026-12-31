# SPDX-License-Identifier: AGPL-3.0-only
"""Authenticated model refresh delegates to the retained native owner."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from unittest.mock import AsyncMock

import httpx
import pytest

from core import coding_connections, coding_runtime
from core.coding_runtime import CodingRuntime, CodingRuntimeError
from utils.account_context import OWNER
from .test_coding import RuntimeDouble, coding_app


@pytest.mark.asyncio
@pytest.mark.parametrize("restart", [False, True])
async def test_open_during_subscription_refresh(monkeypatch, restart):
    started, release = asyncio.Event(), asyncio.Event()
    providers = []

    async def refresh(*, force):
        assert force
        started.set()
        await release.wait()
        providers.append({"id": "refreshed"})

    account = replace(OWNER, credential_gen = "login")
    monkeypatch.setattr(coding_runtime, "current_account", lambda: account)
    monkeypatch.setattr(coding_connections, "refresh_codex_catalogs", refresh)
    monkeypatch.setattr(coding_connections, "provider_snapshot", lambda *_: providers.copy())
    runtime = CodingRuntime()
    runtime._connection_origin = "http://localhost"
    runtime.start = AsyncMock()
    runtime._request = AsyncMock()
    task = asyncio.create_task(runtime.command("models.refresh"))
    try:
        await asyncio.wait_for(started.wait(), 2)
        await asyncio.wait_for(runtime.command("open", {"conversation_id": "other"}), 2)
        runtime._request.assert_awaited_once_with(
            "open", {"conversation_id": "other"}, expected_generation = 0
        )
        if restart:
            runtime._generation += 1
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions = True)
    if restart:
        with pytest.raises(CodingRuntimeError, match = "restarted"):
            await task
        runtime._request.assert_awaited_once()
    else:
        await task
        _, sync, refresh_call = runtime._request.await_args_list
        assert sync.args == ("sync_providers", {"providers": [{"id": "refreshed"}]})
        assert refresh_call.args[0] == "models.refresh"


@pytest.mark.asyncio
async def test_model_inventory_and_refresh_keep_native_identity_and_never_reopen(coding_app):
    app, headers = coding_app
    calls = []
    catalog = [
        {
            "id": "external",
            "name": "External",
            "models": [
                {
                    "id": "local/alias",
                    "api_model": "wire-id",
                    "name": "Label",
                    "reasoning": "unsupported",
                    "default_reasoning": None,
                }
            ],
        }
    ]

    class Runtime(RuntimeDouble):
        async def command(self, method, params):
            calls.append((method, params))
            assert method in ("models", "models.refresh")
            return catalog

    app.state.coding_runtime = Runtime()
    async with httpx.AsyncClient(
        transport = httpx.ASGITransport(app = app), base_url = "http://test", headers = headers
    ) as client:
        for method, suffix in (("GET", ""), ("POST", "/refresh")):
            response = await client.request(
                method, "/api/coding/conversations/exact-id/models" + suffix
            )
            assert response.status_code == 200
            assert response.json() == catalog
            assert response.headers["cache-control"] == "no-store"
    assert calls == [
        ("models", {"conversation_id": "exact-id"}),
        ("models.refresh", {"conversation_id": "exact-id"}),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("code,status", [("not_found", 404), ("failed", 502), ("busy", 409)])
async def test_refresh_failure_is_explicit_and_not_replayed(coding_app, code, status):
    app, headers = coding_app
    calls = []

    class Runtime(RuntimeDouble):
        async def command(self, method, params):
            calls.append((method, params))
            raise CodingRuntimeError(code, "Refresh failed; selection and history retained.")

    app.state.coding_runtime = Runtime()
    async with httpx.AsyncClient(
        transport = httpx.ASGITransport(app = app), base_url = "http://test", headers = headers
    ) as client:
        response = await client.post("/api/coding/conversations/exact-id/models/refresh")
        assert response.status_code == status
        assert "selection and history retained" in response.json()["detail"]
    assert calls == [("models.refresh", {"conversation_id": "exact-id"})]
