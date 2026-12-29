# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

"""Join mapped RL examples to their media before zoo renders the prompt."""

import re

from .grpo import _SYSTEM_COLUMNS, _Row, _message_text


def _supports_orpo_vision(preference):
    supported = getattr(preference, "SUPPORTS_ORPO_VISION", None)
    if supported is not None:
        return supported
    tokenize = getattr(preference, "tokenize_vision_preference_row", None)
    if not callable(tokenize):
        return False

    # Some zoo builds accept audio for DPO but reject ORPO before calling the processor.
    from types import SimpleNamespace
    from PIL import Image

    class ImageReceived(Exception):
        pass

    def processor(*, images, **kwargs):
        if images:
            raise ImageReceived
        raise ValueError("Missing image")

    try:
        tokenize(
            processor,
            {"images": [Image.new("RGB", (4, 4))], "prompt": "x", "chosen": "a", "rejected": "b"},
            length_policy = SimpleNamespace(kind = "orpo"),
            rendered = ("x", "xa", "xb"),
        )
    except ImageReceived:
        return True
    except (TypeError, ValueError, AttributeError):
        return False
    return False


def media_refusal(
    method,
    *,
    images,
    audio,
    video = False,
):
    if not (images or audio or video):
        return None
    try:
        from unsloth_zoo.mlx import grpo, preference
    except ImportError:
        return "Media prompts on Apple Silicon require unsloth-zoo with MLX training support."
    module = grpo if method == "grpo" else preference
    paired_media = callable(getattr(preference, "_vision_prompt_media", None))
    if audio and not callable(getattr(module, "_prompt_audio", None)):
        missing = "audio"
    elif audio and method != "grpo" and not paired_media:
        missing = "audio"
    elif method == "orpo" and not _supports_orpo_vision(preference):
        missing = "audio" if audio else "image and video"
    elif video and not hasattr(module, "PromptVideo"):
        missing = "video"
    elif method == "grpo" and not hasattr(grpo, "_encode_grpo_prompt"):
        missing = "vision"
    elif method == "kto" and not hasattr(preference, "_encode_vision_kto_row"):
        missing = "vision"
    elif method == "dpo" and not hasattr(preference, "tokenize_vision_preference_row"):
        missing = "vision"
    else:
        return None
    return (
        f"The installed unsloth-zoo does not support {method.upper()} with {missing} prompts "
        "on Apple Silicon. Update Unsloth or choose a text dataset."
    )


def require_text_prompts(
    dataset,
    columns = None,
    *,
    check_standalone = True,
):
    if dataset is None or not len(dataset):
        return
    for name in dataset.column_names if check_standalone else columns:
        if name is None:
            continue
        feature = dataset.features[name]
        if (
            (columns is None or name not in columns)
            and name.lower() in ("image", "images", "audio", "audios", "video", "videos")
        ) or (type(getattr(feature, "feature", feature)).__name__ in ("Image", "Audio", "Video")):
            if any(_items(row[name]) for row in dataset.select_columns([name])):
                raise ValueError(
                    f"Column '{name}' needs is_dataset_image (images or video) or is_dataset_audio."
                )
        if columns is not None and name not in columns:
            continue
        turn = getattr(feature, "feature", feature)
        if (
            isinstance(turn, dict)
            and ("content" in turn or "value" in turn)
            or type(turn).__name__ == "Json"
        ):
            for row in dataset.select_columns([name]):
                for turn in _items(row[name]):
                    if not _media_parts(turn):
                        continue
                    if (turn.get("role") or turn.get("from") or "").lower() in ("assistant", "gpt"):
                        raise ValueError(
                            "Put images, video or audio in a user prompt, not in a response."
                        )
                    raise ValueError(
                        "Set is_dataset_image or is_dataset_audio for prompts with media."
                    )


def _decode_audio(value, processor):
    from datasets import Audio
    from unsloth_zoo.mlx.utils import _normalize_audio_clip, audio_extractor_sampling_rate
    from utils.datasets.audio_decode import _resample, ensure_audio_decoding
    from utils.datasets.format_conversion import require_own_message_images

    rate = audio_extractor_sampling_rate(processor) or 16000
    if (
        hasattr(value, "get_all_samples")
        or isinstance(value, dict)
        and value.get("array") is not None
    ):
        clip = _normalize_audio_clip(value, None)
        samples = clip if clip.sampling_rate == rate else _resample(clip, clip.sampling_rate, rate)
        return {"array": samples, "sampling_rate": rate}
    require_own_message_images([{"audio": value}])
    if not ensure_audio_decoding():
        raise ValueError("Install the audio runtime to train on audio prompts.")
    audio = Audio(sampling_rate = rate)
    return audio.decode_example(audio.encode_example(value))


def _items(value):
    return [
        v
        for v in (value if isinstance(value, list) else [value])
        if v is not None and not (isinstance(v, str) and not v.strip())
    ]


def declared_media_type(dataset, name):
    feature = dataset.features.get(name)
    declared = type(getattr(feature, "feature", feature)).__name__
    return declared.lower() if declared in ("Image", "Video", "Audio") else None


_CONTEXT = ("context", "input", "instruction", "article", "passage")


def media_context_columns(dataset, settings, mapping):
    selected = {
        value
        for key, value in settings.items()
        if key.endswith("_column") and isinstance(value, str)
    }
    media = {}
    for name in dataset.column_names:
        if name.lower() not in _CONTEXT or name in selected:
            continue
        if name in mapping:
            if mapping[name] in ("image", "audio", "video"):
                media[name] = None
            continue
        if declared_media_type(dataset, name):
            media[name] = None
            continue
        # Keep the text of mixed context columns in the mapper, replacing only media cells.
        pictures = set()
        text = False
        for index, row in enumerate(dataset.select_columns([name])):
            if any(_media_cells(row, {name: (None, True)})):
                pictures.add(index)
            elif _items(row[name]):
                text = True
        if pictures:
            media[name] = pictures if text else None
    return media


def _columns(dataset, mapping, selected, context):
    from . import grpo, preference
    from utils.datasets.format_detection import detect_multimodal_dataset

    # Use the shared column-name rules without letting the first row fix every file's type.
    named = detect_multimodal_dataset([dict.fromkeys(dataset.column_names)])
    # The preview can precede reward selection, which decides which reference GRPO uses.
    text_fields = {
        *_SYSTEM_COLUMNS,
        *grpo.PROMPT_COLUMN_CANDIDATES,
        *grpo.ANSWER_COLUMN_CANDIDATES,
        *preference.CHOSEN_COLUMN_CANDIDATES,
        *preference.REJECTED_COLUMN_CANDIDATES,
        *preference.COMPLETION_COLUMN_CANDIDATES,
        *preference.LABEL_COLUMN_CANDIDATES,
        "expected_answer",
        "answerkey",
        "answers",
        "ground_truth",
        "reward_model",
        "correct",
        "tools",
        "text",
        "caption",
        "description",
    }
    cols = {}
    for name in dataset.column_names:
        declared = declared_media_type(dataset, name)
        if name in selected and name not in context:
            continue
        role = mapping.get(name)
        if role is not None and role not in ("image", "video", "audio"):
            continue
        if role is None:
            role = declared
        inferred = role is None
        if inferred:
            if name.lower() in text_fields and name not in context:
                continue
            if name.lower() in ("video", "videos"):
                role = "video"
            elif name.lower() == "audios" or name in named["audio_columns"]:
                role = "audio"
            elif name in named["multimodal_columns"]:
                role = "image"
        cols[name] = (role, inferred)
    return cols


def _media_cells(row, columns):
    from utils.datasets.format_detection import (
        _is_audio_value,
        _is_image_value,
        _is_file_name_column,
        _names_local_image,
        detect_video_columns,
        is_prose_media_path,
        is_media_file_or_share,
    )
    for name, (role, inferred) in columns.items():
        for value in _items(row[name]):
            if isinstance(value, dict) and ("content" in value or "from" in value):
                continue
            # Either stream can live in the same container.
            if not inferred and role in ("audio", "video"):
                kind = role
            elif detect_video_columns({name: value}):
                kind = "video"
            elif (
                _is_audio_value(value)
                or isinstance(value, str)
                and _is_audio_value({"path": value})
            ):
                kind = "audio"
            elif _is_image_value(value) or _is_file_name_column(name) and _names_local_image(value):
                kind = "image"
            else:
                kind = role
            if kind and (role or not is_prose_media_path(name, value)):
                if (
                    inferred
                    and name.lower() in _CONTEXT
                    and isinstance(value, str)
                    and not value.startswith(("http://", "https://"))
                    and not is_media_file_or_share(value)
                ):
                    continue
                yield kind, name, value


_PART_KINDS = {
    "image": "image",
    "image_url": "image",
    "input_image": "image",
    "video": "video",
    "video_url": "video",
    "input_video": "video",
    "audio": "audio",
    "audio_url": "audio",
    "input_audio": "audio",
}


def _media_parts(turn):
    if not isinstance(turn, dict):
        return None
    parts = turn.get("content")
    if parts is None:
        parts = turn.get("value")
    if not isinstance(parts, list):
        return None
    normalized = []
    found = False
    for raw in parts:
        if isinstance(raw, str):
            normalized.append({"type": "text", "text": raw})
            continue
        if not isinstance(raw, dict):
            continue
        part = {k: v for k, v in raw.items() if v is not None}
        payload = next((k for k in _PART_KINDS if k in part), None)
        kind = _PART_KINDS.get(part.get("type") or payload)
        if kind:
            found = True
            part["type"] = kind
            if payload:
                value = part.pop(payload)
                part[kind] = value.get("url", value) if isinstance(value, dict) else value
        elif "text" in part:
            part.setdefault("type", "text")
        normalized.append(part)
    return normalized if found else None


def dataset_modalities(
    rows,
    method,
    settings,
    *,
    start = 0,
    end = None,
    full = False,
    mapping = None,
):
    from . import grpo, preference

    if not len(rows):
        return set()
    context = media_context_columns(rows, settings, mapping or {})
    names = [name for name in rows.column_names if name not in context or context[name]]
    try:
        if method == "grpo":
            prompt, answer = grpo.resolve_columns(
                names,
                settings.get("prompt_column"),
                settings.get("answer_column"),
                settings.get("rewards") or (),
                rows[0],
            )
            consumed = {prompt, answer}
            if not settings.get("prompt_column"):
                consumed.update(grpo._CHOICE_COLUMNS)
                for prefix, text in (grpo._ALPACA_PROMPT, grpo._CONTEXT_QA, *grpo._READING_PAIRS):
                    if prompt == text:
                        consumed.add(prefix)
            selected = [prompt]
        else:
            columns = preference.resolve_columns(method, names, settings)
            consumed = set(columns.values())
            if (
                not settings.get("prompt_column")
                and str(columns["prompt"]).lower() == "instruction"
            ):
                consumed.update(name for name in names if name.lower() == "input")
            selected = [columns["prompt"]] if columns["prompt"] else consumed
    except (grpo.GRPOConfigError, preference.PreferenceConfigError):
        return None  # The user may still be filling in the column mapping.
    columns = _columns(rows, mapping or {}, consumed, context)
    if full:
        selected = [
            key
            for key in selected
            if key and getattr(rows.features[key], "dtype", None) not in ("string", "large_string")
        ]
        if not columns and not selected:
            return set()
        rows = rows.select_columns(list(dict.fromkeys([*columns, *selected])))
    kinds = set()
    for i, row in enumerate(rows):
        if i < start or (end is not None and i > end):
            continue
        kinds.update(kind for kind, _, _ in _media_cells(row, columns))
        for key in selected:
            value = row.get(key)
            if isinstance(value, list):
                for turn in value:
                    for part in _media_parts(turn) or ():
                        if part.get("type") in ("image", "video", "audio"):
                            kinds.add(part["type"])
        if full and "audio" in kinds and kinds.intersection(("image", "video")):
            break
    return kinds


def _marked(turn):
    parts = _media_parts(turn)
    if not parts:
        return turn
    text = "".join(
        f"<{p['type']}>" if p.get("type") in ("image", "video", "audio") else p.get("text") or ""
        for p in parts
    )
    return {**turn, "content": text}


class MediaRow(_Row):
    # Preserve media-only turns through the shared text mapper and its empty-prompt filter.
    def __getitem__(self, name):
        value = super().__getitem__(name)
        return [_marked(turn) for turn in value] if isinstance(value, list) else value


def _parts(prompt, source, columns):
    turns = []
    for turn in prompt:
        parts = [
            {"type": bit[1:-1]}
            if turn["role"] == "user" and bit in ("<image>", "<video>", "<audio>")
            else {"type": "text", "text": bit}
            for bit in re.split(r"(<image>|<video>|<audio>)", turn["content"])
            if bit
        ]
        turns.append({**turn, "content": parts})
    # A reply may repeat the prompt after a greeting and other exchanges.
    users = {}
    for index, turn in enumerate(prompt):
        if turn["role"] == "user":
            users.setdefault(turn["content"].strip(), []).append(index)
    placed = {}
    for key in columns:
        value = source.get(key)
        if not isinstance(value, list):
            continue
        positions = {text: iter(indices) for text, indices in users.items()}
        for turn in value:
            if not isinstance(turn, dict):
                continue
            role = (turn.get("role") or turn.get("from") or "user").strip().lower()
            index = None
            if role in ("user", "human"):
                text = _message_text(_marked(turn)).strip()
                if text in positions:
                    index = next(positions[text], None)
            parts = _media_parts(turn)
            if not parts:
                continue
            if any(p.get("type") not in ("text", "image", "video", "audio") for p in parts):
                raise ValueError("Use image, video or audio prompt parts with a matching payload.")
            if index is None:
                raise ValueError("Put images, video or audio in a user prompt, not in a response.")
            payload = [part for part in parts if part.get("type") != "text"]
            if index in placed:
                if placed[index] != payload:
                    raise ValueError("Cannot match the media to a unique user turn in this prompt.")
                continue
            placed[index] = payload
            turns[index]["content"] = parts
    return turns


class _ReloadedRows:
    _unsloth_reloads_media = True

    def __init__(self, rows, read):
        self.rows, self.read = rows, read

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, index):
        if isinstance(index, slice):
            return self.select(range(*index.indices(len(self))))
        return self.read(self.rows[int(index)])

    def __iter__(self):
        return (self.read(row) for row in self.rows)

    def select(self, indices):
        return _ReloadedRows(self.rows.select(indices), self.read)


def media_rows(
    rows, source, turn_columns, config, processor, resize, notify, *, evaluation, context
):
    import tempfile
    from pathlib import Path
    from utils.datasets.format_conversion import _fetch_row_image_bytes
    from utils.account_context import current_account
    from utils.datasets import vision_rows
    from utils.datasets.format_conversion import _HubClips, _own_video_part, training_image_reader
    from .worker import _mlx_vlm_resized_image_layout, _resize_mlx_vlm_image

    columns = _columns(source, config.get("custom_format_mapping") or {}, turn_columns, context)
    account = current_account()
    repo, revision = config.get("hf_dataset"), config.get("dataset_revision")
    hub = _HubClips(repo, revision)
    layout = _mlx_vlm_resized_image_layout(processor) if resize is not None else None
    method = config["rl_method"]
    native = {
        str(token)
        for owner in (processor, getattr(processor, "tokenizer", None))
        for name in ("image_token", "boi_token")
        if (token := getattr(owner, name, None)) and str(token) != "<image>"
    }
    readers = {}
    seen = set()
    downloads = {}
    cache = None

    def picture(column, value):
        nonlocal cache
        if isinstance(value, str) and value.startswith(("http://", "https://")):
            if value not in downloads:
                if cache is None:
                    cache = tempfile.TemporaryDirectory(prefix = "rl-images-")
                file = Path(cache.name) / str(len(downloads))
                file.write_bytes(_fetch_row_image_bytes(value))
                downloads[value] = file
            value = downloads[value].read_bytes()
        return _resize_mlx_vlm_image(readers[column](value), resize, layout)

    def read(row):
        original = source[row.pop("_source_index")]
        turns = _parts(row["prompt"], original, turn_columns)
        user = next((t for t in turns if t["role"] == "user"), None)
        if user is None:
            raise ValueError("A media prompt needs a user turn.")
        images = []
        media = list(_media_cells(original, columns))
        for kind in ("audio", "video", "image"):
            cells = [(key, value) for role, key, value in media if role == kind]
            slots = [part for turn in turns for part in turn["content"] if part.get("type") == kind]
            inline = [(None, part[kind]) for part in slots if kind in part]
            if cells and inline:
                raise ValueError(f"Put {kind} data either in the prompt or in a column, not both.")
            values = cells or inline
            if not values and not slots:
                continue
            if kind not in seen:
                if message := media_refusal(
                    method, images = kind == "image", audio = kind == "audio", video = kind == "video"
                ):
                    raise ValueError(message)
                seen.add(kind)
            if not slots and kind == "image" and native:
                texts = [
                    part.get("text") or ""
                    for turn in turns
                    if turn["role"] == "user"
                    for part in turn["content"]
                ]
                placed = max(sum(text.count(token) for text in texts) for token in native)
                if placed:
                    slots = [{} for _ in range(placed)]
            if not slots:
                slots = [{"type": kind} for _ in values]
                user["content"][:0] = slots
            if len(values) != len(slots):
                raise ValueError(
                    f"The prompt has {len(slots)} {kind} markers but the row has {len(values)} inputs."
                )
            for slot, (column, value) in zip(slots, values):
                if kind == "image":
                    if column not in readers:
                        readers[column] = training_image_reader(
                            source,
                            column,
                            value,
                            repo if column else None,
                            revision,
                            notify,
                            account,
                        )
                    slot.pop("image", None)
                    images.append(picture(column, value))
                elif kind == "video":
                    slot["video"] = _own_video_part(value, account, hub)
                else:
                    slot["audio"] = _decode_audio(value, processor)
        return {**row, "prompt": turns, "images": images}

    left = int(vision_rows._free_bytes() * vision_rows._DECODED_SHARE)
    result = []
    for row in rows:
        example = read(row)
        for image in example["images"]:
            left -= image.nbytes if hasattr(image, "nbytes") else image.width * image.height * 4
        if left < 0:
            fresh = _ReloadedRows(rows, read)
            if method != "grpo":
                from unsloth_zoo.mlx import preference
                supports = getattr(preference, "_reads_rows_by_index", None)
                if not supports or not supports(fresh):
                    raise ValueError(
                        "These decoded pictures exceed the available memory budget. Reduce the image size "
                        "or update unsloth-zoo to read images per batch."
                    )
            notify("Reading pictures per batch to limit memory use. Keep source files available.")
            return fresh
        result.append(example)
    if not seen and rows and not evaluation:
        raise ValueError("No media found in these prompts. Map the image, video or audio column.")
    return result
