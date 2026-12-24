# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2023-present Daniel Han-Chen & the Unsloth team. All rights reserved.

"""MLX shims for trl: `trl.__all__` filtered on first read, since filtering resolves every name and imports all of
trl, and `trl.RewardTrainer` with TRL's signatures over unsloth-zoo's own training loops."""

import copy
import weakref
from importlib.metadata import PackageNotFoundError, version

from packaging.version import Version

# Kept outside trl's namespace so dir(trl) gains no bookkeeping entry.
_RAW_ALL = weakref.WeakKeyDictionary()


def raw_trl_all(trl):
    if trl in _RAW_ALL:
        return list(_RAW_ALL[trl])
    return list(vars(trl).get("__all__", ()) or ())


def install_lazy_trl_all(trl, filter_exports):
    namespace = vars(trl)
    _RAW_ALL[trl] = raw_trl_all(trl)
    namespace.pop("__all__", None)
    previous = namespace.get("__getattr__")
    previous = getattr(previous, "_unsloth_previous", previous)
    previous_dir = namespace.get("__dir__")
    previous_dir = getattr(previous_dir, "_unsloth_previous", previous_dir)

    building = []

    def _hand_back():
        for key, hook, prior in (
            ("__getattr__", __getattr__, previous),
            ("__dir__", __dir__, previous_dir),
        ):
            if namespace.get(key) is hook:
                if prior is None:
                    del namespace[key]
                else:
                    namespace[key] = prior

    def __getattr__(name):
        if name == "__all__":
            raw = raw_trl_all(trl)
            if building:
                return raw
            building.append(True)
            try:
                exports = filter_exports(trl, raw)
            finally:
                building.clear()
            namespace["__all__"] = exports
            _hand_back()
            return exports
        if previous is not None:
            return previous(name)
        # A class-level __getattr__ (trl's _LazyModule) still runs after this AttributeError.
        raise AttributeError(f"module {trl.__name__!r} has no attribute {name!r}")

    def __dir__():
        # ModuleType.__dir__ lists the namespace, so build __all__ first.
        getattr(trl, "__all__")
        return previous_dir() if previous_dir is not None else list(namespace)

    __getattr__._unsloth_previous = previous
    __dir__._unsloth_previous = previous_dir
    namespace["__getattr__"] = __getattr__
    namespace["__dir__"] = __dir__


_REWARD_HEAD = (
    "model",
    "args",
    "data_collator",
    "train_dataset",
    "eval_dataset",
    "processing_class",
)


def _reward_positional(trl):
    """RewardTrainer's positional order, which TRL changed in 0.24 and again in 1.8."""
    if trl is not None and trl < Version("0.24.0"):
        return (
            *_REWARD_HEAD,
            "model_init",
            "compute_metrics",
            "callbacks",
            "optimizers",
            "preprocess_logits_for_metrics",
            "peft_config",
        )
    tail = ("quantization_config",) if trl is None or trl >= Version("1.8.0") else ()
    return (
        *_REWARD_HEAD,
        "compute_metrics",
        "callbacks",
        "optimizers",
        "optimizer_cls_and_kwargs",
        "preprocess_logits_for_metrics",
        *tail,
        "peft_config",
    )


def _trl_version():
    # Read the install, not trl.__version__: touching the module can pull torch.
    try:
        return Version(version("trl"))
    except PackageNotFoundError:
        return None


def _refuse_torch_optimizers(name, kwargs):
    given = sorted(
        key
        for key in ("optimizers", "optimizer_cls_and_kwargs")
        if kwargs.get(key) is not None
        and not (key == "optimizers" and tuple(kwargs[key]) == (None, None))
    )
    if given:
        raise NotImplementedError(
            f"Unsloth MLX: {name} does not support {', '.join(given)}; torch optimizers cannot step MLX "
            "parameters, so choose one with args.optim instead."
        )


def build_mlx_trl_standalone_trainers(
    make_config, normalize_init_args, resolve_grad_clip, coerce_training_args
):
    """trl names -> MLX classes; empty when unsloth-zoo has no MLX reward trainer."""
    try:
        from unsloth_zoo.mlx import reward as zoo_reward
    except ImportError:
        return {}
    trl = _trl_version()
    reward_positional = _reward_positional(trl)
    # TRL's own learning-rate defaults: TrainingArguments' before RewardConfig (0.24) set its own.
    reward_config = make_config(
        "Reward",
        zoo_reward.MLXRewardConfig,
        1e-4 if trl is None or trl >= Version("0.24.0") else 5e-5,
    )

    def coerce(args, config_class, zoo_config):
        if args is None:
            args = config_class()
        elif isinstance(args, dict):
            args = config_class(**args)
        elif not isinstance(args, zoo_config):
            # A config built from TRL's own class, imported before unsloth, keeps its settings.
            args = coerce_training_args(args, None, config_class)
        # The trainers resolve batch sizes and clipping on it; the caller may reuse theirs.
        args = copy.copy(args)
        if isinstance(args, config_class):
            resolve_grad_clip(args)
        return args

    class RewardTrainer(zoo_reward.MLXRewardTrainer):
        """TRL's RewardTrainer on MLX; `model` may also be a name or path, which loads as TRL loads it."""

        def __init__(self, *args, **kwargs):
            kwargs = normalize_init_args(args, kwargs, reward_positional)
            _refuse_torch_optimizers("RewardTrainer", kwargs)
            super().__init__(
                kwargs.get("model"),
                args = coerce(kwargs.get("args"), reward_config, zoo_reward.MLXRewardConfig),
                **{
                    key: kwargs.get(key)
                    for key in (
                        "train_dataset",
                        "eval_dataset",
                        "processing_class",
                        "callbacks",
                        "compute_metrics",
                        "preprocess_logits_for_metrics",
                        "data_collator",
                        "model_init",
                        "peft_config",
                        "quantization_config",
                    )
                },
            )

    return {"RewardConfig": reward_config, "RewardTrainer": RewardTrainer}
