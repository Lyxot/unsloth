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
    mlx.grpo = grpo
    monkeypatch.setitem(sys.modules, "unsloth_zoo.mlx", mlx)
    monkeypatch.setitem(sys.modules, "unsloth_zoo.mlx.grpo", grpo)
    return mlx


def _rows(method, **extra):
    own = {"grpo": {"answer": "4"}, "kto": {"completion": "4", "label": True}}
    row = {**own.get(method, {"chosen": "4", "rejected": "5"}), **extra}
    return Dataset.from_list([{"prompt": f"2+2? {i}", **row} for i in range(8)])


def _run(method, **extra):
    config = {"rl_method": method, "num_epochs": 2, "grpo": GRPO, "preference": {"beta": 0.3}}
    quiet = {"status": lambda _: None, "warn": lambda _: None, "stopped": lambda: False}
    return mlx_rl.MLXRLRun({**config, **extra}, **quiet)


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


@pytest.mark.parametrize("method", ["dpo", "kto"])
def test_mlx_media_stays_with_its_row(zoo, method, tmp_path):
    from PIL import Image

    paths = []
    for i in (0, 1, 2):
        path = tmp_path / f"{i}.png"
        Image.new("RGB", (8, 8), (i, 0, 0)).save(path)
        paths.append(str(path))
    zoo.preference.tokenize_vision_preference_row = zoo.preference._encode_vision_kto_row = object()
    zoo.preference.PromptVideo = object()
    data = Dataset.from_dict(
        {
            "task": ["", "red?", "blue?", "clip?"],
            "image": [*paths, None],
            "video": [None, None, None, str(tmp_path / "x.mp4")],
            "winning": ["Save the file as output.png", "output.png"] * 2,
            "rejected": ["no"] * 4,
        }
    )
    run = _run(method, is_dataset_image = True)
    run.settings.update(prompt_column = "task", chosen_column = "winning")
    rows = run.prepare(data, None, None)
    trainer, _ = run.build(SimpleNamespace(_is_vlm_model = True), _Tokenizer(), *rows, BASE)
    examples = trainer.train_dataset
    assert [r["images"][0].getpixel((0, 0))[0] for r in examples if r["images"]] == (
        [1, 1, 2, 2] if method == "kto" else [1, 2]
    )
    assert examples[-1]["prompt"][0]["content"][0]["video"] == str(tmp_path / "x.mp4")
    assert examples[0]["prompt"][0]["content"][0] == {"type": "image"}


def test_grpo_media_uses_eval_source_and_expanded_length(zoo, tmp_path, monkeypatch):
    monkeypatch.setattr("utils.datasets.vision_rows._free_bytes", lambda: 0)
    from PIL import Image

    def source(color):
        file = tmp_path / f"{color}.png"
        Image.new("RGB", (8, 8), color).save(file)
        return _rows("grpo", image = str(file), context = "other.png").rename_column(
            "prompt", "question"
        )

    run = _run("grpo", is_dataset_image = True)
    run.settings.update(max_prompt_length = 64, max_completion_length = 32)
    rows = run.prepare(source("red"), source("blue"), None)
    for _, columns, _ in run._sources:
        assert columns == ("context", "question", "answer")
    zoo.grpo._encode_grpo_prompt = lambda tok, row, processor, vision: (
        [1] * (65 if row["prompt"][0]["content"][-1]["text"].endswith("2") else 64),
    )
    trainer, _ = run.build(SimpleNamespace(_is_vlm_model = True), _Tokenizer(), *rows, BASE)
    for data, rgb in ((trainer.train_dataset, (255, 0, 0)), (trainer.eval_dataset, (0, 0, 255))):
        assert data[0]["images"][0] is not data[0]["images"][0]
        assert len(data) == 7
        assert [row["prompt"][0]["content"][-1]["text"][-1] for row in data] == list("0134567")
        assert data[0]["images"][0].getpixel((0, 0)) == rgb


def test_large_preferences_require_fresh_reads(zoo, tmp_path, monkeypatch):
    from PIL import Image

    monkeypatch.setattr("utils.datasets.vision_rows._free_bytes", lambda: 0)
    path = tmp_path / "color.png"
    Image.new("RGB", (4, 4)).save(path)
    zoo.preference.tokenize_vision_preference_row = object()
    run = _run("dpo", is_dataset_image = True)
    rows = run.prepare(_rows("dpo", image = str(path)), None, None)
    args = SimpleNamespace(_is_vlm_model = True), _Tokenizer(), *rows, BASE
    with pytest.raises(ValueError, match = "memory budget"):
        run.build(*args)
    zoo.preference._reads_rows_by_index = lambda ds: ds._unsloth_reloads_media
    trainer, _ = run.build(*args)
    data = trainer.train_dataset
    assert data[1]["images"][0] is not data[1]["images"][0]


def test_media_requires_installed_support(zoo):
    from core.training.mlx_rl_media import media_refusal

    assert media_refusal("dpo", images = True, audio = False)
    zoo.preference.tokenize_vision_preference_row = object()
    assert media_refusal("dpo", images = True, audio = False) is None
    assert media_refusal("dpo", images = True, audio = True)
    assert media_refusal("orpo", images = True, audio = False)
    assert media_refusal("kto", images = True, audio = False)
    zoo.grpo._encode_grpo_prompt = object()
    assert media_refusal("grpo", images = False, audio = False, video = True)
    zoo.grpo.PromptVideo = object()
    assert media_refusal("grpo", images = False, audio = False, video = True) is None
    assert "audio" in media_refusal("grpo", images = False, audio = True)
    zoo.grpo._prompt_audio = lambda row, processor: (row, ())
    assert media_refusal("grpo", images = False, audio = True) is None
    zoo.preference._prompt_audio = zoo.grpo._prompt_audio
    assert media_refusal("dpo", images = False, audio = True)
    zoo.preference._vision_prompt_media = lambda row, size, processor: (row, ())
    assert media_refusal("dpo", images = False, audio = True) is None
    assert media_refusal("orpo", images = True, audio = False)

    def tokenize(processor, row, *, length_policy, **kwargs):
        assert length_policy.kind == "orpo"
        processor(images = row["images"])

    zoo.preference.tokenize_vision_preference_row = tokenize
    assert media_refusal("orpo", images = True, audio = False) is None
    zoo.preference.SUPPORTS_ORPO_VISION = False
    assert media_refusal("orpo", images = True, audio = False)


def test_media_cannot_silently_become_text(zoo):
    with pytest.raises(ValueError, match = "is_dataset_image"):
        _run("dpo").prepare(_rows("dpo", image = "a.png"), None, None)
    with pytest.raises(ValueError, match = "is_dataset_audio"):
        _run("grpo").prepare(_rows("grpo"), _rows("grpo", audio = "a.wav"), None)
    unused = [{"role": "user", "content": [{"image_url": "alt.png"}]}]
    for method in ("grpo", "dpo"):
        assert len(_run(method).prepare(_rows(method, alternate = unused), None, None)[0]) == 8
    transcript = _run("grpo", grpo = {**GRPO, "prompt_column": "video"})
    assert len(transcript.prepare(_rows("grpo", video = "A cat yawns"), None, None)[0]) == 8
    explicit = _run("grpo")
    explicit.settings["prompt_column"] = "prompt"
    assert len(explicit.prepare(_rows("grpo", image = "unused.png"), None, None)[0]) == 8
    warnings = []
    explicit._warn = warnings.append
    invalid = _rows("grpo").remove_columns("prompt")
    rows, held_out = explicit.prepare(_rows("grpo"), invalid, None)
    assert len(rows) == 8 and held_out is None and "no evaluation" in warnings[-1]
    reply = [{"role": "assistant", "content": [{"image": "a.png"}, {"text": "4"}]}]
    train = _rows("grpo").rename_column("answer", "solution")
    ignored = _rows("grpo", solution = "4", answer = reply)
    assert len(explicit.prepare(train, ignored, None)[1]) == 8
    with pytest.raises(ValueError, match = "response"):
        explicit.prepare(train, _rows("grpo", solution = reply), None)
    for method, key in (("dpo", "chosen"), ("orpo", "rejected"), ("kto", "completion")):
        run = _run(method)
        run.settings.update(prompt_column = "prompt", **{key + "_column": "response_parts"})
        with pytest.raises(ValueError, match = "response"):
            run.prepare(_rows(method, response_parts = reply), None, None)
    run = _run("grpo", is_dataset_image = True)
    rows = run.prepare(_rows("grpo", image = "a.png"), None, None)
    with pytest.raises(ValueError, match = "text only"):
        run.build(SimpleNamespace(_unsloth_text_only_vlm = True), _Tokenizer(), *rows, BASE)


def test_media_only_turn_survives_system_prefix(zoo):
    run = _run("dpo", is_dataset_image = True)
    run.settings.update(prompt_column = "prompt", system_prompt = "Use the literal <video> tag.")
    zoo.preference.tokenize_vision_preference_row = object()
    turns = [{"role": "user", "content": [{"type": "video", "video": "x.mp4"}]}]
    zoo.preference.PromptVideo = object()
    other = [{"role": "user", "content": [{"type": "video", "video": "other.mp4"}]}]
    rows = run.prepare(_rows("dpo", prompt = turns, alternate = other), None, None)
    trainer, _ = run.build(SimpleNamespace(_is_vlm_model = True), _Tokenizer(), *rows, BASE)
    first, second = trainer.train_dataset[0]["prompt"]
    assert first["role"] == "system"
    assert all(part["type"] == "text" for part in first["content"])
    assert second["content"] == turns[0]["content"]


def test_sharegpt_media_parts_follow_authored_system_turn(zoo):
    from core.training.mlx_rl_media import require_text_prompts

    turns = [
        {"from": "system", "value": [{"text": "Keep it short."}]},
        {"from": "human", "value": [{"video_url": {"url": "a.mp4"}}, {"text": "What?"}]},
    ]
    data = _rows("dpo", prompt = [{**turn, "content": None} for turn in turns])
    with pytest.raises(ValueError, match = "is_dataset_image"):
        require_text_prompts(data)
    zoo.preference.PromptVideo = zoo.preference.tokenize_vision_preference_row = object()
    run = _run("dpo", is_dataset_image = True)
    rows = run.prepare(data, None, None)
    trainer, _ = run.build(SimpleNamespace(_is_vlm_model = True), _Tokenizer(), *rows, BASE)
    assert trainer.train_dataset[1]["prompt"][1]["content"] == [
        {"type": "video", "video": "a.mp4"},
        {"type": "text", "text": "What?"},
    ]


def test_media_tool_arguments_reach_the_processor_as_mappings(zoo):
    import json

    class Processor:
        tokenizer = _Tokenizer()
        chat_template = "tools"

        def apply_chat_template(self, turns, **kwargs):
            calls = turns[1]["tool_calls"]
            for call in calls:
                if not isinstance(call["function"]["arguments"], dict):
                    raise TypeError
            return json.dumps(calls)

    processor = Processor()
    zoo.preference.PromptVideo = zoo.preference.tokenize_vision_preference_row = object()
    turns = [
        {"role": "user", "content": "What color?"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"type": "function", "function": {"name": "color", "arguments": '{"x":2}'}}
            ],
        },
        {"role": "tool", "content": "red"},
    ]
    run = _run("dpo", is_dataset_image = True)
    rows = run.prepare(_rows("dpo", prompt = turns, video = "a.mp4"), None, None)
    trainer, _ = run.build(object(), processor, *rows, BASE)
    with run.rendering():
        rendered = processor.apply_chat_template(trainer.train_dataset[1]["prompt"])
    assert json.loads(rendered)[0]["function"]["arguments"] == {"x": 2}


def test_preference_media_in_repeated_history_with_own_system(zoo):
    user = {"role": "user", "content": [{"type": "video", "video": "a.mp4"}]}
    history = [
        {"role": "system", "content": [{"text": "System"}]},
        {"role": "assistant", "content": [{"text": "Welcome"}]},
        {"role": "user", "content": [{"text": "Hi"}]},
        {"role": "assistant", "content": [{"text": "Hello"}]},
        {**user, "content": [{"text": " "}, *user["content"]]},
        {"role": "assistant", "content": [{"text": "Answer"}]},
    ]
    zoo.preference.tokenize_vision_preference_row = zoo.preference.PromptVideo = object()
    run = _run("dpo", is_dataset_image = True)
    rows = run.prepare(_rows("dpo", prompt = [user], chosen = history), None, None)
    trainer, _ = run.build(object(), _Tokenizer(), *rows, BASE)
    assert trainer.train_dataset[1]["prompt"] == [user]


@pytest.mark.parametrize(
    "method,prompt,column", [("dpo", "instruction", "input"), ("grpo", "question", "context")]
)
@pytest.mark.parametrize("storage", ["typed", "struct", "path", "mapped"])
def test_image_in_optional_context(zoo, method, prompt, column, storage, tmp_path):
    from core.training.mlx_rl_media import dataset_modalities
    from datasets import Image
    from PIL import Image as PILImage

    picture = Image().encode_example(PILImage.new("RGB", (4, 4)))
    data = (
        _rows(method)
        .remove_columns("prompt")
        .add_column(prompt, ["Hello"] + ["<|image_pad|>Describe"] * 7)
    )
    mapping = {column: "image"} if storage == "mapped" else {}
    if storage in ("path", "mapped"):
        path = tmp_path / ("picture" if mapping else "a.png")
        path.write_bytes(picture["bytes"])
        picture = str(path)
    data = data.add_column(
        column, [None] + [picture] * 7, feature = Image() if storage == "typed" else None
    )
    assert dataset_modalities(data, method, GRPO, full = True, mapping = mapping) == {"image"}
    zoo.grpo._encode_grpo_prompt = lambda *args, **kw: ([1],)
    zoo.preference.tokenize_vision_preference_row = object()
    tok = _Tokenizer()
    tok.image_token = "<|image_pad|>"
    run = _run(method, is_dataset_image = True, custom_format_mapping = mapping)
    rows = run.prepare(data, None, None)
    trainer, _ = run.build(SimpleNamespace(_is_vlm_model = True), tok, *rows, BASE)
    first, second = trainer.train_dataset[:2]
    assert not first["images"] and len(second["images"]) == 1
    assert second["prompt"][0]["content"] == [{"type": "text", "text": "<|image_pad|>Describe"}]


@pytest.mark.parametrize(
    "method,prompt,column,answer",
    [("dpo", "instruction", "input", "chosen"), ("grpo", "question", "context", "answer")],
)
def test_context_keeps_text_and_selected_responses(method, prompt, column, answer, tmp_path):
    from core.training.mlx_rl_media import dataset_modalities
    from PIL import Image

    path = tmp_path / "x.png"
    Image.new("RGB", (4, 4)).save(path)
    data = _rows(method).rename_column("prompt", prompt)
    for pair in (["body", str(path)], [str(path), "body"]):
        source = data.add_column(column, pair * 4)
        assert dataset_modalities(source, method, GRPO, full = True) == {"image"}
        rows, _ = _run(method, is_dataset_image = True).prepare(source, None, None)
        texts = [row["prompt"][0]["content"] for row in rows]
        assert ["body" in text for text in texts] == [v == "body" for v in pair] * 4
        assert all(str(path) not in text for text in texts)
    if method == "grpo":
        evaluation = data.add_column(column, [str(path)] * 8)
        _, held = _run(method, is_dataset_image = True).prepare(source, evaluation, None)
        assert len(held) == 8 and str(path) not in str(held[0])
    custom = data.rename_column(prompt, "task").add_column("input", [str(path)] * 8)
    assert dataset_modalities(custom, method, {"prompt_column": "task"}) == {"image"}
    source = data.add_column(column, ["https://example.org/a.png"] * 8)
    run = _run(method, is_dataset_image = True)
    run.settings[answer + "_column"] = column
    assert not dataset_modalities(source, method, run.settings, full = True)
    rows, _ = run.prepare(source.add_column("image", [str(path)] * 8), None, None)
    assert "a.png" in str(rows[1][answer])


def test_lazy_images_fetch_each_url_once(zoo, monkeypatch):
    from datasets import Image
    from PIL import Image as PILImage

    calls = []

    def fetch(url):
        calls.append(url)
        return Image().encode_example(PILImage.new("RGB", (4, 4), (len(calls), 0, 0)))["bytes"]

    monkeypatch.setattr("utils.datasets.format_conversion._fetch_row_image_bytes", fetch)
    monkeypatch.setattr("utils.datasets.vision_rows._free_bytes", lambda: 0)
    zoo.grpo._encode_grpo_prompt = lambda *args, **kw: ([1],)
    urls = ["https://example.org/a.png", "https://example.org/b.png"]
    run = _run("grpo", is_dataset_image = True)
    rows = run.prepare(_rows("grpo").add_column("image", urls * 4), None, None)
    trainer, _ = run.build(SimpleNamespace(_is_vlm_model = True), _Tokenizer(), *rows, BASE)
    assert [trainer.train_dataset[i]["images"][0].getpixel((0, 0))[0] for i in (1, 0, 1)] == [
        2,
        1,
        2,
    ]
    assert calls == urls


def test_media_after_text_preview(tmp_path):
    from core.training.mlx_rl_media import dataset_modalities

    rows = Dataset.from_dict(
        {
            "task": ["Describe"] * 12,
            "system_instruction": ["Use the filename recording.wav", "recording.wav"] * 6,
            "winning": ["Save as output.png", "output.png"] * 6,
            "rejected": ["No"] * 12,
            "image": [None] * 11 + ["a.png"],
        }
    )
    settings = {"prompt_column": "task", "chosen_column": "winning"}
    assert not dataset_modalities(rows.select(range(10)), "dpo", settings)
    prose = rows.select(range(2)).add_column(
        "source", ["Transcribed from recording.wav", "See output.png"]
    )
    assert not dataset_modalities(prose, "dpo", settings, full = True)
    assert dataset_modalities(rows, "dpo", settings, full = True) == {"image"}
    from datasets import Audio, Image
    from PIL import Image as PILImage

    picture = tmp_path / "two words.png"
    PILImage.new("RGB", (4, 4)).save(picture)
    files = rows.select(range(2)).add_column("source", [None, str(picture)])
    assert dataset_modalities(files, "dpo", settings, full = True) == {"image"}

    clips = rows.select(range(2)).remove_columns("image").add_column("media", ["a.mp4", "b.mp4"])
    audio = clips.cast_column("media", Audio(decode = False))
    assert dataset_modalities(audio, "dpo", settings) == {"audio"}
    for role in ("audio", "video"):
        assert dataset_modalities(clips, "dpo", settings, mapping = {"media": role}) == {role}

    sparse = rows.remove_columns("image").add_column(
        "screenshot",
        [None] * 11 + [Image().encode_example(PILImage.new("RGB", (4, 4)))],
        feature = Image(),
    )
    assert dataset_modalities(sparse, "dpo", settings, full = True) == {"image"}
    untyped = rows.rename_column("image", "screenshot")
    assert dataset_modalities(untyped, "dpo", settings, full = True) == {"image"}
    for name in ("image", "media", "video", "audio"):
        for values in (["clip.mp4", "a.png"], ["a.png", "clip.mp4"]):
            mixed = rows.select(range(2)).remove_columns("image").add_column(name, values)
            assert dataset_modalities(mixed, "dpo", settings) == {"image", "video"}
    answers = Dataset.from_dict({"prompt": ["Which file?"], "completion": ["recording.wav"]})
    assert not dataset_modalities(answers, "grpo", {})
    assert not dataset_modalities(answers, "grpo", GRPO, full = True)


def test_rl_resamples_decoded_audio():
    import numpy as np
    from core.training.mlx_rl_media import _decode_audio
    for rate in (48000, 8000):
        clip = {"array": np.ones(rate // 10, dtype = np.float32), "sampling_rate": rate}
        decoded = _decode_audio(clip, SimpleNamespace(sampling_rate = 16000))
        assert decoded["sampling_rate"] == 16000 and len(decoded["array"]) == 1600
