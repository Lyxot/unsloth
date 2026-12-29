# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

"""GRPO, DPO, ORPO and KTO on Apple Silicon: the shared data, reward and metric code on unsloth-zoo's MLX trainers."""

from __future__ import annotations

from typing import Any, Callable, Optional

from utils.datasets.chat_templates import allow_null_thinking

from . import grpo as _grpo
from . import preference as _preference

# Fields of the supervised config that the RL trainers refuse or order for themselves.
_SUPERVISED_ONLY = ("packing", "streaming", "append_eos", "dataset_order")


def supports_kl_cap() -> bool:
    try:
        from unsloth_zoo.mlx.grpo import GRPOObjective
    except ImportError:
        return False
    return "kl_cap" in getattr(GRPOObjective, "__dataclass_fields__", {})


def _renders_row_tools() -> bool:
    from unsloth_zoo.mlx import preference
    return hasattr(preference, "_row_tools")


def grpo_refusal(settings: Optional[dict]) -> Optional[str]:
    """Why these settings cannot run on a Mac, or None."""
    settings = settings or {}
    if settings.get("use_vllm"):
        return "use_vllm needs an NVIDIA GPU. Turn it off to generate with MLX."
    if settings.get("kl_cap") not in (None, "none") and not supports_kl_cap():
        return "grpo.kl_cap needs a newer unsloth-zoo on Apple Silicon (MLX). Leave it unset."
    return None


def _hf_tokenizer(tokenizer):
    """The Hugging Face tokenizer inside mlx-lm's wrapper: the wrapper cannot be called or given another renderer."""
    if type(tokenizer).__name__ == "TokenizerWrapper":
        return tokenizer._tokenizer
    return _preference.text_tokenizer(tokenizer)


class MLXRLRun:
    """One RL run: `prepare` its rows, `build` its trainer, then train inside `rendering()`."""

    def __init__(
        self,
        config: dict,
        *,
        status: Callable[[str], None],
        warn: Callable[[str], None],
        stopped: Callable[[], bool],
        resize = None,
    ):
        self.method = config["rl_method"]
        self.label = "GRPO" if self.is_grpo else _preference.method_label(self.method)
        self.settings = (
            dict(config.get("grpo") or {})
            if self.is_grpo
            else {**dict(config.get("preference") or {}), "method": self.method}
        )
        self._config = config
        self._resize = resize
        self._media = bool(config.get("is_dataset_image") or config.get("is_dataset_audio"))
        self._status, self._warn, self._stopped = status, warn, stopped
        self._datasets: tuple = ()
        self._tokenizer: Any = None

    @property
    def is_grpo(self) -> bool:
        return self.method == "grpo"

    def prepare(self, dataset, eval_dataset, split: Optional[Callable]) -> Optional[tuple]:
        """(train rows, eval rows or None), or None once stopped. Only GRPO evaluates."""
        if not len(dataset):
            raise ValueError(
                "The training dataset has no rows. Add at least one example before starting training."
            )
        self._sources = []
        originals = {}

        def text_rows(source):
            if not self._media or source is None:
                return source
            from .mlx_rl_media import media_context_columns

            context = media_context_columns(
                source, self.settings, self._config.get("custom_format_mapping") or {}
            )
            text = source.remove_columns(list(context)) if context else source
            for name, indices in context.items():
                if indices:
                    values = [
                        None if i in indices else value for i, value in enumerate(source[name])
                    ]
                    text = text.add_column(name, values)
                elif self.is_grpo and name in ("context", "passage", "article"):
                    # A separate evaluation split reuses the training split's compound selector.
                    text = text.add_column(name, [None] * len(source))
            originals[id(text)] = (source, set(context))
            return text

        def use_columns(source, columns):
            from .mlx_rl_media import require_text_prompts

            columns = tuple(
                name for col in columns for name in (col if isinstance(col, tuple) else (col,))
            )
            if self._media:
                original, context = originals[id(source)]
                self._sources.append((original, columns, context))
                return
            require_text_prompts(
                source, columns, check_standalone = not self.settings.get("prompt_column")
            )

        if self.is_grpo:
            prepared = _grpo.prepare_prompts(
                text_rows(dataset),
                self.settings,
                keep_index = self._media,
                on_columns = use_columns,
                eval_dataset = text_rows(eval_dataset),
                split = split,
                warn = self._warn,
                stopped = self._stopped,
            )
            if prepared is None:
                return None
            rows, held_out, detail = prepared
            if self._media and held_out is not None and eval_dataset is None:
                self._sources.append(self._sources[0])
        else:
            prepared = _preference.prepare_pairs(
                text_rows(dataset),
                self.settings,
                keep_index = self._media,
                on_columns = use_columns,
                warn = self._warn,
                stopped = self._stopped,
            )
            if prepared is None:
                return None
            (rows, detail), held_out = prepared, None
        with_tools = any("tools" in ds.column_names for ds in (rows, held_out) if ds is not None)
        if with_tools and not _renders_row_tools():
            raise ValueError(
                f"{self.label} rows with a tools column need a newer unsloth-zoo on Apple Silicon (MLX). "
                "Update Unsloth, or remove the column to train without the tools."
            )
        self._status(
            f"Dataset ready ({len(rows):,} {'prompts' if self.is_grpo else 'rows'}, {detail})"
        )
        return rows, held_out

    def _media_rows(
        self,
        rows,
        processor,
        split,
        limit = None,
    ):
        from .mlx_rl_media import media_rows

        source, columns, context = self._sources[split]
        examples = media_rows(
            rows,
            source,
            columns,
            self._config,
            processor,
            self._resize,
            self._status,
            evaluation = bool(split),
            context = context,
        )
        if limit:
            from unsloth_zoo.mlx.grpo import _encode_grpo_prompt

            kept = [
                index
                for index, row in enumerate(examples)
                if len(_encode_grpo_prompt(self._tokenizer, row, processor, vision = True)[0])
                <= limit
            ]
            if len(kept) < len(examples):
                self._warn(
                    f"Dropped {len(examples) - len(kept)} prompts over max_prompt_length ({limit} tokens including media)."
                )
            if not kept and not split:
                raise ValueError(
                    "Every prompt exceeds max_prompt_length including media. Raise the prompt limit."
                )
            if not kept:
                return None
            if hasattr(examples, "select"):
                return examples.select(kept)
            return [examples[index] for index in kept]
        return examples

    def rendering(self):
        return _preference.tool_call_rendering(self._renderer, *self._datasets)

    def build(self, model, tokenizer, dataset, eval_dataset, base: dict):
        """(trainer, total steps); `base` holds the MLXTrainingConfig fields every run shares."""
        from unsloth_zoo.mlx import trainer as zoo

        name = f"MLX{self.label}"
        config_cls, trainer_cls = getattr(zoo, f"{name}Config"), getattr(zoo, f"{name}Trainer")
        fields = set(config_cls.__dataclass_fields__)
        self._tokenizer = _hf_tokenizer(tokenizer)
        if not getattr(self._tokenizer, "chat_template", None):
            raise ValueError(
                f"{self.label} renders its rows with the model's chat template, and this tokenizer has none."
            )
        self._renderer = (
            tokenizer
            if self._media and callable(getattr(tokenizer, "apply_chat_template", None))
            else self._tokenizer
        )
        allow_null_thinking(self._renderer)
        # The worker clears this for text rows, but zoo's rollouts find a vision model's text half by it.
        if getattr(model, "_unsloth_text_only_vlm", False):
            if self._media:
                raise ValueError(
                    "Media prompts need the full vision model. This model loaded as text only."
                )
            model._is_vlm_model = True
        self._datasets = (dataset, eval_dataset)
        limit, batch, accum = (
            base["max_seq_length"],
            base["per_device_train_batch_size"],
            base["gradient_accumulation_steps"],
        )
        epochs, max_steps = self._config.get("num_epochs", 1), base["max_steps"]
        kwargs = {k: v for k, v in base.items() if k not in _SUPERVISED_ONLY}
        extra: dict[str, Any] = {}
        with self.rendering():
            if self.is_grpo:
                kwargs.update(_grpo.grpo_config_kwargs(self.settings, limit))
                extra["reward_funcs"], kwargs["reward_weights"] = _grpo.build_reward_functions(
                    self.settings.get("rewards") or []
                )
                if self._media:
                    dataset = self._media_rows(dataset, tokenizer, 0, kwargs["max_prompt_length"])
                    if eval_dataset is not None:
                        eval_dataset = self._media_rows(
                            eval_dataset, tokenizer, 1, kwargs["max_prompt_length"]
                        )
                else:
                    dataset, eval_dataset = _grpo.fit_prompts(
                        dataset,
                        eval_dataset,
                        self._tokenizer,
                        kwargs["max_prompt_length"],
                        status = self._status,
                        warn = self._warn,
                    )
                if eval_dataset is not None:
                    # As on CUDA: one eval batch generates as many completions as one training round.
                    kwargs["per_device_eval_batch_size"] = max(
                        kwargs["num_generations"], batch * accum
                    )
            else:
                kwargs.update(
                    _preference.preference_config_kwargs(self.method, self.settings, limit, fields)
                )
                if self.method != "dpo":
                    kwargs.pop("max_completion_length", None)  # zoo warns that only DPO reads it
                if self.method != "kto":
                    # The order CUDA's sampler draws; KTO reads rows in order there too.
                    kwargs["dataset_order"] = "torch_randperm"
                if self._media:
                    dataset = self._media_rows(dataset, tokenizer, 0)
                elif "tools" in dataset.column_names:
                    dataset, too_long = _preference.fit_rows_with_tools(
                        dataset, self._tokenizer, kwargs, self.settings.get("max_prompt_length")
                    )
                    if too_long:
                        self._warn(_preference.left_out_message(too_long, limit))
        trainer = trainer_cls(
            model = model,
            tokenizer = tokenizer,
            train_dataset = dataset,
            eval_dataset = eval_dataset,
            args = config_cls(**{k: v for k, v in kwargs.items() if k in fields}),
            **extra,
        )
        if self.is_grpo:
            total = _grpo.total_grpo_steps(
                len(dataset), kwargs["num_generations"], batch, accum, epochs, max_steps
            )
        else:
            total = _preference.total_preference_steps(
                len(dataset), batch, accum, epochs, max_steps
            )
        return trainer, total

    def metrics(self, logs: Optional[dict]) -> Optional[dict]:
        if self.is_grpo:
            return _grpo.merged_rl_metrics(logs)
        return _preference.preference_metrics_from_logs(logs)
