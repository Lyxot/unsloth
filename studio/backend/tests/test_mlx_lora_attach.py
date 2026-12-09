# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

from __future__ import annotations

import json
import os
import platform
import sys
import threading
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from core.inference import mlx_inference, mlx_lora_attach, orchestrator
from core.inference.mlx_inference import MLXInferenceBackend

_NOT_APPLE = sys.platform != "darwin" or platform.machine() != "arm64"


def _adapter(folder, paths, in_dim, extra):
    import mlx.core as mx

    folder.mkdir()
    shapes = (("a", (in_dim, 2)), ("b", (2, 16)))
    tensors = {f"{p}.lora_{ab}": mx.random.normal(s) for p in paths for ab, s in shapes}
    tensors.update({key: mx.zeros((16, 16)) for key in extra})
    mx.save_safetensors(str(folder / "adapters.safetensors"), tensors)
    config = {"lora_parameters": {"rank": 2, "scale": 2.0}, "unsloth_mlx_lora_module_paths": paths}
    (folder / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "lora", **config}))
    return str(folder)


@pytest.mark.skipif(_NOT_APPLE, reason = "MLX runs on Apple Silicon only")
def test_attach_detach_and_refusals_on_a_real_mlx_model(tmp_path, monkeypatch):
    pytest.importorskip("unsloth_zoo.mlx.loader")
    import mlx.core as mx
    import mlx.nn as nn

    model, x = nn.Sequential(nn.Linear(16, 16), nn.Linear(16, 16)), mx.random.normal((3, 16))
    base_modules, base, both = dict(model.named_modules()), model(x), ["layers.0", "layers.1"]
    ok = _adapter(tmp_path / "ok", both, 16, ())
    wrapped, note = mlx_lora_attach.attach_lora_adapter(model, ok)
    assert sorted(path for path, _ in wrapped) == both and note is None
    assert not any(m.training for _, m in model.named_modules())
    adapted, removed = model(x), mlx_lora_attach.detach_lora_adapter(model, wrapped)
    assert not mx.allclose(adapted, base)
    assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    assert mlx_lora_attach.detach_lora_adapter(model, removed) and mx.array_equal(model(x), adapted)
    mlx_lora_attach.detach_lora_adapter(model, wrapped)

    real = mlx_lora_attach._attach_mlx
    tamper = lambda m, *a: (real(m, *a), setattr(m.layers[1].linear, "bias", mx.zeros((16,))))
    monkeypatch.setattr(mlx_lora_attach, "_attach_mlx", tamper)
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "base weights"):
        mlx_lora_attach.attach_lora_adapter(model, ok)
    assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    monkeypatch.undo()
    for name, paths, extra, dim in (("w", both[:1], ["layers.1.weight"], 16), ("s", both, (), 8)):
        with pytest.raises(mlx_lora_attach.LoraAttachRefused):
            mlx_lora_attach.attach_lora_adapter(model, _adapter(tmp_path / name, paths, dim, extra))
        assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    half = {k: v for k, v in mx.load(f"{ok}/adapters.safetensors").items() if k[-1] != "b"}
    mx.save_safetensors(f"{ok}/adapters.safetensors", {**half, "layers.0.lora_b": base[:2]})
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "incomplete"):
        mlx_lora_attach.attach_lora_adapter(model, ok)
    assert dict(model.named_modules()) == base_modules
    table = nn.Sequential(nn.Embedding(16, 16))
    table_modules, folder = dict(table.named_modules()), _adapter(tmp_path / "e", both[:1], 16, ())
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "embeddings"):
        mlx_lora_attach.attach_lora_adapter(table, folder, embeddings = False)
    assert dict(table.named_modules()) == table_modules
    assert len(mlx_lora_attach.attach_lora_adapter(table, folder)[0]) == 1


@contextmanager
def _fused(model):
    model.fusions += 1
    yield model
    model.fusions -= 1


def _held_backend(monkeypatch, **entry):
    backend, model = MLXInferenceBackend.__new__(MLXInferenceBackend), SimpleNamespace(fusions = 0)
    vars(backend).update(
        models = {"org/m": dict(entry)},
        active_model_name = "org/m",
        _model = model,
        _generation_lock = threading.Lock(),
        _fuses_moe = True,
        _runtime_lora = None,
        _distributed_world_size = 1,
        **{state: {"active": False} for state in ("_fast_verify", "_ane_prefill")},
        _speculative_draft = None,
        _prompt_cache_room = 7,
        _inference_only = True,
        _int8_prefill = {"active": False},
        scopes = [],
        _model_fusion = mlx_inference.ExitStack(),
        cleared = 0,
        calls = [],
    )

    backend._clear_prompt_cache = lambda: vars(backend).update(
        cleared = backend.cleared + 1, _prompt_cache_room = None
    )
    backend._model_fusion.enter_context(_fused(model))
    monkeypatch.setattr(mlx_inference, "_mlx_optional_fusion", lambda _name, m: _fused(m))

    zoo = {
        "release_inference_only": lambda _m: backend.scopes.append(("left", len(backend.calls))),
        "serve_inference_only": lambda _m, int8_prefill, ane_prefill: backend.scopes.append(
            ("kept", len(backend.calls), ane_prefill)
        ),
    }
    monkeypatch.setattr(mlx_inference, "_mlx_inference_patch", zoo.get)

    def attach(_model, path, embeddings):
        path = os.path.relpath(path)
        backend.calls.append(("attach", path, _model.fusions))
        backend.embeddings = embeddings
        if path == "bad":
            raise mlx_lora_attach.LoraAttachRefused("does not fit")
        return [(path, "base")], None

    monkeypatch.setattr(mlx_lora_attach, "attach_lora_adapter", attach)
    detach = lambda _m, wrapped: backend.calls.append(("detach", wrapped)) or [("lora", wrapped)]
    monkeypatch.setattr(mlx_lora_attach, "detach_lora_adapter", detach)
    return backend, model


def test_the_backend_switches_detaches_and_keeps_the_moe_fusion_off_while_attached(monkeypatch):
    backend, model = _held_backend(monkeypatch)
    assert backend.set_lora_adapter("a")["mlx_lora_adapter"] == os.path.abspath("a")
    assert backend.calls == [("attach", "a", 0)] and model.fusions == 0 and backend.embeddings
    # Zoo's kept generation scopes are left before the modules change and entered afresh after.
    assert backend.scopes == [("left", 0), ("kept", 1, False)]
    backend.set_lora_adapter("b")
    assert backend.calls[1:] == [("detach", [("a", "base")]), ("attach", "b", 0)]
    assert backend.set_lora_adapter(None)["mlx_lora_adapter"] is None
    assert backend.calls[-1] == ("detach", [("b", "base")]) and model.fusions == 1
    assert backend.cleared == 3 and backend._prompt_cache_room == 7
    assert backend.set_lora_adapter(None) and model.fusions == 1
    backend.set_lora_adapter("a")
    with pytest.raises(mlx_lora_attach.LoraAttachRefused):
        backend.set_lora_adapter("bad")
    assert backend.scopes[-1] == ("kept", len(backend.calls), False)
    restored = ("detach", [("lora", [("a", "base")])])
    assert backend.calls[-2:] == [("attach", "bad", 0), restored] and model.fusions == 0
    assert backend._runtime_lora == (os.path.abspath("a"), [("a", "base")])
    assert backend.models["org/m"]["mlx_lora_adapter"] == os.path.abspath("a")
    for refused in ({"is_lora": True}, {}):
        backend, model = _held_backend(monkeypatch, **refused)
        backend._fast_verify["active"] = not refused
        with pytest.raises(mlx_lora_attach.LoraAttachRefused):
            backend.set_lora_adapter("a")
        assert backend.calls == [] and model.fusions == 1
    backend._fast_verify["active"], backend._speculative_draft = False, SimpleNamespace()
    assert backend.set_lora_adapter("a") and backend.embeddings is False


def test_the_parent_mirrors_the_attached_adapter_and_raises_a_refusal():
    sent, reply = [], {"fields": {"mlx_lora_adapter": "/a"}, "error": None}
    backend = orchestrator.InferenceOrchestrator.__new__(orchestrator.InferenceOrchestrator)
    vars(backend).update(
        _proc = SimpleNamespace(is_alive = lambda: True),
        active_model_name = "org/m",
        models = {"org/m": {"is_mlx": True}},
        _unload_pending = False,
        _worker_reserved_for = None,
        _active_cancel_events = set(),
        _replies_in_flight = lambda: 0,
        _wait_worker_idle = lambda: True,
        _send_cmd = sent.append,
        _wait_response = lambda kind, timeout, expected_request_id: (
            reply if expected_request_id == sent[-1]["request_id"] else None
        ),
    )
    for lock in ("_dispatcher_lifecycle", "_gen", "_active_cancel", "_send_order"):
        setattr(backend, f"{lock}_lock", threading.Lock())
    backend._worker_released = threading.Condition(backend._dispatcher_lifecycle_lock)
    assert backend.set_mlx_lora_adapter("org/m", "/a")["mlx_lora_adapter"] == "/a"
    assert sent[0]["type"] == "set_lora_adapter" and sent[0]["adapter_path"] == "/a"
    assert backend.models["org/m"]["mlx_lora_adapter"] == "/a"
    for refused, error, kept in ((True, ValueError, "/a"), (False, RuntimeError, None)):
        reply = {"fields": {"mlx_lora_adapter": kept}, "error": "no fit", "refused": refused}
        with pytest.raises(error, match = "no fit") as raised:
            backend.set_mlx_lora_adapter("org/m", "/b")
        assert isinstance(raised.value, ValueError) is refused
        assert backend.models["org/m"]["mlx_lora_adapter"] == kept
    assert backend._worker_reserved_for is None and not backend._gen_lock.locked()


def test_attach_route_finds_the_resident_by_its_load_name(tmp_path, monkeypatch):
    from routes import inference as routes

    (run := tmp_path / "my-run" / "checkpoint-100").mkdir(parents = True)
    monkeypatch.setattr("utils.paths.outputs_root", lambda: tmp_path)
    for active, advertised, names in (
        ("/hub/models--org--m/snapshots/abc", None, ["org/m"]),
        (str(run), "lms/org-m", ["my-run/checkpoint-100", f"{run}/", "lms/org-m"]),
    ):
        resident = SimpleNamespace(active_model_name = active, _openai_advertised_id = advertised)
        monkeypatch.setattr(routes, "get_inference_backend", lambda: resident)
        assert all(routes._resident_mlx_name(resident, name) == active for name in names)
        assert routes._resident_mlx_name(resident, "other/m") == "other/m"
