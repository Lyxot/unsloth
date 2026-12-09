# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2023-present Daniel Han-Chen & the Unsloth team. All rights reserved.
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU Affero General Public License for more details.
#
# You should have received a copy of the GNU Affero General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.

"""MLX `trl.RewardTrainer` and `trl.PPOTrainer`: TRL's signatures over unsloth-zoo's own training loops."""

import copy
import importlib.util
import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from packaging.version import Version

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
    """Imports of trl.experimental.ppo and its ppo_trainer / ppo_config modules get the MLX classes."""

    def __init__(self, trainer, config):
        root = "trl.experimental.ppo"
        self.contents = {
            root: {
                "PPOTrainer": trainer,
                "PPOConfig": config,
                "__all__": ["PPOConfig", "PPOTrainer"],
            },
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
            return importlib.util.spec_from_loader(
                name, self, is_package = name == "trl.experimental.ppo"
            )
        return None

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        module.__dict__.update(self.contents[module.__name__])


def _install_experimental_ppo(trainer, config):
    """TRL 0.29+ keeps PPO under trl.experimental.ppo; serve the MLX classes there while TRL ships that package,
    without importing TRL's (it pulls torch)."""
    trl = sys.modules.get("trl")
    roots = getattr(getattr(trl, "__spec__", None), "submodule_search_locations", None) or ()
    if not any((Path(root) / "experimental" / "ppo").is_dir() for root in roots):
        return
    finder = _ExperimentalPPOFinder(trainer, config)
    sys.meta_path[:] = [f for f in sys.meta_path if not isinstance(f, _ExperimentalPPOFinder)]
    sys.meta_path.insert(0, finder)
    for name in finder.contents:
        sys.modules.pop(name, None)
    parent = sys.modules.get("trl.experimental")
    if parent is not None and hasattr(parent, "ppo"):
        delattr(parent, "ppo")


def build_mlx_trl_standalone_trainers(
    make_config, normalize_init_args, resolve_grad_clip, coerce_training_args
):
    """trl names -> MLX classes; empty when unsloth-zoo has no MLX reward or PPO trainer."""
    try:
        from unsloth_zoo.mlx import ppo as zoo_ppo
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
    ppo_config = make_config(
        "PPO", zoo_ppo.MLXPPOConfig, 3e-6 if trl is None or trl >= Version("0.29.0") else 5e-5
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

    class PPOTrainer(zoo_ppo.MLXPPOTrainer):
        """TRL's PPOTrainer on MLX; the reward and value models are MLX reward models (load_reward_model reads one)."""

        def __init__(self, *args, **kwargs):
            kwargs = normalize_init_args(args, kwargs, _PPO_POSITIONAL)
            kwargs["args"] = coerce(kwargs.get("args"), ppo_config, zoo_ppo.MLXPPOConfig)
            for key in ("model", "ref_model"):
                if isinstance(kwargs.get(key), str):
                    raise NotImplementedError(
                        f"Unsloth MLX: PPOTrainer needs {key} loaded with FastLanguageModel.from_pretrained, not a name."
                    )
            super().__init__(**kwargs)

    built = {"RewardConfig": reward_config, "RewardTrainer": RewardTrainer}
    # TRL 0.29 moved PPO to trl.experimental (deprecated at the top level since 0.26), as CUDA Unsloth maps it.
    if trl is not None and trl >= Version("0.29.0"):
        _install_experimental_ppo(PPOTrainer, ppo_config)
    else:
        built.update({"PPOConfig": ppo_config, "PPOTrainer": PPOTrainer})
    return built
