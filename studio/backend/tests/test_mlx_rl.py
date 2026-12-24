# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

"""RL training on Apple Silicon, with zoo's MLX trainers stubbed."""

import sys
from types import SimpleNamespace

import pytest
from core.training import mlx_rl, worker
from datasets import Dataset

BASE = {"per_device_train_batch_size": 2, "gradient_accumulation_steps": 4, "max_steps": -1}
BASE |= {"max_seq_length": 128, "lora_plus_ratio": 16.0, "append_eos": True, "dataset_order": "x"}
GRPO = {"num_generations": 4, "rewards": [{"type": "numeric_match", "weight": 2.0}]}
TOOLS = '[{"type": "function", "function": {"name": "add"}}]'


class _Tokenizer:
    chat_template = "x"

    def apply_chat_template(self, messages, **_kwargs):
        return "".join(m["content"] for m in messages)

    def __call__(self, text, **_kwargs):
        return {"input_ids": list(text.encode())}


@pytest.fixture
def zoo(monkeypatch):
    class Trainer:
        def __init__(self, **kwargs):
            self.__dict__.update(kwargs)

    names = [*BASE, "beta", "max_prompt_length", "max_completion_length", "num_generations"]
    names += ["reward_weights", "per_device_eval_batch_size", "max_length"]
    classes = {}
    for label in ("GRPO", "DPO", "ORPO", "KTO"):
        fields = {"__dataclass_fields__": names}
        classes[f"MLX{label}Config"] = type("Config", (SimpleNamespace,), fields)
        classes[f"MLX{label}Trainer"] = type(label, (Trainer,), {})
    grpo = SimpleNamespace(GRPOObjective = SimpleNamespace(__dataclass_fields__ = {"beta"}))
    mlx = SimpleNamespace(trainer = SimpleNamespace(**classes), preference = SimpleNamespace())
    monkeypatch.setitem(sys.modules, "unsloth_zoo.mlx", mlx)
    monkeypatch.setitem(sys.modules, "unsloth_zoo.mlx.grpo", grpo)
    return mlx


def _rows(method, **extra):
    own = {"grpo": {"answer": "4"}, "kto": {"completion": "4", "label": True}}
    row = {**own.get(method, {"chosen": "4", "rejected": "5"}), **extra}
    return Dataset.from_list([{"prompt": f"2+2? {i}", **row} for i in range(8)])


def _run(method):
    config = {"rl_method": method, "num_epochs": 2, "grpo": GRPO, "preference": {"beta": 0.3}}
    quiet = {"status": lambda _: None, "warn": lambda _: None, "stopped": lambda: False}
    return mlx_rl.MLXRLRun(config, **quiet)


def test_grpo_reaches_the_mlx_trainer_with_its_rewards_and_group_sized_batches(zoo):
    run = _run("grpo")
    rows = run.prepare(_rows("grpo"), None, lambda ds: (ds.select(range(6)), ds.select([6, 7])))
    vision = SimpleNamespace(_unsloth_text_only_vlm = True, _is_vlm_model = False)
    trainer, total = run.build(vision, _Tokenizer(), *rows, BASE)
    args = trainer.args
    assert trainer.model._is_vlm_model
    assert (len(trainer.train_dataset), len(trainer.eval_dataset)) == (6, 2)
    assert (args.num_generations, args.reward_weights, len(trainer.reward_funcs)) == (4, [2.0], 1)
    assert (args.lora_plus_ratio, args.per_device_eval_batch_size) == (16.0, 8)
    # Refused or ordered by the RL trainers themselves.
    assert not hasattr(args, "append_eos") and not hasattr(args, "dataset_order")
    assert total == 6  # 6 prompts, 2 x 4 / 4 a step, two epochs


@pytest.mark.parametrize("method", ["dpo", "orpo", "kto"])
def test_preference_methods_reach_their_mlx_trainers(zoo, method):
    run = _run(method)
    rows = run.prepare(_rows(method), None, None)
    trainer, total = run.build(object(), _Tokenizer(), *rows, BASE)
    assert type(trainer).__name__ == method.upper() and trainer.eval_dataset is None
    args = vars(trainer.args)
    assert (args["beta"], args["max_length"], args["max_prompt_length"]) == (0.3, 128, 64)
    assert args.get("dataset_order") == (None if method == "kto" else "torch_randperm")
    assert ("max_completion_length" in args) == (method == "dpo")
    assert total == 2  # 8 rows, 2 x 4 a step, two epochs


def test_tool_rows_need_a_zoo_that_renders_them(zoo):
    tools, plain = _rows("grpo", tools = TOOLS), _rows("grpo")
    for train, held_out in ((tools, None), (plain, tools)):
        with pytest.raises(ValueError, match = "newer unsloth-zoo"):
            _run("grpo").prepare(train, held_out, None)
    zoo.preference._row_tools = lambda row: None
    assert "tools" in _run("grpo").prepare(tools, None, None)[0].column_names


def test_what_a_mac_cannot_run_is_refused(zoo):
    with pytest.raises(ValueError, match = "chat template"):
        _run("grpo").build(object(), object(), _rows("grpo"), None, BASE)
    assert "NVIDIA" in mlx_rl.grpo_refusal({"use_vllm": True})
    assert "kl_cap" in mlx_rl.grpo_refusal({"kl_cap": "linear"})
    assert mlx_rl.grpo_refusal({"kl_cap": "none"}) is None
    sys.modules["unsloth_zoo.mlx.grpo"].GRPOObjective.__dataclass_fields__.add("kl_cap")
    assert mlx_rl.grpo_refusal({"kl_cap": "linear"}) is None


def test_each_step_and_evaluation_is_one_event_with_its_reward_metrics():
    events, written = [], []
    writer = SimpleNamespace(add_scalar = lambda key, value, step: written.append((key, step)))
    logs = worker._MLXRLLogs(_run("grpo"), lambda _kind, **kw: events.append(kw), None, writer)
    state = SimpleNamespace(global_step = 5)
    logs.hold(step = 5, loss = 0.5)
    logs.on_log(None, state, None, logs = {"loss": 0.5, "reward": 1.5, "nll_loss": 0.2})
    logs.hold(step = 5, eval_loss = 0.4)
    logs.on_log(None, state, None, logs = {"eval_loss": 0.4, "eval_reward": 1.25})
    logs.on_log(None, state, None, logs = {"train_runtime": 1.0})
    step, evaluation = events
    assert (step["loss"], step["rl_metrics"]["reward"]) == (0.5, 1.5)
    assert (evaluation["eval_loss"], evaluation["rl_metrics"]["eval_reward"]) == (0.4, 1.25)
    assert written == [("train/reward", 5), ("train/nll_loss", 5), ("eval/reward", 5)]
