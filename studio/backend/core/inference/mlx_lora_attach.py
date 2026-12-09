# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

"""Attach a LoRA adapter to a loaded MLX model in place, and take it off again.

The adapter's layers wrap the base modules, which they keep, so detaching puts the recorded base
modules back without touching a weight. Adapters that change base tensors (full-state modules,
modules_to_save, saved embeddings or norms) cannot be taken off that way and are refused.
"""

from __future__ import annotations

import json
import os

_LORA_SUFFIXES = (".lora_a", ".lora_b", ".m")


class LoraAttachRefused(ValueError):
    """The adapter cannot attach to this model in place; the model is unchanged."""


def _read_config(adapter_dir):
    path = os.path.join(adapter_dir, "adapter_config.json")
    if not os.path.isfile(path):
        raise LoraAttachRefused(
            f"No adapter_config.json in {adapter_dir!r}: not a LoRA adapter folder."
        )
    with open(path, "r", encoding = "utf-8") as handle:
        return json.load(handle)


def _attach_mlx(model, adapter_dir, cfg):
    import mlx.core as mx
    from mlx.utils import tree_flatten
    from unsloth_zoo.mlx.loader import (
        _apply_lora_at_paths,
        _normalize_mlx_lora_module_paths,
        _validate_pathless_switch_adapter,
    )

    if str(cfg.get("fine_tune_type", "lora")).lower() not in ("lora", "dora"):
        raise LoraAttachRefused(
            f"This adapter is a {cfg.get('fine_tune_type')!r} checkpoint, not a LoRA adapter."
        )
    weights = os.path.join(adapter_dir, "adapters.safetensors")
    if not os.path.isfile(weights):
        raise LoraAttachRefused(f"No adapters.safetensors in {adapter_dir!r}.")
    # The checks below and the load use this one read, so the tensors checked are the ones bound.
    tensors = mx.load(weights)
    other = [key for key in tensors if not key.endswith(_LORA_SUFFIXES)]
    if cfg.get("full_state_modules") or other:
        raise LoraAttachRefused(
            "This adapter also changes base weights "
            f"({(other or sorted(cfg['full_state_modules']))[:3]}), so it cannot be "
            "attached and detached in place. Load the adapter itself as the model instead."
        )
    pairs = {}
    for key, value in tensors.items():
        if key.endswith((".lora_a", ".lora_b")):
            pairs.setdefault(key[:-7], {})[key[-1]] = tuple(value.shape)
    paths = _normalize_mlx_lora_module_paths(cfg.get("unsloth_mlx_lora_module_paths"))
    unpaired = [path for path in (paths or pairs) if set(pairs.get(path, ())) != {"a", "b"}]
    if unpaired:
        raise LoraAttachRefused(f"This adapter has incomplete LoRA A/B pairs ({unpaired[:3]}).")
    if paths:
        _apply_lora_at_paths(model, paths, cfg, adapter_weights_file = weights)
    else:
        from mlx_lm.tuner.utils import linear_to_lora_layers

        try:
            _validate_pathless_switch_adapter(model, pairs, cfg, weights)
        except RuntimeError as exc:
            raise LoraAttachRefused(str(exc)) from exc
        # mlx-lm's own adapter load wraps ``model.layers``; so does the adapter loaded as a model.
        if getattr(model, "layers", None) is None:
            raise LoraAttachRefused(
                "This adapter names no module paths and the model has no layer list to apply it to."
            )
        linear_to_lora_layers(
            model,
            cfg["num_layers"],
            cfg["lora_parameters"],
            use_dora = (str(cfg.get("fine_tune_type", "lora")).lower() == "dora"),
        )
    live = dict(tree_flatten(model.parameters()))
    missing = sorted(k for k, v in tensors.items() if k not in live or live[k].shape != v.shape)
    # A pathless adapter wraps what its config selects, which the file need not cover; DoRA adds `.m`.
    unpaired = sorted(k for k in live if k.endswith(_LORA_SUFFIXES) and k not in tensors)
    if unpaired:
        raise LoraAttachRefused(f"This adapter is missing LoRA tensors ({unpaired[:3]}).")
    if missing:
        raise LoraAttachRefused(
            f"{len(missing)} adapter tensor(s) do not fit this model ({missing[:3]}): "
            "the adapter was trained on a different base."
        )
    model.load_weights(list(tensors.items()), strict = False)


def _attach_peft(model, adapter_dir, cfg):
    import mlx.core as mx
    from unsloth_zoo.mlx.peft_interop import (
        PEFT_WEIGHTS_FILE,
        detect_adapter_format,
        group_peft_lora_pairs,
        normalize_peft_adapter_config,
    )
    from unsloth_zoo.mlx.utils import attach_and_bind_peft_adapter

    cfg = normalize_peft_adapter_config(dict(cfg), adapter_dir = adapter_dir)
    # Refuses a folder holding both PEFT and MLX weights, as loading it as a model does.
    detect_adapter_format(adapter_dir)
    _pairs, full_state, _rejected = group_peft_lora_pairs(
        dict(mx.load(os.path.join(adapter_dir, PEFT_WEIGHTS_FILE))), cfg
    )
    if full_state or cfg.get("modules_to_save"):
        raise LoraAttachRefused(
            "This adapter also saves whole modules "
            f"({sorted(full_state or cfg['modules_to_save'])[:3]}), so it cannot be attached "
            "and detached in place. Load the adapter itself as the model instead."
        )
    attach_and_bind_peft_adapter(model, adapter_dir, cfg)


def attach_lora_adapter(
    model,
    adapter_dir,
    *,
    embeddings = True,
):
    """Wrap the model's modules with the adapter at ``adapter_dir``; ``embeddings=False`` refuses
    an adapter that wraps an embedding table.

    Returns the (path, base module) pairs that :func:`detach_lora_adapter` puts back, and a note
    when the base is quantized differently from the one the adapter was trained on. On any
    failure every module wrapped so far is restored before the error propagates.
    """
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_flatten, tree_unflatten
    from unsloth_zoo.mlx.loader import _validate_mlx_adapter_base

    adapter_dir = os.path.abspath(os.path.expanduser(adapter_dir))
    if not os.path.isdir(adapter_dir):
        raise LoraAttachRefused(f"Adapter folder not found: {adapter_dir!r}.")
    cfg = _read_config(adapter_dir)
    peft = "fine_tune_type" not in cfg and os.path.isfile(
        os.path.join(adapter_dir, "adapter_model.safetensors")
    )
    # The tensor shape checks below refuse another architecture. A differently quantized base
    # (a 4-bit load also quantizes the embeddings, training does not) still serves the adapter,
    # as llama.cpp serves one on any quantization of its base.
    note = None
    try:
        _validate_mlx_adapter_base(model, cfg)
    except ValueError as exc:
        note = (
            "The loaded base is quantized differently from the one this adapter was trained on, "
            f"so replies can differ slightly from the adapter loaded as a model. {exc}"
        )

    before, base = dict(model.named_modules()), tree_flatten(model.parameters())
    try:
        (_attach_peft if peft else _attach_mlx)(model, adapter_dir, cfg)
        if not embeddings and any(
            isinstance(base, (nn.Embedding, nn.QuantizedEmbedding))
            for _, base in _wrapped_since(model, before)
        ):
            raise LoraAttachRefused(
                "This adapter trains the embeddings, which speculative decoding cannot serve. "
                "Turn speculative decoding off and reload."
            )
        # Detach puts modules back, not tensors: a base tensor written meanwhile would stay.
        held = {id(array) for _, array in tree_flatten(model.parameters())}
        if any(id(array) not in held for _, array in base):
            raise LoraAttachRefused(
                "This adapter also changes base weights, so it cannot be attached and detached "
                "in place. Load the adapter itself as the model instead."
            )
        mx.eval(model.parameters())
        # New wrappers start in training mode, which would apply their LoRA dropout to replies.
        model.eval()
    except BaseException:
        detach_lora_adapter(model, _wrapped_since(model, before))
        model.update(tree_unflatten(base))
        raise
    wrapped = _wrapped_since(model, before)
    if not wrapped:
        raise LoraAttachRefused("The adapter matched no module of this model.")
    return wrapped, note


def _wrapped_since(model, before):
    """Modules replaced since ``before``, paired with what they replaced. A wrapper moves its
    base's children under itself, so these paths never nest."""
    return [
        (path, before[path])
        for path, module in model.named_modules()
        if path in before and module is not before[path]
    ]


def detach_lora_adapter(model, wrapped):
    """Put back the base modules :func:`attach_lora_adapter` replaced, and return the adapter
    modules taken out, which this function puts back the same way."""
    if not wrapped:
        return []
    from mlx.utils import tree_unflatten

    modules = dict(model.named_modules())
    removed = [(path, modules[path]) for path, _ in wrapped]
    model.update_modules(tree_unflatten(list(wrapped)))
    return removed
