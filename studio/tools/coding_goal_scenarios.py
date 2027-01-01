# SPDX-License-Identifier: AGPL-3.0-only
"""Ticket-240 rendered lifecycle checks through authenticated production coding.

Provider replies are deterministic fixtures, including independent review replies;
native ownership, tools, lifecycle and persisted history are real, not UI mocks.
"""

from __future__ import annotations

import re

from coding_ui import expect_ready, open_saved, opened_id, prompt, type_command


def run_goal_scenarios(
    page, context, base, provider, first, report, scenario, snapshot, restart_server
):
    from playwright.sync_api import expect

    conversation = opened_id(page)
    headers = {
        "Authorization": "Bearer " + page.evaluate("localStorage.getItem('unsloth_auth_token')")
    }
    headers["X-Mimir-Runtime-Generation"] = str(
        context.request.get(base + "/api/coding/runtime", headers = headers).json()["generation"]
    )
    endpoint = base + f"/api/coding/conversations/{conversation}/goal"
    evidence = report.setdefault(
        "goals", {"kind": "deterministic-http-provider-real-native-goals", "actions": []}
    )
    strip = page.get_by_test_id("coding-goal")
    toggle = strip.get_by_role(
        "button", name = re.compile("^(Show goal checks and controls|Hide goal details)$")
    )
    card = page.get_by_role("region", name = "Goal", exact = True)
    labels = {"edit": "Edit goal", "pause": "Pause", "resume": "Resume", "clear": "Clear"}
    # The draft's objective field; it replaces the prompt while a goal is written.
    draft = page.get_by_role("textbox", name = re.compile("^(Goal|Edit goal)$"))

    def shows(status):
        expect(strip).to_have_attribute("data-goal-status", status, timeout = 60000)

    def open_card():
        if card.count() == 0:
            toggle.press("Enter")
        expect(card).to_be_visible()

    def native_state():
        # Obtain the atomic first item of a real native Session View, then release
        # only this inspection view. Never fetch a mutable snapshot or poll history.
        return page.evaluate(
            """async ({url, headers}) => {
          const abort = new AbortController();
          try {
            const response = await fetch(url, {headers, signal: abort.signal});
            if (!response.ok || !response.body) throw new Error('Native view unavailable');
            const reader = response.body.getReader(); const decoder = new TextDecoder(); let text = '';
            while (true) {
              const item = await reader.read(); if (item.done) throw new Error('Native view ended before capture');
              text += decoder.decode(item.value, {stream:true});
              const end = text.indexOf('\\n\\n');
              if (end < 0) continue;
              const data = text.slice(0,end).split('\\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\\n');
              if (!data) { text = text.slice(end+2); continue; }
              const frame = JSON.parse(data);
              if (frame.event?.type === 'start') return frame.event.state;
              throw new Error('Expected atomic native start capture');
            }
          } finally { abort.abort(); }
        }""",
            {"url": base + f"/api/coding/conversations/{conversation}/events", "headers": headers},
        )

    def expected_route(captured):
        return {key: captured["configuration"][key] for key in ("provider", "model")}

    def action(name, objective = None):
        # A held provider boundary is stable, but its durable native state item
        # may still be in flight. Act only once the displayed controls match that
        # actual captured boundary. This is synchronization, never command replay.
        captured = native_state()
        expect(strip).to_have_attribute(
            "data-goal-revision", captured["goal_controls"]["revision"], timeout = 60000
        )
        open_card()
        button = card.get_by_role("button", name = labels[name], exact = True)
        expect(button).to_be_visible(timeout = 60000)
        button.focus()
        if objective is not None:
            # Edit goal closes the card and opens the draft in the composer.
            button.press("Enter")
            expect(draft).to_be_focused()
            draft.fill(objective)
            button = page.get_by_role("button", name = "Save goal", exact = True)
        with page.expect_response(
            lambda response: response.url == endpoint and response.request.method == "POST",
            timeout = 60000,
        ) as pending:
            button.focus()
            button.press("Enter")
        ack = pending.value
        assert ack.ok, (name, ack.status, ack.text())
        expected = {"action": name, "revision": captured["goal_controls"]["revision"]}
        if name == "resume":
            expected["expected_route"] = expected_route(captured)
        elif name == "edit":
            goal = captured["goal"]
            expected["objective"] = objective
            if goal["done_when"]:
                expected["done_when"] = [item["text"] for item in goal["done_when"]]
            if goal["max_rounds"] is not None:
                expected["max_rounds"] = goal["max_rounds"]
        assert ack.request.post_data_json == expected, ack.request.post_data_json
        evidence["actions"].append(
            {
                "action": name,
                "conversation_id": conversation,
                "revision": ack.request.post_data_json["revision"],
                **ack.json(),
            }
        )
        if objective is not None:
            expect(draft).to_have_count(0, timeout = 60000)
            expect(prompt(page)).to_be_focused()

    def start_goal(
        objective,
        done_when = (),
        turns = None,
    ):
        # Without a goal there is no strip. Picking `/goal` from the command list
        # opens the draft: objective, one done-when check per line, a turn limit
        # (30 unless chosen), and Start goal, which sends the goal action itself.
        captured = native_state()
        expect_ready(page)
        type_command(page, "/goal").press("Enter")
        expect(draft).to_be_focused(timeout = 60000)
        expect(page.get_by_role("button", name = "Add context", exact = True)).to_have_count(0)
        draft.fill(objective)
        page.get_by_role("textbox", name = "Done when").fill("\n".join(done_when))
        limit = page.get_by_role("button", name = re.compile("^Turn limit: "))
        expect(limit).to_have_accessible_name("Turn limit: 30 turns max")
        if turns is not None:
            limit.press("Enter")
            page.get_by_role("menuitem", name = f"{turns} turns max", exact = True).press("Enter")
            expect(limit).to_have_accessible_name(f"Turn limit: {turns} turns max")
        start = page.get_by_role("button", name = "Start goal", exact = True)
        with page.expect_response(
            lambda response: response.url == endpoint and response.request.method == "POST",
            timeout = 60000,
        ) as pending:
            start.focus()
            start.press("Enter")
        ack = pending.value
        assert ack.ok, ("start", ack.status, ack.text())
        sent = ack.request.post_data_json
        assert sent == {
            "revision": captured["goal_controls"]["revision"],
            "action": "start",
            "objective": objective,
            **({"done_when": list(done_when)} if done_when else {}),
            "max_rounds": turns or 30,
            "expected_route": expected_route(captured),
        }, sent
        outcome = ack.json()
        assert outcome["request_id"], outcome
        evidence["actions"].append(
            {
                "action": "start",
                "conversation_id": conversation,
                "revision": sent["revision"],
                **outcome,
            }
        )
        expect(draft).to_have_count(0, timeout = 60000)
        expect(prompt(page)).to_be_focused()
        # The strip mounts with the goal, closed; open the card for its controls.
        expect(strip).to_be_visible(timeout = 60000)
        open_card()

    def idle():
        expect(page.get_by_role("button", name = "Stop", exact = True)).to_have_count(0, timeout = 60000)
        expect(page.get_by_role("button", name = "Stopping…", exact = True)).to_have_count(
            0, timeout = 60000
        )

    # No goal: the strip is not rendered at all.
    expect(strip).to_have_count(0)
    # Busy refusal is native, not an optimistic UI gate. Unrelated ordinary work
    # may not be converted into an autonomous goal. While it runs the composer
    # shows Stop instead of Send, so `/goal` cannot be sent; native is asked directly.
    composer = prompt(page)
    composer.fill("Unrelated native work held for goal admission check")
    composer.press("Enter")
    unrelated = provider.request()
    expect(page.get_by_test_id("coding-run-status")).to_have_text("Running", timeout = 60000)
    expect(page.get_by_role("button", name = "Start goal", exact = True)).to_have_count(0)
    busy_state = native_state()
    refused = context.request.post(
        endpoint,
        data = {
            "revision": busy_state["goal_controls"]["revision"],
            "action": "start",
            "objective": "Must not replace unrelated work",
            "expected_route": expected_route(busy_state),
        },
        headers = headers,
    )
    assert refused.status == 409
    unrelated.text("Unrelated native work settled.")
    idle()
    scenario(
        "A2-goal-unrelated-busy-refusal",
        "Native owner refused an authenticated API Start during unrelated request while the UI offered no goal start (Stop, not Send, while Running); no guard bypass or replacement of active work",
    )
    check = "goal-evidence.txt contains GOAL_NATIVE_EVIDENCE"
    start_goal("Verify goal-evidence.txt using native tools and independent review", [check], 50)
    provider_request = provider.request()
    state = native_state()
    assert state["goal"]["done_when"] == [{"text": check, "evidence": None}], state["goal"]
    assert state["goal"]["max_rounds"] == 50
    evidence["start_capture_goal"] = state["goal"]
    evidence["start_capture_controls"] = state["goal_controls"]
    shows("running")
    assert state["goal"]["phase"] == "active"
    original_goal_id = state["goal"]["id"]
    initial_revision = state["goal_controls"]["revision"]
    evidence["goal_id"] = original_goal_id
    snapshot(page, "goal-desktop-running")
    scenario(
        "A2-goal-start",
        "Keyboard `/goal` draft (objective, one done-when check, 50-turn limit, Start goal) accepted native goal/request identity; the strip rendered running from native view",
    )

    action("edit", "Verify edited goal-evidence.txt using native tools and independent review")
    open_card()
    expect(card.get_by_role("heading")).to_contain_text("edited", timeout = 60000)
    expect(card).to_contain_text(check)
    assert (
        native_state()["goal"]["done_when"][0]["text"] == check
    ), "An edit keeps the checks the draft showed"
    stale = context.request.post(
        endpoint, data = {"revision": initial_revision, "action": "clear"}, headers = headers
    )
    assert stale.status == 409, "Old goal revision must reject a stale control"
    assert native_state()["goal"]["id"] == original_goal_id
    scenario(
        "A7-goal-stale",
        "Native revision rejected old clear controls after goal edit; no replacement or replay",
    )
    provider_request.text(
        "A model claim of success at an ordinary turn end is not verified completion."
    )
    provider_request = provider.request()  # Native autonomous continuation, not Studio replay.
    shows("running")
    expect(page.get_by_role("button", name = "Stop", exact = True)).to_be_enabled()
    action("pause")
    shows("paused")
    provider_request.text("This canceled fixture reply must not continue the goal.")
    idle()
    shows("paused")
    snapshot(page, "goal-desktop-paused")
    scenario(
        "A2-goal-busy-edit-pause",
        "Goal-owned inference admitted native edit/pause while busy; pause canceled only its goal-owned root and awaited native settlement, Stop remained separately available; ordinary model success claim was not verified completion",
    )

    action("resume")
    provider_request = provider.request()
    shows("running")
    provider_request.tool(
        "goal-block",
        "update_goal",
        {
            "action": "blocked",
            "need": "Fixture external prerequisite: required project input is unavailable",
        },
    )
    # Native handle_tool_use ends paused/blocked work at the completed tool batch;
    # it deliberately makes no further provider call for a closing model claim.
    idle()
    shows("blocked")
    expect(strip).to_contain_text("required project input is unavailable")
    blocked = native_state()
    assert blocked["active_request"] is None
    assert blocked["goal"]["id"] == original_goal_id
    assert blocked["goal"]["phase"] == "blocked" and blocked["goal"]["completion"] is None
    assert any(
        item["id"] == evidence["actions"][-1]["request_id"] and item["status"] == "completed"
        for item in blocked["requests"]
    )
    provider.assert_no_request()
    snapshot(page, "goal-desktop-blocked")
    scenario(
        "A2-goal-blocked",
        "Native update_goal tool blocked continuation with actionable reason; no success inferred from tool acceptance",
    )

    # The native command executes once but its browser acknowledgment is lost.
    # Only transport is fault-injected; reconstruction still uses native views.
    uncertain_commands = []

    def lose_goal_ack(route):
        response = route.fetch()
        assert response.ok
        uncertain_commands.append(response.json())
        route.abort("connectionreset")

    page.route(endpoint, lose_goal_ack, times = 1)
    edited = "Edited after an unconfirmed native acknowledgment"
    open_card()
    card.get_by_role("button", name = "Edit goal", exact = True).click()
    draft.fill(edited)
    page.get_by_role("button", name = "Save goal", exact = True).click()
    expect(page.get_by_role("status").filter(has_text = "did not send it again")).to_be_visible(
        timeout = 60000
    )
    assert len(uncertain_commands) == 1
    provider.assert_no_request()
    # Escape leaves an edit draft and drops its copy.
    draft.press("Escape")
    expect(draft).to_have_count(0)
    expect(prompt(page)).to_be_focused()
    assert native_state()["goal"]["objective"] == edited
    # A blocked card leads with what the agent needs; a new edit draft starts from the reconciled terms.
    open_card()
    card.get_by_role("button", name = "Edit goal", exact = True).click()
    expect(draft).to_have_value(edited, timeout = 60000)
    snapshot(page, "goal-desktop-uncertain-reconciled")
    draft.press("Escape")
    expect(draft).to_have_count(0)
    scenario(
        "A7-goal-uncertain-action",
        "Lost acknowledgment of real native edit triggered fresh captured-view reconciliation without command replay; the draft said nothing was sent again, and the next edit draft started from the reconciled objective",
    )

    action("resume")
    request = provider.request()
    # The public native report uses active_form for in-progress items, not the
    # private structured step field. Exercise that actual presentation contract.
    request.tool(
        "goal-status",
        "update_status",
        {
            "items": [
                {
                    "step": "Create and verify GOAL_CHECKLIST_EVIDENCE",
                    "active_form": "Writing GOAL_CHECKLIST_EVIDENCE with native tools",
                    "status": "in_progress",
                },
                {
                    "step": "Independently review goal completion",
                    "active_form": "Reviewing evidence",
                    "status": "pending",
                },
            ]
        },
    )
    request = provider.request()
    assert "Status updated (2 items)" in request.tool_result("goal-status")
    assert "GOAL_CHECKLIST_EVIDENCE" in request.tool_result("goal-status")
    shows("running")
    snapshot(page, "goal-desktop-work-checklist")
    scenario(
        "A2-goal-checklist-updates", "Native update_status work checklist did not verify the goal"
    )
    request.tool(
        "goal-file",
        "write_file",
        {"path": "goal-evidence.txt", "content": "GOAL_NATIVE_EVIDENCE\n"},
    )
    request = provider.request()
    assert "goal-evidence.txt" in request.tool_result("goal-file")
    request.tool("goal-read", "read_file", {"paths": ["goal-evidence.txt"]})
    request = provider.request()
    assert "GOAL_NATIVE_EVIDENCE" in request.tool_result("goal-read")
    request.tool(
        "goal-finish",
        "finish_goal",
        {
            "checklist": [
                {
                    "requirement": "goal-evidence.txt contains GOAL_NATIVE_EVIDENCE",
                    "evidence": "Native write_file and read_file verified GOAL_NATIVE_EVIDENCE",
                }
            ],
            "limitations": "Deterministic provider fixture, not a live-model acceptance workload.",
        },
    )
    review = provider.request()
    review.text(
        '{"verdict":"gap","reason":"Repeat read_file to close GOAL_REVIEW_GAP before acceptance.","criteria":[{"met":false}]}'
    )
    request = provider.request()
    shows("running")
    snapshot(page, "goal-desktop-review-gap")
    request.tool("goal-review-read", "read_file", {"paths": ["goal-evidence.txt"]})
    request = provider.request()
    assert "GOAL_NATIVE_EVIDENCE" in request.tool_result("goal-review-read")
    request.tool(
        "goal-finish-accepted",
        "finish_goal",
        {
            "checklist": [
                {
                    "requirement": "goal-evidence.txt contains GOAL_NATIVE_EVIDENCE",
                    "evidence": "Native write_file and repeated read_file verified GOAL_NATIVE_EVIDENCE",
                }
            ],
            "limitations": "Deterministic provider fixture, not a live-model acceptance workload.",
        },
    )
    provider.request().text(
        '{"verdict":"accept","reason":"The native tool results verify the goal file requirement.","criteria":[{"met":true,"evidence":"read_file returned GOAL_NATIVE_EVIDENCE"}]}'
    )
    request = provider.request()
    request.text("Goal completed after independent verification.")
    idle()
    shows("verified")
    open_card()
    expect(card).to_contain_text("GOAL_NATIVE_EVIDENCE")
    assert (first / "goal-evidence.txt").read_text(encoding = "utf-8") == "GOAL_NATIVE_EVIDENCE\n"
    state = native_state()
    assert state["goal"]["completion"]["checklist"]
    assert state["goal"]["done_when"] == [
        {"text": check, "evidence": "read_file returned GOAL_NATIVE_EVIDENCE"}
    ], state["goal"]
    expect(card).to_contain_text("read_file returned GOAL_NATIVE_EVIDENCE")
    evidence["verified_completion"] = state["goal"]["completion"]
    snapshot(page, "goal-desktop-verified")
    scenario(
        "A2-goal-verified",
        "Native tools created/read the file; the separate reviewer first left the done-when check unmet, then met it with an evidence line the card shows; only the persisted verdict rendered verified (review/provider are deterministic fixtures)",
    )

    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    toggle.focus()
    toggle.press("Enter")
    expect(card).to_have_count(0)
    toggle.press("Enter")
    expect(card).to_be_visible()
    expect(toggle).to_be_focused()
    snapshot(page, "goal-narrow-verified-keyboard")
    scenario(
        "A10-goal-narrow-keyboard",
        "390x844 goal card keyboard toggles without lost focus or horizontal overflow; verified checklist is bounded/scrollable",
    )
    page.set_viewport_size({"width": 1440, "height": 1000})

    action("clear")
    expect(strip).to_have_count(0, timeout = 60000)
    start_goal("Reopen this interrupted goal only after explicit resume")
    provider.request()
    shows("running")
    before = native_state()["goal_controls"]["revision"]
    # Release only the browser's SSE view before the acceptance server restart.
    # Detaching must not cancel or release the held autonomous root. Then lose
    # the exact native owner abruptly, distinct from a clean quit/manual pause.
    page.goto(base + "/api/auth/status")
    detached = native_state()
    assert detached["active_request"] == evidence["actions"][-1]["request_id"]
    assert detached["goal"]["phase"] == "active"
    provider.assert_no_request()
    evidence["restart_path"] = (
        "view detached, then verified native owner killed and exited; no claim of awaited request cleanup"
    )
    restart_server(native_crash = True)
    # Deliberate reopening after actual native owner process loss/release, never replay.
    page.goto(base + "/code")
    reopened = open_saved(page, base, conversation, refresh = True, ready = False)
    shows("interrupted")
    idle()
    provider.assert_no_request()
    stale = context.request.post(
        endpoint,
        data = {"revision": before, "action": "resume", "expected_route": expected_route(detached)},
        headers = headers,
    )
    assert stale.status == 409, "Old owner incarnation must reject controls after reopening"
    headers["X-Mimir-Runtime-Generation"] = str(reopened.json()["runtime_generation"])
    open_card()
    snapshot(page, "goal-desktop-reopened-interrupted")
    scenario(
        "A7-goal-reopen",
        "Actual native owner loss and deliberate reopen retained goal as interrupted/paused, no auto-resume or provider replay; old owner controls rejected. Abrupt process exit is not awaited request cleanup.",
    )
    action("resume")
    provider.request().tool(
        "goal-pause-tool",
        "update_goal",
        {"action": "pause", "need": "Explicit continuation verified; pause for handoff"},
    )
    idle()
    shows("paused")
    paused = native_state()
    assert paused["active_request"] is None
    assert paused["goal"]["phase"] == "paused" and paused["goal"]["cause"] == "user_input"
    assert paused["goal"]["reason"] == "Explicit continuation verified; pause for handoff"
    assert paused["goal"]["completion"] is None
    assert any(
        item["id"] == evidence["actions"][-1]["request_id"] and item["status"] == "completed"
        for item in paused["requests"]
    )
    provider.assert_no_request()
    action("edit", "BOUNDED_GOAL_OBJECTIVE_" + "x" * 20000)
    open_card()
    expect(card).to_contain_text("Only the start of this goal is shown.", timeout = 60000)
    page.set_viewport_size({"width": 340, "height": 600})
    toggle.press("Tab")
    expect(card).to_be_focused()
    expect(page.get_by_role("textbox", name = "Code prompt")).to_be_in_viewport(ratio = 1)
    card.press("End")
    expect(card.get_by_role("button", name = "Edit goal", exact = True)).to_be_in_viewport()
    card.press("Escape")
    expect(toggle).to_be_focused()
    expect(card).to_have_count(0)
    open_card()
    page.set_viewport_size({"width": 1440, "height": 1000})
    card.get_by_role("button", name = "Edit goal", exact = True).click()
    expect(draft).to_have_value("")
    draft.press("Escape")
    expect(draft).to_have_count(0)
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    snapshot(page, "goal-narrow-clipped-objective")
    scenario(
        "A10-goal-bounded-display",
        "Native large goal was explicitly labeled clipped; edit did not reuse the displayed prefix as a full objective, and 390x844 layout remained bounded without horizontal overflow",
    )
    page.set_viewport_size({"width": 1440, "height": 1000})
    action("clear")
    expect(strip).to_have_count(0, timeout = 60000)
    provider.assert_no_request()
    evidence["status"] = "passed"
