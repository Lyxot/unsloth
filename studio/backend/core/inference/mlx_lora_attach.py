# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

"""Attach LoRA adapters to a loaded MLX model in place, and take them off again.

The adapter's layers wrap the base modules, which they keep, and a module whose tensors the adapter
replaces (full-state modules, modules_to_save, trained biases or norms) is swapped for a copy that
takes them. Detaching puts the recorded base modules back, so the base never changes.
"""

from __future__ import annotations

import copy
import inspect
import json
import os
import re

# A wrapper's own factors; a fused wrapper (AFM7's QKV) keeps a list of them, as ``lora_b.1``.
_LORA_KEY = re.compile(r"^(.*)\.(lora_a|lora_b|m)(?:\.\d+)?$")


_OVERFLOW = "These adapter scales overflow the adapter weights; use smaller scales."
# Past float32's range, as a combination's folded factors are refused.
_MAX_SCALE = 3.4028234663852886e38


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


def _shadow(
    model,
    paths,
    dense = (),
):
    """Swap each module at ``paths`` for a copy the adapter's tensors are written into. A quantized
    module in ``dense`` is copied dequantized, as the weight it takes is full precision."""
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_unflatten

    modules, copies = dict(model.named_modules()), []
    for path in sorted(set(paths) & modules.keys()):
        module = modules[path]
        if path in dense and isinstance(module, (nn.QuantizedLinear, nn.QuantizedEmbedding)):
            if type(module) not in (nn.QuantizedLinear, nn.QuantizedEmbedding):
                # A subclass (AFM7's fused QKV) does more than a dense layer would.
                raise LoraAttachRefused(
                    f"{path} is a {type(module).__name__}, which cannot take a saved full-precision weight."
                )
            weight = mx.dequantize(
                module.weight,
                module.scales,
                module.get("biases"),
                group_size = module.group_size,
                bits = module.bits,
                mode = getattr(module, "mode", "affine"),
            )
            if isinstance(module, nn.QuantizedLinear):
                twin = nn.Linear(weight.shape[1], weight.shape[0], bias = "bias" in module)
                twin.update({key: module[key] for key in ("bias",) if key in module})
            else:
                twin = nn.Embedding(*weight.shape)
            twin.weight = weight
        else:
            twin = copy.copy(module)
            # Its own child lists, so wrapping a child of the copy leaves the original's alone.
            for key, value in module.items():
                if type(value) is list:
                    twin[key] = list(value)
        copies.append((path, twin))
    # A container goes in before a copied child of it, which then lands in the container's copy.
    for path, twin in sorted(copies, key = lambda item: item[0].count(".")):
        model.update_modules(tree_unflatten([(path, twin)]))


def _alone(replaced):
    if replaced:
        raise LoraAttachRefused(
            f"This adapter also replaces base tensors ({sorted(replaced)[:3]}), so it attaches "
            "only on its own, not with other adapters."
        )


def _read_weights(path):
    import mlx.core as mx
    try:
        return dict(mx.load(path))
    except RuntimeError as exc:  # MLX's error for a truncated or corrupt file
        raise LoraAttachRefused(f"Could not read {path!r}: {exc}") from exc


def _attach_mlx(model, adapter_dir, cfg, full_state):
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_flatten
    from unsloth_zoo.mlx import loader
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
    tensors = _read_weights(weights)
    other = [key for key in tensors if not _LORA_KEY.match(key)]
    if not full_state:
        _alone(other)
    pairs = {}
    for key, value in tensors.items():
        factor = _LORA_KEY.match(key)
        if factor is not None and factor.group(2) != "m":
            pairs.setdefault(factor.group(1), {})[factor.group(2)[-1]] = tuple(value.shape)
    paths = _normalize_mlx_lora_module_paths(cfg.get("unsloth_mlx_lora_module_paths"))
    unpaired = [path for path in (paths or pairs) if set(pairs.get(path, ())) != {"a", "b"}]
    if unpaired:
        raise LoraAttachRefused(f"This adapter has incomplete LoRA A/B pairs ({unpaired[:3]}).")
    # An adapter saved from a text model names its modules from there, also on an mlx-vlm wrapper.
    inner = getattr(model, "language_model", None)
    if inner is not None and not set(paths or pairs) <= dict(model.named_modules()).keys():
        model = inner
    # Each declared saved module holds every weight and bias it has, as loading it as a model needs.
    modules = dict(model.named_modules())
    saved = lambda path, name: any(
        f"{path}{mid}.{name}" in tensors for mid in ("", ".linear", ".embedding")
    )
    unsaved = sorted(
        path
        for path in dict(cfg.get("full_state_modules") or {})
        if path not in modules
        or not any(saved(path, name) for name in ("weight", "bias"))
        or not all(
            saved(path, name)
            for name in ("weight", "bias")
            if isinstance(modules[path].get(name), mx.array)
        )
    )
    if unsaved:
        raise LoraAttachRefused(
            f"This adapter declares saved modules its weights lack ({unsaved[:3]})."
        )
    unfloat = sorted(key for key in other if not mx.issubdtype(tensors[key].dtype, mx.floating))
    if unfloat:
        raise LoraAttachRefused(f"This adapter saves non-floating module state ({unfloat[:3]}).")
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
    # Saved trainables go into copies; a wrapped base, ``<path>.linear``, exists only from here.
    owners = {key.rsplit(".", 1)[0] for key in other}
    _shadow(model, owners, {owner for owner in owners if f"{owner}.weight" in tensors})
    live = dict(tree_flatten(model.parameters()))
    missing = sorted(k for k, v in tensors.items() if k not in live or live[k].shape != v.shape)
    # A pathless adapter wraps what its config selects, which the file need not cover; DoRA adds `.m`.
    unpaired = sorted(k for k in live if _LORA_KEY.match(k) and k not in tensors)
    if unpaired:
        raise LoraAttachRefused(f"This adapter is missing LoRA tensors ({unpaired[:3]}).")
    if missing:
        raise LoraAttachRefused(
            f"{len(missing)} adapter tensor(s) do not fit this model ({missing[:3]}): "
            "the adapter was trained on a different base."
        )
    model.load_weights(list(tensors.items()), strict = False)
    # As zoo's own reload: a saved float32 embedding feeds a float16 decoder float16, not float32.
    restore = getattr(loader, "_restore_float16_full_module", None)
    if restore is not None and loader._has_float16_parameters(model):
        modules = dict(model.named_modules())
        for owner in owners:
            if isinstance(modules[owner], nn.Embedding):
                restore(modules[owner], True, trainable = False)


def _attach_peft(model, adapter_dir, cfg, full_state):
    import mlx.core as mx
    from unsloth_zoo.mlx import peft_interop
    from unsloth_zoo.mlx.peft_interop import (
        PEFT_WEIGHTS_FILE,
        detect_adapter_format,
        group_peft_lora_pairs,
        normalize_peft_adapter_config,
    )
    from unsloth_zoo.mlx.utils import attach_and_bind_peft_adapter

    # A zoo that knows an inference attach reads DoRA dropout, trained biases and other layouts.
    serve = (
        {"inference": True}
        if "inference" in inspect.signature(attach_and_bind_peft_adapter).parameters
        else {}
    )
    cfg = normalize_peft_adapter_config(dict(cfg), adapter_dir = adapter_dir, **serve)
    # Refuses a folder holding both PEFT and MLX weights, as loading it as a model does.
    detect_adapter_format(adapter_dir)
    _pairs, saved, _rejected = group_peft_lora_pairs(
        _read_weights(os.path.join(adapter_dir, PEFT_WEIGHTS_FILE)), cfg
    )
    if not full_state:
        _alone(saved)
    names = dict(model.named_modules())
    resolve = getattr(peft_interop, "resolve_adapter_module_path", lambda path, _names: path)
    live = {path: resolve(path, names) or path for path in saved}
    _shadow(
        model,
        live.values(),
        {live[path] for path, entries in saved.items() if set(entries) - {"__origin__", "bias"}},
    )
    try:
        attach_and_bind_peft_adapter(model, adapter_dir, cfg, **serve)
    except RuntimeError:
        # The binder reads the weights again; only a file that no longer reads is a refusal.
        _read_weights(os.path.join(adapter_dir, PEFT_WEIGHTS_FILE))
        raise


def attach_lora_adapter(
    model,
    adapter_dir,
    *,
    full_state = True,
):
    """Wrap the model's modules with the adapter at ``adapter_dir``; ``full_state=False`` refuses
    an adapter that also replaces base tensors.

    Returns the (path, base module) pairs that :func:`detach_lora_adapter` puts back, and a note
    when the base is quantized differently from the one the adapter was trained on. On any
    failure every module wrapped so far is restored before the error propagates.
    """
    import mlx.core as mx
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
    own = [
        (module, key, value)
        for module in before.values()
        for key, value in module.items()
        if isinstance(value, mx.array)
    ]
    try:
        (_attach_peft if peft else _attach_mlx)(model, adapter_dir, cfg, full_state)
        # Detach puts modules back, not tensors: a tensor written into a base module would stay.
        if any(module.get(key) is not value for module, key, value in own):
            raise LoraAttachRefused(
                "This adapter wrote into a base module, so it cannot be attached and detached "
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


def _folder_key(path):
    path = os.path.abspath(os.path.expanduser(path))
    try:
        found = os.stat(path)  # follows links
    except OSError:
        return path
    return found.st_dev, found.st_ino


def refuse_duplicate_folders(folders) -> None:
    """One folder, however spelled (a link, another case), takes one scale. Reads the disk."""
    folders = list(folders)
    if len({_folder_key(folder) for folder in folders}) != len(folders):
        raise LoraAttachRefused("A LoRA adapter is listed twice; give it one scale instead.")


def attach_lora_adapters(model, adapters):
    """Wrap the model's modules with every ``(folder, scale)`` in ``adapters``, each adapter's
    output scaled by its own scale, as llama.cpp's ``--lora-scaled`` does. Several combine into one
    wrapper per module, whose rank is the sum of theirs. Returns what :func:`attach_lora_adapter`
    does, with one note per differently quantized adapter. On failure the model is unchanged."""
    refuse_duplicate_folders(folder for folder, _ in adapters)
    from mlx.utils import tree_flatten, tree_unflatten

    before, base = dict(model.named_modules()), tree_flatten(model.parameters())
    found, notes = {}, []
    try:
        for adapter_dir, scale in adapters:
            # Replaced tensors would not survive the combining below.
            wrapped, note = attach_lora_adapter(model, adapter_dir, full_state = len(adapters) == 1)
            notes += [note] if note else []
            modules = dict(model.named_modules())
            for path, _ in wrapped:
                found.setdefault(path, []).append((modules[path], scale))
            if len(adapters) > 1:
                detach_lora_adapter(model, wrapped)
        if len(adapters) == 1:
            # Saved module tensors are new arrays in the tree, wherever they sit under a wrapper.
            held = {id(value) for _, value in base}
            replaces = any(
                id(value) not in held
                for key, value in tree_flatten(model.parameters())
                if not _LORA_KEY.match(key)
            )
            # Copies holding replaced tensors carry no scale.
            for ((wrapper, scale),) in found.values():
                # DoRA's trained magnitude, and saved module weights, apply whatever the scale.
                if scale != 1.0 and (type(wrapper).__name__.startswith("DoRA") or replaces):
                    raise LoraAttachRefused(
                        "A DoRA adapter, or one that saves module weights, attaches at scale 1 only."
                    )
                if hasattr(wrapper, "lora_a"):
                    if not abs(wrapper.scale * scale) <= _MAX_SCALE:
                        raise LoraAttachRefused(_OVERFLOW)
                    wrapper.scale = wrapper.scale * scale
        else:
            import mlx.core as mx

            model.update_modules(
                tree_unflatten(
                    [(path, _combined(before[path], parts)) for path, parts in found.items()]
                )
            )
            mx.eval(model.parameters())
            model.eval()
    except BaseException:
        detach_lora_adapter(model, _wrapped_since(model, before))
        model.update(tree_unflatten(base))
        raise
    return _wrapped_since(model, before), notes


def _combined(base, parts):
    """One wrapper of ``base`` adding every (wrapper, scale) in ``parts``: ranks concatenated, each
    B carrying its wrapper's and its own scale, so x·A·B is the sum of their outputs."""
    import mlx.core as mx
    from mlx_lm.tuner.lora import LoRAEmbedding, LoRALinear, LoRASwitchLinear

    kind = type(parts[0][0])
    axes = {LoRALinear: (-1, 0), LoRAEmbedding: (-1, 0), LoRASwitchLinear: (-2, -1)}
    try:
        # mlx-vlm's routed-expert wrapper, which zoo binds on VLMs, has the same layout.
        from mlx_vlm.trainer.peft.lora_layers import LoRASwitchLinear as VlmSwitch
    except ImportError:
        try:
            from mlx_vlm.trainer.lora_layers import LoRASwitchLinear as VlmSwitch
        except ImportError:
            VlmSwitch = None
    axes = axes.get(kind) or ((-2, -1) if VlmSwitch is not None and kind is VlmSwitch else None)
    if axes is None or any(type(wrapper) is not kind for wrapper, _ in parts):
        raise LoraAttachRefused(
            f"{kind.__name__} layers (such as DoRA's) attach only on their own, not with other "
            "adapters."
        )
    a_axis, b_axis = axes
    wrapper = kind.from_base(base, r = sum(part.lora_a.shape[a_axis] for part, _ in parts), scale = 1.0)
    # The scales are folded into lora_b, in float32 so that neither overflows nor flushes to zero in
    # a half-precision adapter; the wrapper casts its output back to the input's dtype.
    f32 = lambda array: array.astype(mx.float32)
    wrapper.lora_a = mx.concatenate([f32(part.lora_a) for part, _ in parts], axis = a_axis)
    wrapper.lora_b = mx.concatenate(
        [(part.scale * scale) * f32(part.lora_b) for part, scale in parts], axis = b_axis
    )
    if not mx.all(mx.isfinite(wrapper.lora_b)).item():
        raise LoraAttachRefused(_OVERFLOW)
    return wrapper


def wraps_embeddings(wrapped):
    import mlx.nn as nn
    return any(isinstance(base, (nn.Embedding, nn.QuantizedEmbedding)) for _, base in wrapped)


def _wrapped_since(model, before):
    """Modules replaced since ``before``, paired with what they replaced."""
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
    # A copied container and a wrapped child of it nest: the container goes back first.
    for path, module in sorted(wrapped, key = lambda item: item[0].count(".")):
        model.update_modules(tree_unflatten([(path, module)]))
    return removed
