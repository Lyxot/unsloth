# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2023-present Daniel Han-Chen & the Unsloth team. All rights reserved.

"""MLX shims for trl: `trl.__all__` filtered on first read, since filtering resolves every name and imports all of
trl, and `trl.RewardTrainer` and `trl.PPOTrainer` with TRL's signatures over unsloth-zoo's own training loops."""

import copy
import importlib.util
import sys
import weakref
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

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


_PPO_POSITIONAL = (
    "args",
    "processing_class",
    "model",
    "ref_model",
    "reward_model",
    "train_dataset",
    "value_model",
    "data_collator",
    "eval_dataset",
    "optimizers",
    "callbacks",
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


class _ExperimentalPPOFinder:
    """trl.experimental.ppo's ppo_trainer and ppo_config modules hold the MLX classes; the rest of it stays TRL's."""

    def __init__(self, trainer, config):
        root = "trl.experimental.ppo"
        self.contents = {
            f"{root}.ppo_trainer": {"PPOTrainer": trainer},
            f"{root}.ppo_config": {"PPOConfig": config},
        }

    def find_spec(
        self,
        name,
        path = None,
        target = None,
    ):
        if name in self.contents:
            return importlib.util.spec_from_loader(name, self)
        return None

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        module.__dict__.update(self.contents[module.__name__])


def _install_experimental_ppo(trainer, config):
    """TRL 0.29+ keeps PPO under trl.experimental.ppo; serve the MLX classes there while TRL ships that package."""
    trl = sys.modules.get("trl")
    roots = getattr(getattr(trl, "__spec__", None), "submodule_search_locations", None) or ()
    if not any((Path(root) / "experimental" / "ppo").is_dir() for root in roots):
        return
    finder = _ExperimentalPPOFinder(trainer, config)
    sys.meta_path[:] = [f for f in sys.meta_path if not isinstance(f, _ExperimentalPPOFinder)]
    sys.meta_path.insert(0, finder)
    for name in ("trl.experimental.ppo", *finder.contents):
        sys.modules.pop(name, None)
    parent = sys.modules.get("trl.experimental")
    if parent is not None and hasattr(parent, "ppo"):
        delattr(parent, "ppo")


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
    # TRL's own learning-rate defaults: TrainingArguments' before RewardConfig (0.24) and PPOConfig (0.29) set theirs.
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

    built = {"RewardConfig": reward_config, "RewardTrainer": RewardTrainer}
    if not hasattr(zoo_reward, "MLXPPOTrainer"):
        return built
    ppo_config = make_config(
        "PPO", zoo_reward.MLXPPOConfig, 3e-6 if trl is None or trl >= Version("0.29.0") else 5e-5
    )

    class PPOTrainer(zoo_reward.MLXPPOTrainer):
        """TRL's PPOTrainer on MLX; the reward and value models are MLX reward models (load_reward_model reads one)."""

        def __init__(self, *args, **kwargs):
            kwargs = normalize_init_args(args, kwargs, _PPO_POSITIONAL)
            kwargs["args"] = coerce(kwargs.get("args"), ppo_config, zoo_reward.MLXPPOConfig)
            for key in ("model", "ref_model"):
                if isinstance(kwargs.get(key), str):
                    raise NotImplementedError(
                        f"Unsloth MLX: PPOTrainer needs {key} loaded with FastLanguageModel.from_pretrained, not a name."
                    )
            super().__init__(**kwargs)

    # TRL 0.29 moved PPO to trl.experimental (deprecated at the top level since 0.26), as CUDA Unsloth maps it.
    if trl is not None and trl >= Version("0.29.0"):
        _install_experimental_ppo(PPOTrainer, ppo_config)
    else:
        built.update({"PPOConfig": ppo_config, "PPOTrainer": PPOTrainer})
    return built
