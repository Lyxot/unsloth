# SPDX-License-Identifier: AGPL-3.0-only
import asyncio
import base64
import io
from types import SimpleNamespace

import jinja2
import pytest

import routes.inference as inference_route
from core.inference import llama_cpp as llama_cpp_mod
from core.inference.chat_template_helpers import (
    alternating_turns,
    apply_chat_template_for_generation,
    compile_runtime_chat_template,
)
from core.inference.llama_cpp import LlamaCppBackend
from models.inference import ChatMessage
from .test_mcp_images import _envelope, _image
from utils.current_date_prompt_settings import (
    keeps_late_system_turns,
    template_keeps_late_system_turns,
    without_repeated_exchanges,
)

KEEPS = "{% for m in messages %}<|im_start|>{{ m.role }}\n{{ m.content }}<|im_end|>\n{% endfor %}"
DROPS = (
    "{% for m in messages %}{% if loop.first or m.role != 'system' %}"
    "<|im_start|>{{ m.role }}\n{{ m.content }}<|im_end|>\n{% endif %}{% endfor %}"
)


class _Response:
    def __init__(
        self,
        status_code,
        prompt = None,
    ):
        self.status_code = status_code
        self._prompt = prompt

    def json(self):
        return {"prompt": self._prompt}


def _backend(monkeypatch, answer):
    calls = []

    class _Client:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def post(self, url, json):
            calls.append(json)
            if isinstance(answer, Exception):
                raise answer
            if isinstance(answer, int):
                return _Response(answer)
            return _Response(200, jinja2.Template(answer).render(messages = json["messages"]))

    monkeypatch.setattr(llama_cpp_mod.httpx, "Client", _Client)
    backend = LlamaCppBackend.__new__(LlamaCppBackend)
    backend._port = 1
    backend._api_key = None
    return backend, calls


@pytest.mark.parametrize(
    ("answer", "expected", "cached"),
    [(KEEPS, True, True), (DROPS, False, True), (500, False, True), (503, False, False)],
)
def test_probe_reports_whether_the_template_renders_late_system_turns(
    monkeypatch, answer, expected, cached
):
    backend, calls = _backend(monkeypatch, answer)
    assert backend.renders_late_system_turns() is expected
    assert backend.renders_late_system_turns() is expected
    assert len(calls) == (1 if cached else 2)


def test_probe_failure_is_not_cached(monkeypatch):
    backend, calls = _backend(monkeypatch, OSError("down"))
    assert backend.renders_late_system_turns() is False
    assert backend.renders_late_system_turns() is False
    assert len(calls) == 2


def test_place_system_prompt_keeps_only_leading_turns_merged():
    messages = [
        {"role": "system", "content": "a"},
        {"role": "developer", "content": "b", "name": "x"},
        {"role": "user", "content": "q"},
        {"role": "developer", "content": "late"},
        {"role": "user", "content": "q2"},
    ]
    assert inference_route._place_system_prompt(messages, "a\n\nb", 2) == [
        {"role": "system", "content": "a\n\nb"},
        {"role": "user", "content": "q"},
        {"role": "system", "content": "late"},
        {"role": "user", "content": "q2"},
    ]
    assert inference_route._place_system_prompt(messages, "all", None) == [
        {"role": "system", "content": "all"},
        {"role": "user", "content": "q"},
        {"role": "user", "content": "q2"},
    ]


def test_a_late_turn_made_adjacent_by_normalization_is_kept():
    normalized = [
        {"role": "system", "content": "A"},
        {"role": "system", "content": "B"},
        {"role": "user", "content": "q"},
    ]
    assert inference_route._place_system_prompt(normalized, "A", 1) == normalized


def test_late_system_turn_detection():
    lead_only = [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]
    late = [*lead_only, {"role": "system", "content": "late"}]
    assert not inference_route._has_late_system_turn(lead_only)
    assert inference_route._has_late_system_turn(late)
    no_probe = object()
    assert inference_route._late_system_lead(late, no_probe) is None


def test_nudge_appends_to_the_leading_system_turn_only():
    messages = [
        {"role": "user", "content": "q"},
        {"role": "system", "content": "late"},
    ]
    assert inference_route._append_to_system_message(messages, "nudge") == [
        {"role": "system", "content": "nudge"},
        *messages,
    ]


# In-process (MLX and transformers) models: the route places the turns, the shared renderer renders them.
def _raises_when(test):
    guard = "{% if " + test + " %}{{ raise_exception('refused') }}{% endif %}"
    return KEEPS.replace("{{ m.role }}", guard + "{{ m.role }}")


def _turns(*turns):
    return [dict(zip(("role", "content"), turn.split(":"))) for turn in turns]


REFUSES = _raises_when("m.role == 'system' and not loop.first")
BEHIND_A_REPLY = _raises_when(
    "m.role == 'system' and not loop.first and loop.previtem.role != 'assistant'"
)
# As Mistral's: no system turn right after a tool result.
AFTER_TOOL = _raises_when("m.role == 'system' and loop.previtem and loop.previtem.role == 'tool'")
ALTERNATES = "{% set ns = namespace(user = true) %}" + KEEPS.replace(
    "{{ m.role }}",
    "{% if m.role in ('user', 'assistant') and not m.tool_calls %}"
    "{% if (m.role == 'user') != ns.user %}{{ raise_exception('must alternate') }}{% endif %}"
    "{% set ns.user = not ns.user %}{% endif %}{{ m.role }}",
)
RESUMING_DROPS = "{% if add_generation_prompt %}" + KEEPS + "{% endif %}"
PARTS = KEEPS.replace(
    "{{ m.content }}",
    "{% if m.content is string %}{{ m.content }}{% else %}{% for p in m.content %}"
    "{{ p.text if p.type == 'text' else '<image>' }}{% endfor %}{% endif %}",
)
HISTORY = _turns("system:lead", "user:one", "assistant:two", "developer:late", "user:three")
IN_PLACE = ["lead", "one", "two", "late", "three"]
HOISTED = ["lead\n\nlate", "one", "two", "three"]
SPLIT = _turns("user:one", "system:late", "user:two")
CALL = {"id": "c0", "type": "function", "function": {"name": "mcp__a__b", "arguments": "{}"}}
TOOL_TURNS = _turns("user:one", "assistant:calling", "tool:result", "system:late", "user:three")
TOOL_TURNS[1]["tool_calls"], TOOL_TURNS[2]["tool_call_id"] = [CALL], "c0"
ANSWERED = [*TOOL_TURNS[:3], *_turns("assistant:two"), *TOOL_TURNS[3:]]
PARALLEL = [dict(turn) for turn in (*TOOL_TURNS[:4], *TOOL_TURNS[2:3], TOOL_TURNS[4])]
PARALLEL[1]["tool_calls"] = [CALL, {**CALL, "id": "c1"}]
PARALLEL[2].update(content = "second", tool_call_id = "c1")
PARALLEL[4]["content"] = "first"
WRITES_TOOLS = "{% if tools %}{{ tools }}{% endif %}" + KEEPS
READS_TOOLS = "{% if tools and messages[0].tool_calls %}{{ tools }}{% endif %}" + KEEPS
PICTURED = {**TOOL_TURNS[2], "content": _envelope("result", _image())}
THOUGHT = [HISTORY[1], {"role": "assistant", "content": "", "reasoning_content": "r"}, *HISTORY[3:]]
AFTER_A_THOUGHT = _raises_when(
    "m.role == 'system' and loop.previtem and loop.previtem.role == 'assistant'"
)
PREFACED = [HISTORY[1], HISTORY[2], TOOL_TURNS[3], *TOOL_TURNS[1:3], TOOL_TURNS[4]]
EMPTY_LATE = [*HISTORY[:3], {**HISTORY[3], "content": ""}, HISTORY[4]]
HOSTED = [*TOOL_TURNS[:4], *_turns("assistant:two", "user:three")]
HOSTED[1] = {
    **HOSTED[1],
    "tool_calls": [
        {**CALL, "function": {"name": "web_search", "arguments": '{"_server_tool": true}'}}
    ],
}
TOOL = {"type": "function", "function": {"name": "mine", "parameters": {"type": "object"}}}

LOOP = {"enable_tools": True, "enabled_tools": ["python"]}


def _pictured(turn, size):
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (size, size)).save(buffer, format = "PNG")
    url = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
    picture = {"type": "image_url", "image_url": {"url": url}}
    return {**turn, "content": [picture, {"type": "text", "text": turn["content"]}]}


def _renderer(template):
    body = compile_runtime_chat_template(template)
    return SimpleNamespace(
        chat_template = template,
        apply_chat_template = lambda messages, **kw: body.render(messages = messages, **kw),
    )


def _rendered(template, call):
    system = call.get("system_prompt")
    messages = [{"role": "system", "content": system}] * bool(system) + list(call["messages"])
    prompt = apply_chat_template_for_generation(_renderer(template), messages)
    return [turn.split("\n", 1)[1] for turn in prompt.split("<|im_end|>\n") if turn]


def _in_process(monkeypatch, template, messages, **body):
    """The turns the model reads for one request, by the chat or the count route."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from auth.authentication import authenticated_via_api_key, get_current_subject

    calls, count = [], body.pop("count", False)

    def _reply(**kwargs):
        calls.append(kwargs)
        yield "ok"

    def _count(messages, system_prompt, **kwargs):
        return list(_reply(messages = messages, system_prompt = system_prompt, **kwargs)) and (7, "m")

    entry = {"is_mlx": True, "chat_template_info": {"template": template}, **body.pop("info", {})}
    backend = SimpleNamespace(
        active_model_name = "m",
        models = {"m": entry},
        generate_chat_response = _reply,
        generate_chat_completion_with_tools = lambda **kw: (
            {"type": "content", "text": t} for t in _reply(**kw)
        ),
        generate_audio_input_response = _reply,
        reset_generation_state = lambda *a, **k: None,
        count_chat_tokens = _count,
        resize_image = lambda image, *a, **k: image,
    )
    idle = SimpleNamespace(is_loaded = False, supports_tools = False)
    monkeypatch.setattr(inference_route, "get_llama_cpp_backend", lambda: idle)
    monkeypatch.setattr(inference_route, "get_inference_backend", lambda: backend)
    monkeypatch.setattr(inference_route, "current_date_prompt_line", lambda **_kwargs: "")
    monkeypatch.setattr(inference_route.active_generations, "count", lambda: 0)
    if body.get("tools") or body.get("enable_tools") or any(m.get("tool_calls") for m in messages):
        features = ({"supports_tools": True}, template)
        monkeypatch.setattr(inference_route, "_sf_rendered_features", lambda *a, **k: features)
    app = FastAPI()
    app.include_router(inference_route.router, prefix = "/v1")
    app.dependency_overrides[get_current_subject] = lambda: "tester"
    app.dependency_overrides[authenticated_via_api_key] = lambda: False
    path = "/v1/chat/count_tokens" if count else "/v1/chat/completions"
    response = TestClient(app).post(path, json = {"messages": messages, **body})
    assert response.status_code == 200, response.text
    return calls[-1]


@pytest.mark.parametrize(
    "body",
    [{}, {"stream": True}, {"tools": [TOOL]}, {"count": True}, {"count": True, "tools": [TOOL]}],
)
@pytest.mark.parametrize(
    ("template", "expected"),
    [(KEEPS, IN_PLACE), (DROPS, HOISTED), (REFUSES, HOISTED), (ALTERNATES, IN_PLACE)],
    ids = "keeps drops refuses alternates".split(),
)
def test_in_process_places_a_late_system_turn(monkeypatch, template, expected, body):
    call = _in_process(monkeypatch, template, HISTORY, **body)
    assert _rendered(template, call) == expected


@pytest.mark.parametrize("tools", [{}, {"tools": [TOOL]}], ids = ["plain", "tools"])
@pytest.mark.parametrize("count", [False, True])
@pytest.mark.parametrize(
    ("template", "messages", "expected"),
    [
        # The split user turns are joined, or the template would refuse the fallback too.
        (ALTERNATES, SPLIT, ["late", "one\n\ntwo"]),
        (ALTERNATES, ANSWERED, ["one", "calling", "result", "two", "late", "three"]),
        (AFTER_TOOL, TOOL_TURNS, ["late", "one", "calling", "result", "three"]),
        (KEEPS, _turns("user:one", "system:a", "system:b", "user:two"), ["one", "a", "b", "two"]),
        (KEEPS, _turns("user:one", "system:late"), ["one", "late"]),
        # The hosted search is dropped, so its reply's two halves meet around the system turn.
        (ALTERNATES, HOSTED, ["late", "one", "calling\n\ntwo", "three"]),
        # Text before a call stays before it.
        (REFUSES, PREFACED, ["late", "one", "two", "calling", "result", "three"]),
        (REFUSES, EMPTY_LATE, ["lead", "one", "two", "three"]),
        # A system turn between two results would leave them out of call order.
        (KEEPS, PARALLEL, ["late", "one", "calling", "first", "second", "three"]),
        # A text-only model drops the picture, so the split user turns are joined.
        (
            ALTERNATES,
            [*TOOL_TURNS[:2], PICTURED, HISTORY[2], *SPLIT],
            ["late", "one", "calling", "result", "two", "one\n\ntwo"],
        ),
    ],
    ids = "split tool_history after_tool two_late trailing hosted prefaced empty parallel picture".split(),
)
def test_in_process_turn_orders(monkeypatch, template, messages, expected, count, tools):
    entry = {"has_audio_input": count}  # Hearing is not seeing: such a model drops pictures too.
    call = _in_process(monkeypatch, template, messages, count = count, info = entry, **tools)
    assert _rendered(template, call) == expected
    assert (call.get("tools") or None) == tools.get("tools")


@pytest.mark.parametrize("tools", [{}, {"tools": [TOOL]}], ids = ["plain", "tools"])
def test_a_late_system_turn_keeps_its_name(monkeypatch, tools):
    messages = [SPLIT[0], {**SPLIT[1], "name": "observation"}, SPLIT[2]]
    sent = _in_process(monkeypatch, KEEPS, messages, **tools)["messages"]
    assert sent[1] == {**messages[1], "role": "system"}


@pytest.mark.parametrize("count", [False, True])
def test_the_in_process_tool_loop_hoists_as_gguf_does(monkeypatch, count):
    retrieval = "core.inference.tools.rag_autoinject_reaches_retrieval"
    monkeypatch.setattr(retrieval, lambda *a: (False, False))
    call = _in_process(monkeypatch, KEEPS, HISTORY, count = count, **LOOP)
    assert [m["role"] for m in call["messages"]] == ["user", "assistant", "user"]
    assert call["system_prompt"].startswith("lead\n\nlate")


def test_the_tool_loop_places_pictures_as_if_hoisted(monkeypatch):
    info = {"template": KEEPS, "renders_image": True, "accepts_multiple_images": True}
    entry = {"is_vision": True, "chat_template_info": info}
    sent = _in_process(
        monkeypatch, KEEPS, [*TOOL_TURNS[:2], PICTURED, *TOOL_TURNS[3:]], info = entry, **LOOP
    )
    assert len(sent["images"]) == 1
    assert [m["role"] for m in sent["messages"]] == ["user", "assistant", "tool", "user"]
    pictured = [_pictured(HISTORY[1], 8), *HISTORY[2:4], _pictured(HISTORY[4], 9)]
    sent = _in_process(monkeypatch, KEEPS, pictured, info = entry, **LOOP)
    assert len(sent["images"]) == 2
    assert [m["role"] for m in sent["messages"]] == ["user", "assistant", "user"]


@pytest.mark.parametrize(
    ("messages", "body", "expected"),
    [
        (
            HOSTED,
            {"tools": [TOOL], "tool_choice": "none"},
            ["one", "calling", "late", "two", "three"],
        ),
        (TOOL_TURNS, {}, ["one", "calling", "result", "late", "three"]),
    ],
)
def test_the_shipped_template_is_not_asked_without_a_catalogue(
    monkeypatch, messages, body, expected
):
    entry = {"chat_template_info": {"template": REFUSES}, "chat_template_override_requested": KEEPS}
    call = _in_process(monkeypatch, KEEPS, messages, info = entry, **body)
    assert _rendered(KEEPS, call) == expected


def test_the_hoisted_relay_prompt_keeps_a_shared_name():
    messages = [SPLIT[0], {**SPLIT[1], "name": "policy"}, SPLIT[2]]
    payload = SimpleNamespace(messages = [ChatMessage(**m) for m in messages])
    placed = inference_route._place_in_process_system_prompt(payload, messages, "late", None, False)
    assert placed == [messages[1], *_turns("user:one\n\ntwo")]


def test_a_clip_with_no_user_turn_keeps_the_late_system_turn():
    payload = SimpleNamespace(messages = [], audio_base64 = "A", extra_audio_base64 = None)
    marked = inference_route._mark_chat_audio(payload, _turns("assistant:two", "system:late"))
    assert marked == [SPLIT[1], {"role": "user", "content": [{"type": "audio"}]}]


@pytest.mark.parametrize(
    ("info", "expected"),
    [
        ({"template": KEEPS, "mapped_template": REFUSES}, HOISTED),
        ({"template": REFUSES, "mapped_template": KEEPS}, IN_PLACE),
        ({"template": KEEPS, "processor_template": REFUSES}, HOISTED),
        ({"template": KEEPS, "processor_template": PARTS}, IN_PLACE),
        ({"template": REFUSES, "override": WRITES_TOOLS}, IN_PLACE),
        ({"template": REFUSES, "override": READS_TOOLS}, IN_PLACE),
        ({"renderer_late_system": True}, IN_PLACE),
        ({"renderer_late_system": False}, HOISTED),
        ({"renderer_late_system": False, "override": KEEPS}, IN_PLACE),
        ({"renderer_late_system": True, "override": REFUSES}, HOISTED),
        ({}, HOISTED),
    ],
)
@pytest.mark.parametrize("is_mlx", [True, False])
def test_every_body_that_may_render_decides(monkeypatch, info, expected, is_mlx):
    entry = {"is_mlx": is_mlx, "chat_template_override_requested": info.get("override")}
    entry["chat_template_info"] = info
    for body in ({}, {"tools": [TOOL], "tool_choice": "none"}, {"tools": [TOOL]}):
        refuses = info.get("template") == REFUSES and info.get("override") != WRITES_TOOLS
        if refuses and body == {"tools": [TOOL]}:
            expected = HOISTED  # The shipped template serves tools the active one does not write.
        # A transformers model renders a text chat without its processor.
        expected = expected if is_mlx or "processor_template" not in info else IN_PLACE
        call = _in_process(monkeypatch, None, HISTORY, info = entry, **body)
        assert _rendered(KEEPS, call) == expected


@pytest.mark.parametrize("pictures", [1, 2])
@pytest.mark.parametrize(
    ("template", "expected"), [(PARTS, IN_PLACE), (REFUSES, HOISTED)], ids = ["keeps", "refuses"]
)
def test_a_vision_chat_places_a_late_system_turn(monkeypatch, template, expected, pictures):
    # The second picture belongs to the first user turn.
    messages, sizes = [*HISTORY], (8, 9)[:pictures]
    for at, size in zip((-1, 1), sizes):
        messages[at] = _pictured(messages[at], size)
    info = {"template": KEEPS, "processor_template": template, "accepts_multiple_images": True}
    entry = {"is_vision": True, "chat_template_info": {**info, "renders_image": True}}
    call = _in_process(monkeypatch, None, messages, info = entry)
    assert [i.width for i in call.get("images") or [call["image"]]] == [*sizes[::-1]]
    shown = ("three", "one")[:pictures]
    assert _rendered(PARTS, call) == ["<image>" * (turn in shown) + turn for turn in expected]


@pytest.mark.parametrize(
    ("template", "is_mlx", "messages", "expected"),
    [
        (KEEPS, True, HISTORY, IN_PLACE),
        (REFUSES, True, HISTORY, HOISTED),
        (KEEPS, False, HISTORY, IN_PLACE),
        # The transcription default would otherwise be put in front of the late turn.
        (KEEPS, False, HISTORY[1:], HOISTED[1:]),
        (KEEPS, False, _turns("system:") + HISTORY[1:], ["late", *HOISTED[1:]]),
        (REFUSES, True, SPLIT, ["late", "one\n\ntwo"]),
        # The backend drops the trailing reply, which this template needs before a system turn.
        (BEHIND_A_REPLY, True, HISTORY[:4], ["lead\n\nlate", "one"]),
        # On MLX it keeps a reply that is only reasoning, which this template refuses before a system turn.
        (AFTER_A_THOUGHT, True, THOUGHT, ["late", "one", "", "three"]),
        # It keeps every turn of a chat with tool history.
        (AFTER_TOOL, True, TOOL_TURNS, ["late", "one", "calling", "result", "three"]),
    ],
    ids = "keeps refuses transformers no_lead empty_lead split trailing thought after_tool".split(),
)
def test_an_audio_input_chat_places_a_late_system_turn(
    monkeypatch, template, is_mlx, messages, expected
):
    monkeypatch.setattr(inference_route, "_decode_audio_clips", lambda _clips: [[0.0]])
    info = {"template": template}
    entry = {"is_mlx": is_mlx, "has_audio_input": True, "chat_template_info": info}
    call = _in_process(monkeypatch, None, messages, info = entry, audio_base64 = "AAAA")
    if call.get("tools") is None:
        call["messages"] = alternating_turns(call["messages"], keep_reasoning = is_mlx)
    rendered = _rendered(KEEPS, call)
    assert rendered[-len(expected) :] == expected and "late" in "".join(rendered)


def test_a_python_renderer_hoists_a_chat_with_tool_turns(monkeypatch):
    info = {"chat_template_info": {"renderer_late_system": True}}
    call = _in_process(monkeypatch, None, TOOL_TURNS, info = info)
    assert _rendered(KEEPS, call) == ["late", "one", "calling", "result", "three"]


def test_a_managed_engine_still_hoists():
    payload = SimpleNamespace(messages = [ChatMessage(**m) for m in HISTORY], tools = None)
    turns, info = _turns("user:one", "user:three"), {"engine": "vllm"}
    placed = asyncio.run(inference_route._place_in_process_turns(payload, turns, info, False))
    assert placed == (None, turns, turns)


def _grouped(first):
    group = "{% for m in messages if TEST %}{{ m.content }}{% endfor %}"
    return group.replace("TEST", first) + group.replace("TEST", f"not ({first})")


def test_the_probe_covers_compaction_and_every_position():
    roles = ("user", "assistant", "system", "user")
    assert template_keeps_late_system_turns(KEEPS, roles)
    for template in (
        None,
        BEHIND_A_REPLY,  # compaction evicts the reply
        _grouped("m.role == 'system'"),
        # Writes only the newest system turn.
        "{% set at = namespace() %}{% for m in messages if m.role == 'system' %}{% set at.last = m %}{% endfor %}"
        + KEEPS.replace("%}", " if m.role != 'system' or m == at.last %}", 1),
        "{% if not add_generation_prompt %}" + KEEPS + "{% endif %}",
        RESUMING_DROPS,
        KEEPS.replace("{{ m.content }}", "{{ m.content * (1 + (m.role == 'system')) }}"),
    ):
        assert not template_keeps_late_system_turns(template, roles), template
    roles = ("user", "call", "tool", "system", "user")
    assert template_keeps_late_system_turns(KEEPS, roles)
    assert not template_keeps_late_system_turns(_grouped("m.role != 'tool'"), roles)
    # The call goes unwritten only right after the system turn.
    calls = "{% if m.tool_calls and (loop.first or loop.previtem.role != 'system') %}{{ m.tool_calls }}{% endif %}"
    calls = KEEPS.replace("{{ m.content }}", "{{ m.content }}" + calls)
    assert template_keeps_late_system_turns(calls, roles)
    assert not template_keeps_late_system_turns(calls, ("user", "system", "call", "tool", "user"))
    # Losing a tool result counts only when the system turn is what loses it.
    for writes, kept in (("m.role != 'tool'", True), ("loop.nextitem.role != 'system'", False)):
        writes = "{% if m.role != 'tool' or " + writes + " %}{{ m.content }}{% endif %}"
        template = KEEPS.replace("{{ m.content }}", writes)
        for order in (roles, ("user", "call", "tool", *roles[2:])):
            assert template_keeps_late_system_turns(template, order) is kept


def test_a_long_chat_is_rendered_whole_only_once():
    chat, late, agent = ("user", "assistant"), ("system", "user"), ("user", "call", "tool", "tool")
    # Every system turn stays: a template may write only the first few.
    repeated = late * 40 + chat * 90 + late + agent * 90
    assert without_repeated_exchanges(repeated) == late * 40 + chat * 2 + late + agent * 2
    assert without_repeated_exchanges((*agent, "tool")) == (*agent, "tool")
    rendered, body = [], compile_runtime_chat_template(KEEPS)

    def render(turns, generating):
        rendered.append((len(turns), generating))
        return body.render(messages = turns)

    assert keeps_late_system_turns(render, chat * 90 + late)
    assert [n for n, _ in rendered if n > 20] == [183]
    assert {generating for n, generating in rendered if n < 20} == {True, False}
    latest = KEEPS.replace("in messages", "in messages[:1] + messages[1:][-64:]")
    assert template_keeps_late_system_turns(latest, chat * 20 + late)
    assert not template_keeps_late_system_turns(latest, late + chat * 40)


@pytest.mark.parametrize("template", [KEEPS, DROPS, REFUSES, RESUMING_DROPS])
def test_a_python_renderer_reports_late_system_support(template):
    from core.inference.mlx_inference import _python_renderer_flags
    flags = _python_renderer_flags(_renderer(template))
    assert flags["renderer_late_system"] is (template == KEEPS)


def test_the_templateless_fallback_keeps_a_late_system_turn():
    from .test_chat_template_continuation import _templateless_backend
    prompt = _templateless_backend().format_chat_prompt(SPLIT, "lead")
    assert prompt == "System: lead\n\nlate\nUser: one\n\ntwo\nAssistant: "
