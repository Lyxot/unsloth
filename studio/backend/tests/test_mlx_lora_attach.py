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


def _adapter(
    folder,
    paths,
    in_dim,
    extra,
    scale = 2.0,
):
    import mlx.core as mx

    folder.mkdir()
    shapes = (("a", (in_dim, 2)), ("b", (2, 16)))
    tensors = {f"{p}.lora_{ab}": mx.random.normal(s) for p in paths for ab, s in shapes}
    tensors.update(extra)
    mx.save_safetensors(str(folder / "adapters.safetensors"), tensors)
    config = {
        "lora_parameters": {"rank": 2, "scale": scale},
        "unsloth_mlx_lora_module_paths": paths,
    }
    (folder / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "lora", **config}))
    return str(folder)


@pytest.mark.skipif(_NOT_APPLE, reason = "MLX runs on Apple Silicon only")
def test_attach_detach_and_refusals_on_a_real_mlx_model(tmp_path, monkeypatch):
    pytest.importorskip("unsloth_zoo.mlx.loader")
    import mlx.core as mx
    import mlx.nn as nn

    model, x = nn.Sequential(nn.Linear(16, 16), nn.Linear(16, 16)), mx.random.normal((3, 16))
    base_modules, base, both = dict(model.named_modules()), model(x), ["layers.0", "layers.1"]
    ok = _adapter(tmp_path / "ok", both, 16, {})
    wrapped, note = mlx_lora_attach.attach_lora_adapter(model, ok)
    assert sorted(path for path, _ in wrapped) == both and note is None
    assert not any(m.training for _, m in model.named_modules())
    adapted, removed = model(x), mlx_lora_attach.detach_lora_adapter(model, wrapped)
    assert not mx.allclose(adapted, base)
    assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    assert mlx_lora_attach.detach_lora_adapter(model, removed) and mx.array_equal(model(x), adapted)
    mlx_lora_attach.detach_lora_adapter(model, wrapped)

    real = mlx_lora_attach._attach_mlx
    tamper = lambda m, *a: (real(m, *a), m.layers[1].linear.update({"bias": mx.zeros((16,))}))
    monkeypatch.setattr(mlx_lora_attach, "_attach_mlx", tamper)
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "wrote into a base module"):
        mlx_lora_attach.attach_lora_adapter(model, ok)
    assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    monkeypatch.undo()
    with pytest.raises(mlx_lora_attach.LoraAttachRefused):
        mlx_lora_attach.attach_lora_adapter(model, _adapter(tmp_path / "s", both, 8, {}))
    assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    cut = _adapter(tmp_path / "cut", both, 16, {})
    data = open(f"{cut}/adapters.safetensors", "rb").read()
    open(f"{cut}/adapters.safetensors", "wb").write(data[: len(data) // 2])
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "Could not read"):
        mlx_lora_attach.attach_lora_adapter(model, cut)
    peft = tmp_path / "peft"
    peft.mkdir()
    (peft / "adapter_config.json").write_text(
        json.dumps({"peft_type": "LORA", "r": 2, "lora_alpha": 4, "target_modules": ["0"]})
    )
    factors = (("A", (2, 16)), ("B", (16, 2)))
    zeros = {f"base_model.model.layers.0.lora_{k}.weight": mx.zeros(s) for k, s in factors}
    mx.save_safetensors(str(peft / "adapter_model.safetensors"), zeros)
    weights = (peft / "adapter_model.safetensors").read_bytes()

    def unreadable(*_args, **_kwargs):
        (peft / "adapter_model.safetensors").write_bytes(weights[: len(weights) // 2])
        raise RuntimeError("truncated")

    monkeypatch.setattr("unsloth_zoo.mlx.utils.attach_and_bind_peft_adapter", unreadable)
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "Could not read"):
        mlx_lora_attach.attach_lora_adapter(model, str(peft))
    (peft / "adapter_model.safetensors").write_bytes(weights)

    def faulted(*_args, **_kwargs):
        raise RuntimeError("command buffer")

    monkeypatch.setattr("unsloth_zoo.mlx.utils.attach_and_bind_peft_adapter", faulted)
    with pytest.raises(RuntimeError, match = "command buffer"):
        mlx_lora_attach.attach_lora_adapter(model, str(peft))
    monkeypatch.undo()
    assert dict(model.named_modules()) == base_modules
    extra = {"layers.1.weight": mx.zeros((16, 16)), "layers.0.linear.bias": mx.ones((16,))}
    full = _adapter(tmp_path / "w", both[:1], 16, extra)
    bias_only = _adapter(tmp_path / "wb", both[:1], 16, {"layers.0.linear.bias": mx.ones((16,))})
    for folder in (full, bias_only):
        with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "scale 1"):
            mlx_lora_attach.attach_lora_adapters(model, [(folder, 0.0)])
        assert dict(model.named_modules()) == base_modules
    wrapped, _ = mlx_lora_attach.attach_lora_adapters(model, [(full, 1.0)])
    assert mx.array_equal(model(x), mx.broadcast_to(model.layers[1].bias, base.shape))
    assert mx.array_equal(model.layers[0].linear.bias, mx.ones((16,)))
    model._studio_runtime_lora = wrapped
    with mlx_inference._temporary_mlx_adapter_state(model, False):
        assert mx.array_equal(model(x), base)
    assert mx.array_equal(model(x), mx.broadcast_to(model.layers[1].bias, base.shape))
    assert hasattr(model.layers[0], "lora_a")
    assert mx.array_equal(model.layers[0].linear.bias, mx.ones((16,)))
    mlx_lora_attach.detach_lora_adapter(model, wrapped)
    assert dict(model.named_modules()) == base_modules and mx.array_equal(model(x), base)
    dora = _adapter(tmp_path / "d", both[:1], 16, {"layers.0.m": mx.ones((16,))})
    config = json.loads((tmp_path / "d" / "adapter_config.json").read_text())
    (tmp_path / "d" / "adapter_config.json").write_text(
        json.dumps({**config, "fine_tune_type": "dora"})
    )
    for scale in (0.0, 0.5):
        with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "scale 1"):
            mlx_lora_attach.attach_lora_adapters(model, [(dora, scale)])
        assert dict(model.named_modules()) == base_modules
    wrapped, _ = mlx_lora_attach.attach_lora_adapters(model, [(dora, 1.0)])
    mlx_lora_attach.detach_lora_adapter(model, wrapped)
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "only on its own"):
        mlx_lora_attach.attach_lora_adapters(model, [(ok, 1.0), (full, 1.0)])
    assert dict(model.named_modules()) == base_modules
    q = nn.Sequential(nn.QuantizedLinear(32, 16, group_size = 32, bits = 8), nn.Linear(16, 16))
    x32, w = mx.random.normal((3, 32)), mx.random.normal((16, 32))
    qbase, folder = q(x32), _adapter(tmp_path / "q", ["layers.1"], 16, {"layers.0.weight": w})
    wrapped, _ = mlx_lora_attach.attach_lora_adapter(q, folder)
    assert mx.allclose(q.layers[0](x32), x32 @ w.T + q.layers[0].bias, atol = 1e-4)
    mlx_lora_attach.detach_lora_adapter(q, wrapped)
    assert isinstance(q.layers[0], nn.QuantizedLinear) and mx.array_equal(q(x32), qbase)
    half = {k: v for k, v in mx.load(f"{ok}/adapters.safetensors").items() if k[-1] != "b"}
    mx.save_safetensors(f"{ok}/adapters.safetensors", {**half, "layers.0.lora_b": base[:2]})
    with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "incomplete"):
        mlx_lora_attach.attach_lora_adapter(model, ok)
    assert dict(model.named_modules()) == base_modules
    table, folder = nn.Sequential(nn.Embedding(16, 16)), _adapter(tmp_path / "e", both[:1], 16, {})
    assert mlx_lora_attach.wraps_embeddings(mlx_lora_attach.attach_lora_adapter(table, folder)[0])
    # A saved float32 embedding leaves a float16 decoder in float16.
    low, ids = nn.Sequential(nn.Embedding(16, 16), nn.Linear(16, 16)), mx.array([1, 2])
    low.set_dtype(mx.float16)
    lbase, folder = low(ids), _adapter(tmp_path / "f", both[1:], 16, {"layers.0.weight": w[:, :16]})
    wrapped, _ = mlx_lora_attach.attach_lora_adapter(low, folder)
    assert low.layers[0].weight.dtype == mx.float32 and low(ids).dtype == mx.float16
    mlx_lora_attach.detach_lora_adapter(low, wrapped)
    assert mx.array_equal(low(ids), lbase)


@pytest.mark.skipif(_NOT_APPLE, reason = "MLX runs on Apple Silicon only")
def test_adapters_combine_with_their_scales_and_find_a_wrapped_text_model(tmp_path):
    pytest.importorskip("unsloth_zoo.mlx.loader")
    import mlx.core as mx
    import mlx.nn as nn

    model, x = nn.Module(), mx.random.normal((3, 16))
    model.language_model = nn.Sequential(nn.Linear(16, 16))
    base = model.language_model(x)
    folders = [_adapter(tmp_path / n, ["layers.0"], 16, {}, s) for n, s in (("p", 2.0), ("q", 3.0))]
    deltas = []
    for folder in folders:
        wrapped, _ = mlx_lora_attach.attach_lora_adapters(model, [(folder, 1.0)])
        assert [path for path, _ in wrapped] == ["language_model.layers.0"]
        deltas.append(model.language_model(x) - base)
        mlx_lora_attach.detach_lora_adapter(model, wrapped)
    for adapters, want in (
        ([(folders[0], 0.5)], 0.5 * deltas[0]),
        (list(zip(folders, (0.5, -2.0))), 0.5 * deltas[0] - 2.0 * deltas[1]),
    ):
        wrapped, _ = mlx_lora_attach.attach_lora_adapters(model, adapters)
        assert mx.allclose(model.language_model(x) - base, want, atol = 1e-4)
        mlx_lora_attach.detach_lora_adapter(model, wrapped)
        assert mx.array_equal(model.language_model(x), base)
    for adapters in (list(zip(folders, (3e38, 1.0))), [(folders[0], 1e308)], [(folders[0], 1e39)]):
        with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "overflow"):
            mlx_lora_attach.attach_lora_adapters(model, adapters)
        assert mx.array_equal(model.language_model(x), base)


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
        _speculative_draft = "draft",
        _paused_draft = None,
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
        "invalidate_inference_scopes": lambda _m: backend.scopes.append(
            ("dropped", len(backend.calls))
        ),
        "release_inference_only": lambda _m: backend.scopes.append(("left", len(backend.calls))),
        "serve_inference_only": lambda _m, int8_prefill, ane_prefill: backend.scopes.append(
            ("kept", len(backend.calls), ane_prefill)
        ),
    }
    monkeypatch.setattr(mlx_inference, "_mlx_inference_patch", zoo.get)

    def attach(_model, adapters):
        path = os.path.relpath(adapters[0][0])
        backend.calls.append(("attach", path, _model.fusions))
        if path == "bad":
            raise mlx_lora_attach.LoraAttachRefused("does not fit")
        return [(path, "table" if path == "e" else "base")], []

    monkeypatch.setattr(mlx_lora_attach, "attach_lora_adapters", attach)
    detach = lambda _m, wrapped: backend.calls.append(("detach", wrapped)) or [("lora", wrapped)]
    monkeypatch.setattr(mlx_lora_attach, "detach_lora_adapter", detach)
    monkeypatch.setattr(
        mlx_lora_attach, "wraps_embeddings", lambda wrapped: any(b == "table" for _, b in wrapped)
    )
    return backend, model


def test_the_backend_switches_detaches_and_keeps_the_moe_fusion_off_while_attached(monkeypatch):
    backend, model = _held_backend(monkeypatch)
    adapters = lambda *names: [(name, 1.0) for name in names]
    fields = backend.set_lora_adapters([("a", 0.5)])
    assert fields["mlx_lora_adapters"] == [os.path.abspath("a")]
    assert fields["mlx_lora_adapter_scales"] == [0.5]
    assert backend.calls == [("attach", "a", 0)] and model.fusions == 0
    # Zoo's kept generation scopes are left before the modules change and entered afresh after.
    assert backend.scopes == [("left", 0), ("kept", 1, False)]
    backend.set_lora_adapters(adapters("e"))
    assert backend.calls[1:] == [("detach", [("a", "base")]), ("attach", "e", 0)]
    assert backend._speculative_draft is None and backend._paused_draft == "draft"
    assert backend.set_lora_adapters([])["mlx_lora_adapters"] == []
    assert backend.calls[-1] == ("detach", [("e", "table")]) and model.fusions == 1
    assert backend._speculative_draft == "draft" and backend.cleared == 3
    assert backend._prompt_cache_room == 7
    assert backend.set_lora_adapters([]) and model.fusions == 1
    backend.set_lora_adapters(adapters("e"))
    with pytest.raises(mlx_lora_attach.LoraAttachRefused):
        backend.set_lora_adapters(adapters("bad"))
    assert backend.scopes[-1] == ("kept", len(backend.calls), False)
    restored = ("detach", [("lora", [("e", "table")])])
    assert backend.calls[-2:] == [("attach", "bad", 0), restored] and model.fusions == 0
    assert backend._runtime_lora == (((os.path.abspath("e"), 1.0),), [("e", "table")], ())
    assert model._studio_runtime_lora == [("e", "table")]  # what a base-model request sets aside
    assert backend.models["org/m"]["mlx_lora_adapters"] == [os.path.abspath("e")]
    assert backend._speculative_draft is None
    before = len(backend.calls)
    with mlx_inference._temporary_mlx_adapter_state(model, False):
        assert backend.scopes[-1] == ("dropped", before)
    assert backend.scopes[-1] == ("dropped", before + 1) and len(backend.calls) == before + 2
    backend._ane_prefill["active"] = True
    for names, ane in ((("a",), False), ((), True)):
        backend.set_lora_adapters(adapters(*names))
        assert backend.scopes[-1][-1] is ane
    # A Zoo without kept scopes: the Neural Engine is pinned per generation.
    backend._inference_only, pinned = False, []
    backend._ane_prefill = {"scope": lambda _m, on: pinned.append(on) or _fused(model)}
    monkeypatch.setattr(mlx_inference, "_int8_prefill_zoo", lambda: None)
    for attached in ("adapter", None):
        backend._runtime_lora = attached
        backend._prefill_decision_scopes().close()
    assert pinned == [False, True]
    for refused in ({"is_lora": True}, {}):
        backend, model = _held_backend(monkeypatch, **refused)
        backend._fast_verify["active"] = not refused
        with pytest.raises(mlx_lora_attach.LoraAttachRefused):
            backend.set_lora_adapters(adapters("a"))
        assert backend.calls == [] and model.fusions == 1


def test_the_parent_mirrors_the_attached_adapters_and_raises_a_refusal(tmp_path):
    sent, fields = [], {"mlx_lora_adapters": ["/a"], "mlx_lora_adapter_scales": [2.0]}
    reply = {"fields": fields, "error": None}
    backend = orchestrator.InferenceOrchestrator.__new__(orchestrator.InferenceOrchestrator)
    vars(backend).update(
        _proc = SimpleNamespace(is_alive = lambda: True),
        active_model_name = "org/m",
        models = {"org/m": {"is_mlx": True}},
        _unload_pending = False,
        _worker_reserved_for = None,
        _active_cancel_events = set(),
        _wait_worker_idle = lambda timeout: True,
        _send_cmd = sent.append,
        _wait_response = lambda kind, timeout, expected_request_id: (
            reply if expected_request_id == sent[-1]["request_id"] else None
        ),
    )
    for lock in ("_dispatcher_lifecycle", "_gen", "_active_cancel", "_send_order"):
        setattr(backend, f"{lock}_lock", threading.Lock())
    backend._worker_released = threading.Condition(backend._dispatcher_lifecycle_lock)
    backend._worker_load_settings = (backend._proc, {"mlx_lora_adapters": []})
    assert backend.set_mlx_lora_adapters("org/m", [("/a", 2.0)])["mlx_lora_adapters"] == ["/a"]
    assert sent[0]["type"] == "set_lora_adapter" and sent[0]["adapters"] == [["/a", 2.0]]
    assert backend.models["org/m"]["mlx_lora_adapters"] == ["/a"]
    assert backend._worker_load_settings[1]["mlx_lora_adapters"] == [["/a", 2.0]]
    for refused, error, kept in ((True, ValueError, ["/a"]), (False, RuntimeError, [])):
        reply = {"fields": {"mlx_lora_adapters": kept}, "error": "no fit", "refused": refused}
        with pytest.raises(error, match = "no fit") as raised:
            backend.set_mlx_lora_adapters("org/m", [("/b", 1.0)])
        assert isinstance(raised.value, ValueError) is refused
        assert backend.models["org/m"]["mlx_lora_adapters"] == kept
    assert backend._worker_reserved_for is None and not backend._gen_lock.locked()
    from models.inference import MlxLoraAdapterRequest

    assert MlxLoraAdapterRequest(model_path = "m", adapters = ["/a"]).scales == [1.0]
    with pytest.raises(ValueError, match = "one finite scale"):
        MlxLoraAdapterRequest(model_path = "m", adapters = ["/a", "/b"], scales = [1.0])
    with pytest.raises(ValueError, match = "blank"):
        MlxLoraAdapterRequest(model_path = "m", adapters = ["/a", " "])
    with pytest.raises(ValueError, match = "listed twice"):
        MlxLoraAdapterRequest(model_path = "m", adapters = ["/a", "/b", "/a/"])
    root = str(tmp_path / "Adapter")
    os.mkdir(root)
    spellings = [[root, root.lower()] if os.path.exists(root.lower()) else [root, f"{root}/."]]
    try:
        os.symlink(root, f"{root}-link")
        spellings.append([root, f"{root}-link"])
    except OSError:  # no symlinks on this host
        pass
    for twice in spellings:
        with pytest.raises(mlx_lora_attach.LoraAttachRefused, match = "listed twice"):
            mlx_lora_attach.attach_lora_adapters(None, [(folder, 1.0) for folder in twice])


def test_a_load_reattaches_its_adapters_and_reloads_when_they_differ(monkeypatch):
    import asyncio

    from fastapi import HTTPException

    from core.inference import worker
    from routes import inference as routes

    entry = {"mlx_lora_adapters": ["/a"], "mlx_lora_adapter_scales": [0.5]}
    ask = lambda adapters, scales = None: SimpleNamespace(
        mlx_lora_adapters = adapters, mlx_lora_adapter_scales = scales
    )
    assert routes._mlx_lora_adapters_match(entry, ask(None))
    assert routes._mlx_lora_adapters_match(entry, ask(["/a"], [0.5]))
    assert not routes._mlx_lora_adapters_match(entry, ask(["/a"], [1.0]))
    assert not routes._mlx_lora_adapters_match(entry, ask([], []))
    home = {"mlx_lora_adapters": [os.path.expanduser("~/a")], "mlx_lora_adapter_scales": [1.0]}
    assert routes._mlx_lora_adapters_match(home, ask(["~/a"], [1.0]))
    monkeypatch.setattr(routes.account_access, "managed_account", lambda: True)
    for adapters in (["/a"], []):
        with pytest.raises(HTTPException, match = "owner"):
            asyncio.run(routes._require_drafter_access(ask(adapters)))
    asyncio.run(routes._require_drafter_access(ask(None)))

    def refuse(_adapters):
        raise ValueError("gone")

    backend = SimpleNamespace(models = {"m": {}}, active_model_name = "m", set_lora_adapters = refuse)
    worker._reattach_lora_adapters(backend, [["/a", 1.0]])
    assert backend.models["m"]["mlx_lora_adapter_note"].endswith("not attached: gone")

    from core.inference import model_slots

    adapted, bare = (SimpleNamespace(active_model_name = "m", models = {"m": e}) for e in (entry, {}))
    assert model_slots.holds_mlx_lora_adapters(adapted)
    assert not model_slots.holds_mlx_lora_adapters(bare)
    dropped, idle = [], SimpleNamespace(is_loaded = False)
    slot = lambda o: SimpleNamespace(llama = idle, orchestrator = o)
    drop = lambda doomed, strict: dropped.append([doomed(slot(o), None) for o in (adapted, bare)])
    monkeypatch.setattr(model_slots, "_drop_where", drop)
    model_slots.unload_extra_models(lambda _llama: False)
    model_slots.unload_extra_models(None)  # unloading every kept model frees it too
    assert dropped == [[False, True], [True, True]]

    def fault(_adapters):
        raise RuntimeError("command buffer failed")

    with pytest.raises(RuntimeError):
        worker._reattach_lora_adapters(SimpleNamespace(set_lora_adapters = fault), [["/a", 1.0]])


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
