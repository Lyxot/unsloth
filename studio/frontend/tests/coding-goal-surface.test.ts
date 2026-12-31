// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import * as surfaceRegistry from "../src/lib/surface-registry.ts";
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import type * as GoalDraftModule from "../src/features/coding/goal-draft.tsx";
import * as goalModule from "../src/features/coding/goal.ts";
import {
  draftValues,
  goalButtons,
  goalChangeFromDraft,
  goalDraftKey,
  goalStatusLine,
  goalStripModel,
} from "../src/features/coding/goal.ts";
import {
  checkTimes,
  goalEventLine,
} from "../src/features/coding/goal-events.ts";
import type {
  CodingRow,
  GoalAction,
  NativeGoal,
  NativeGoalEvent,
} from "../src/features/coding/run-types.ts";
import {
  createTranscriptProjection,
  latestWindow,
  projectTranscript,
} from "../src/features/coding/transcript-model.ts";
import {
  type Goal,
  composerDecision,
  composerPlaceholder,
  dockStrips,
  toGoal,
} from "../src/features/coding/workspace-model.ts";
import { runState } from "./helpers/coding-fixtures.ts";
import { jsxRuntime as viewRuntime, open, react } from "./helpers/component-view.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";

const all: GoalAction[] = ["start", "edit", "pause", "resume", "clear"];
const localClock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

const native = (overrides: Partial<NativeGoal> = {}): NativeGoal => ({
  id: "g1",
  revision: 1,
  objective: "Make downloads resume",
  done_when: [],
  phase: "active",
  cause: "started",
  reason: null,
  review_gap: null,
  rounds: 3,
  max_rounds: 30,
  started_at: "2026-12-01T10:41:00Z",
  completion: null,
  alternative: null,
  accepted_alternatives: [],
  ...overrides,
});
const goal = (overrides: Partial<NativeGoal> = {}): Goal => {
  const value = toGoal(native(overrides));
  assert.ok(value);
  return value;
};
const criteria = [
  { text: "Partial file survives", evidence: "test_partial_kept passed" },
  { text: "Range request resumes", evidence: null },
  { text: "Suite passes", evidence: null },
];
const completion = {
  checklist: [{ requirement: "Tests pass", evidence: "12 passed" }],
  limitations: "Checked against the fixture.",
  completed_at: "2026-12-01T10:50:12Z",
};
const verified = goal({
  phase: "complete",
  cause: "review_accepted",
  rounds: 6,
  done_when: criteria.map((item) => ({ ...item, evidence: "seen" })),
  completion,
});
const blocked = goal({
  phase: "blocked",
  cause: "blocked",
  reason: "Needs an HF token",
  alternative: "Use the public mirror",
});

test("checks are met by review evidence, and the first unmet one is active only while the goal runs", () => {
  const statuses = (value: Goal) => value.checks.map((check) => check.status);
  assert.deepEqual(statuses(goal({ done_when: criteria })), [
    "met",
    "active",
    "pending",
  ]);
  assert.deepEqual(
    statuses(
      goal({ done_when: criteria, phase: "paused", cause: "user_paused" }),
    ),
    ["met", "pending", "pending"],
    "a paused goal works on nothing",
  );
  assert.deepEqual(
    verified.checks.map((check) => [check.text, check.evidence]),
    criteria.map((item) => [item.text, "seen"]),
    "a verified goal shows the reviewer's verdict per criterion",
  );
  assert.deepEqual(
    goal({ phase: "complete", completion }).checks,
    [{ text: "Tests pass", status: "met", evidence: "12 passed" }],
    "without criteria, the checklist the reviewer accepted",
  );
});

test("the strip names each phase and offers only its admitted button", () => {
  const running = goalStripModel(goal({ done_when: criteria }), all);
  assert.deepEqual(
    [running.label, running.body, running.count, running.action],
    ["Goal", "Make downloads resume", "1/3 · turn 3", "pause"],
  );
  assert.deepEqual(running.progress, { met: 1, total: 3 });
  assert.equal(
    goalStripModel(goal(), ["edit", "clear"]).action,
    null,
    "no Pause when pausing is not admitted",
  );
  const paused = goalStripModel(
    goal({ phase: "paused", cause: "user_paused" }),
    all,
  );
  assert.deepEqual([paused.label, paused.action], ["Goal paused", "resume"]);
  assert.equal(
    goalStripModel(goal({ phase: "paused", cause: "restart" }), all).label,
    "Goal interrupted",
  );
  const limit = goalStripModel(
    goal({ phase: "paused", cause: "round_limit" }),
    ["edit", "clear"],
  );
  assert.deepEqual(
    [limit.label, limit.action],
    ["Turn limit reached", null],
    "resume waits for an edit that raises the limit",
  );
  const stuck = goalStripModel(blocked, all);
  assert.deepEqual(
    [stuck.tone, stuck.label, stuck.body, stuck.action],
    ["amber", "Goal blocked", "Needs an HF token", "resume"],
  );
  const done = goalStripModel(verified, all);
  assert.deepEqual(
    [done.label, done.count, done.action],
    ["Goal verified", "6 turns", null],
  );
  assert.equal(
    goalStripModel(goal({ phase: "complete" }), all).label,
    "Goal ended",
    "complete without the reviewer's checklist is not verified",
  );
  assert.equal(
    goalStripModel(goal({ rounds: 0 }), all).count,
    null,
    "no turn count before the first turn",
  );
});

test("the card offers only the actions valid in each phase, never a disabled one", () => {
  assert.deepEqual(goalButtons(goal(), all, true), ["pause", "edit", "clear"]);
  assert.deepEqual(
    goalButtons(goal({ phase: "paused", cause: "user_paused" }), all, true),
    ["resume", "edit", "clear"],
  );
  assert.deepEqual(goalButtons(blocked, all, true), [
    "resume",
    "accept",
    "edit",
    "clear",
  ]);
  assert.deepEqual(
    goalButtons(goal({ phase: "blocked", reason: "Needs a token" }), all, true),
    ["resume", "edit", "clear"],
    "no accept button without an alternative",
  );
  assert.deepEqual(
    goalButtons(blocked, ["edit", "clear"], true),
    ["edit", "clear"],
    "accepting resumes, so it needs resume admitted",
  );
  assert.deepEqual(goalButtons(verified, all, true), [
    "review",
    "new",
    "clear",
  ]);
  assert.deepEqual(
    goalButtons(verified, ["clear"], false),
    ["clear"],
    "no Review without Git, no New goal when starting is refused",
  );
  assert.deepEqual(goalButtons(goal(), [], true), []);
});

test("the card's status line reads from the goal and the clock", () => {
  const started = Date.parse("2026-12-01T10:41:00Z");
  assert.deepEqual(goalStatusLine(goal(), started + 252_000), {
    label: "Running",
    tone: "ink",
    detail: ["turn 3 of 30", "4m 12s"],
  });
  assert.deepEqual(
    goalStatusLine(
      goal({ phase: "blocked", reason: "Needs a token", done_when: criteria }),
      started,
    ),
    { label: "Blocked", tone: "amber", detail: ["turn 3", "1 of 3 checks"] },
  );
  const done = goalStatusLine(verified, started);
  assert.deepEqual([done.label, done.tone], ["Verified", "green"]);
  assert.equal(
    done.detail[0],
    localClock.format(new Date(completion.completed_at)),
    "the finish time in the user's clock",
  );
  assert.deepEqual(done.detail.slice(1), ["6 turns", "9m 12s"]);
});

test("Start sends the objective, one check per line and the turn limit", () => {
  assert.deepEqual(
    goalChangeFromDraft("start", "rev", {
      objective: "  Ship it \n",
      doneWhen: "Tests pass\n\n  Docs updated  \n",
      maxTurns: 30,
    }),
    {
      revision: "rev",
      action: "start",
      objective: "Ship it",
      done_when: ["Tests pass", "Docs updated"],
      max_rounds: 30,
    },
  );
  assert.deepEqual(
    goalChangeFromDraft("edit", "rev", {
      objective: "Ship it",
      doneWhen: " ",
      maxTurns: null,
    }),
    { revision: "rev", action: "edit", objective: "Ship it" },
    "an edit omits what the user cleared",
  );
  assert.deepEqual(draftValues(null), {
    objective: "",
    doneWhen: "",
    maxTurns: 30,
  });
  assert.deepEqual(
    draftValues(goal({ done_when: criteria, max_rounds: null })),
    {
      objective: "Make downloads resume",
      doneWhen: "Partial file survives\nRange request resumes\nSuite passes",
      maxTurns: null,
    },
  );
  assert.equal(
    draftValues(goal({ display_clipped: true })).objective,
    "",
    "a clipped objective is never sent back as the whole goal",
  );
});

test("an open goal draft owns the composer after any request from the agent", () => {
  const opening = { action: "start" as const };
  assert.deepEqual(composerDecision(runState({ goalDraft: opening })), {
    kind: "goal_draft",
    action: "start",
    opening,
  });
  assert.equal(
    composerDecision(runState({ goalDraft: { action: "edit" } })),
    null,
    "nothing to edit without a goal",
  );
  assert.equal(
    composerDecision(
      runState({ goalDraft: { action: "edit" } }, { goal: native() }),
    )?.kind,
    "goal_draft",
  );
  const plan = runState(
    { goalDraft: { action: "start" } },
    {
      plan: {
        id: "p",
        revision: "r",
        name: "Plan",
        markdown: "",
        status: "review_pending",
      } as never,
    },
  );
  assert.equal(composerDecision(plan)?.kind, "plan");
});

test("a request that interrupts a goal draft leaves the draft's values as they were", () => {
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  const draft = loadWithStubs<typeof GoalDraftModule>(
    new URL("../src/features/coding/goal-draft.tsx", import.meta.url),
    {
      "@/lib/surface-registry": surfaceRegistry,
      react: {
        ...React,
        useSyncExternalStore: <T>(_subscribe: unknown, snapshot: () => T) =>
          snapshot(),
      },
      "react/jsx-runtime": jsxRuntime,
      "react-dom": { createPortal: (node: React.ReactNode) => node },
      "@/components/ui/dropdown-menu": {
        DropdownMenu: passthrough,
        DropdownMenuContent: passthrough,
        DropdownMenuItem: passthrough,
        DropdownMenuTrigger: passthrough,
      },
      "lucide-react": { ChevronDown: "svg", ShieldCheck: "svg", Target: "svg" },
      "./panel-prefs": { useCodingPanelPrefs: { getState: () => ({ goalTurnLimit: 50 }) } },
      "./goal": goalModule,
      "./workspace-model": { composerDecision: () => null },
    },
  );
  let opening: { action: "start" | "edit" } | null = null;
  const run = {
    draftGoal(action: "start" | "edit" | null) {
      opening = action && { action };
    },
  } as unknown as Parameters<typeof draft.openGoalDraft>[0];
  const shown = () =>
    renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(draft.goalDraftDecision.Component, {
          decision: { kind: "goal_draft", action: "start", opening },
          state: runState({ goalDraft: opening }),
          run,
          slots: { input: null, action: null },
          focusOnArrival: false,
          onReleaseFocus() {},
        } as never),
        React.createElement(draft.GoalDraftChips, { draftKey: run }),
      ),
    );
  draft.openGoalDraft(run, () => {}, {
    values: { objective: "Resume downloads", doneWhen: "", maxTurns: 10 },
    start: false,
  });
  assert.match(shown(), /Turn limit: 10 turns max/);
  // An approval took the composer and was answered: the same draft returns.
  assert.match(shown(), /Turn limit: 10 turns max/);
  draft.openGoalDraft(run, () => {});
  assert.match(shown(), /Turn limit: 50 turns max/, "a new draft uses the saved limit");
});

test("the goal strip shows for a goal, or while one is being started", () => {
  const kinds = (state: ReturnType<typeof runState>) =>
    dockStrips(state).map((strip) => strip.kind);
  assert.deepEqual(kinds(runState()), []);
  assert.deepEqual(kinds(runState({ goalNotice: "Refused" })), []);
  assert.deepEqual(kinds(runState({ goalChanging: "start" })), ["goal"]);
  assert.deepEqual(kinds(runState({}, { goal: native() })), ["goal"]);
  assert.deepEqual(
    kinds(runState({}, { goal: native({ phase: "cleared" }) })),
    [],
  );
});

test("each goal change reads as one line in its own words", () => {
  const event = (
    kind: NativeGoalEvent["kind"],
    overrides: Partial<NativeGoal> = {},
    newlyMet: number[] = [],
  ): NativeGoalEvent => ({
    kind,
    newly_met: newlyMet,
    goal: native(overrides),
  });
  const line = (value: NativeGoalEvent, before: NativeGoal | null = null) => {
    const { label, detail, icon } = goalEventLine(value, before, null);
    return [icon, label, detail];
  };
  assert.deepEqual(line(event("started", { done_when: criteria })), [
    "started",
    "Goal started",
    "3 checks, reviewer required",
  ]);
  assert.deepEqual(
    line(
      event("edited", {
        done_when: [
          ...criteria,
          { text: "a reviewer confirms", evidence: null },
        ],
      }),
      native({ done_when: criteria }),
    ),
    ["edited", "You edited the goal", 'added "a reviewer confirms"'],
  );
  assert.deepEqual(line(event("edited", { max_rounds: 50 }), native()), [
    "edited",
    "You edited the goal",
    "limit 50 turns",
  ]);
  assert.deepEqual(
    line(event("paused", { phase: "paused", cause: "user_paused", rounds: 2 })),
    ["paused", "You paused", "after turn 2"],
  );
  assert.deepEqual(
    line(
      event("paused", {
        phase: "paused",
        cause: "user_input",
        reason: "Which region?",
      }),
    ),
    ["paused", "Paused", "Which region?"],
    "a pause the agent asked for is not the user's",
  );
  assert.deepEqual(line(event("resumed")), ["resumed", "Resumed", null]);
  assert.deepEqual(line(event("criteria_met", { done_when: criteria }, [0])), [
    "met",
    "Check met",
    "Partial file survives",
  ]);
  assert.deepEqual(
    line(event("blocked", { phase: "blocked", reason: "Needs a token" })),
    ["blocked", "Goal blocked", "Needs a token"],
  );
  assert.deepEqual(
    line(
      event("alternative_accepted", {
        accepted_alternatives: ["Use the mirror"],
      }),
    ),
    ["accepted", "You accepted", "Use the mirror"],
  );
  assert.deepEqual(
    line(event("round_limit", { phase: "paused", cause: "round_limit" })),
    ["limit", "Turn limit reached", "30 turns"],
  );
  assert.deepEqual(line(event("verified", { rounds: 6 })), [
    "verified",
    "Goal verified",
    "6 turns",
  ]);
  assert.deepEqual(line(event("cleared")), [
    "cleared",
    "You cleared the goal",
    null,
  ]);
  const resumedAt = "2026-12-01T10:41:00.000Z";
  assert.equal(
    goalEventLine(event("resumed"), null, resumedAt).time,
    localClock.format(new Date(resumedAt)),
    "a saved change shows its row's time",
  );
  assert.equal(
    goalEventLine(event("resumed"), null, null).time,
    null,
    "a live change shows no time rather than now",
  );
});

test("a check shows when the saved review met it; a live or another goal's change shows no time", () => {
  const goal = native({ done_when: criteria });
  const row = (
    id: string,
    at: string | null,
    newlyMet: number[],
    of: NativeGoal = goal,
  ): CodingRow => ({
    id,
    kind: "goal",
    text: "",
    request_id: null,
    at,
    goal_event: { kind: "criteria_met", newly_met: newlyMet, goal: of },
  });
  const reviewedAt = "2026-12-01T10:46:00.000Z";
  const times = checkTimes(
    [
      row("g1", reviewedAt, [0]),
      row("g2", null, [1]),
      row("g3", "2026-12-01T10:50:00.000Z", [2], native({ id: "other", done_when: criteria })),
    ],
    goal.id,
  );
  assert.deepEqual([...times.keys()], [criteria[0].text]);
  assert.equal(times.get(criteria[0].text), localClock.format(new Date(reviewedAt)));
});

test("goal rows become goal lines, and the message that started the goal is marked", () => {
  const started = native({ objective: "Make downloads resume" });
  const goalRow = (
    id: string,
    kind: NativeGoalEvent["kind"],
    goal: NativeGoal,
  ): CodingRow => ({
    id,
    kind: "goal",
    text: "",
    request_id: null,
    at: "2026-12-01T10:41:00Z",
    goal_event: { kind, newly_met: [], goal },
  });
  const edited = native({ max_rounds: 50 });
  const rows: CodingRow[] = [
    goalRow("g1", "started", started),
    { id: "u1", kind: "user", text: "Make downloads resume", request_id: "r1" },
    { id: "u2", kind: "user", text: "Make downloads resume", request_id: "r2" },
    goalRow("g2", "edited", edited),
  ];
  const blocks = projectTranscript(rows, latestWindow());
  assert.deepEqual(
    blocks.map((block) => [
      block.kind,
      block.kind === "user" ? block.tag === "goal" : null,
    ]),
    [
      ["goal", null],
      ["user", true],
      ["user", false],
      ["goal", null],
    ],
  );
  const last = blocks.at(-1);
  assert.equal(last?.kind === "goal" && last.before, started);
  const reversed = projectTranscript([rows[1], rows[0]], latestWindow());
  assert.equal(
    reversed[0].kind === "user" && reversed[0].tag,
    "goal",
    "the start line may come after the message",
  );
  const projection = createTranscriptProjection();
  projection.project([rows[1]], latestWindow());
  const later = projection.project([rows[1], rows[0]], latestWindow());
  assert.equal(
    later[0].kind === "user" && later[0].tag,
    "goal",
    "a kept block picks up its mark",
  );
});

test("leaving the draft by keyboard keeps a new goal's typed objective as the prompt", () => {
  const typed = { objective: "Ship it", doneWhen: "Tests pass", maxTurns: 30 };
  const empty = { ...typed, objective: "" };
  const key = (name: string, emptyObjectiveStart = false, shift = false) => ({
    key: name,
    shift,
    emptyObjectiveStart,
  });
  assert.deepEqual(goalDraftKey(key("Escape"), "start", typed), {
    kind: "leave",
    restore: "Ship it",
  });
  assert.deepEqual(
    goalDraftKey(key("Escape"), "edit", typed),
    { kind: "leave", restore: null },
    "leaving an edit does not copy the goal into the prompt",
  );
  assert.deepEqual(goalDraftKey(key("Escape"), "start", empty), {
    kind: "leave",
    restore: null,
  });
  assert.deepEqual(goalDraftKey(key("Backspace", true), "start", empty), {
    kind: "leave",
    restore: null,
  });
  assert.equal(
    goalDraftKey(key("Backspace"), "start", typed),
    null,
    "Backspace in text only deletes",
  );
  assert.deepEqual(goalDraftKey(key("Enter"), "start", typed), {
    kind: "submit",
  });
  assert.equal(goalDraftKey(key("Enter", false, true), "start", typed), null);
});

test("the composer says what typing does while a goal runs or is blocked", () => {
  const controls = (admitted: GoalAction[]) => ({
    revision: "r",
    actions: all.map((action) => ({
      action,
      admitted: admitted.includes(action),
      reason: null,
    })),
  });
  assert.equal(
    composerPlaceholder(
      runState({}, { goal: native(), goal_controls: controls(["pause"]) }),
      null,
    ),
    "Steer the goal or queue a message…",
  );
  assert.equal(
    composerPlaceholder(
      runState(
        {},
        {
          goal: native({ phase: "blocked", reason: "Needs a token" }),
          goal_controls: controls(["resume"]),
        },
      ),
      null,
    ),
    "Tell the agent how to continue; sending resumes the goal…",
  );
  assert.equal(
    composerPlaceholder(
      runState(
        {},
        {
          goal: native({ phase: "blocked", reason: "Needs a token" }),
          goal_controls: controls([]),
        },
      ),
      null,
    ),
    "Do anything…",
    "no resume promise when resuming is refused",
  );
  assert.equal(composerPlaceholder(runState(), null), "Do anything…");
});

test("Start and Save keep focus while busy and only release it if the user stayed", async () => {
  const draft = loadWithStubs<{ goalDraftDecision: { Component: Parameters<typeof open>[0] } }>(
    new URL("../src/features/coding/goal-draft.tsx", import.meta.url),
    {
      "@/lib/surface-registry": { useSurfaceRef: () => null },
      react,
      "react/jsx-runtime": viewRuntime,
      "react-dom": { createPortal: (node: unknown) => node },
      "@/components/ui/dropdown-menu": {},
      "lucide-react": {},
      "./panel-prefs": { useCodingPanelPrefs: { getState: () => ({ goalTurnLimit: 50 }) } },
      "./goal": goalModule,
      "./workspace-model": { composerDecision },
    },
  );
  for (const action of ["start", "edit"] as const) {
    for (const moved of [false, true]) {
      const releases: string[] = [];
      const decision = { kind: "goal_draft", action, opening: {}, goal: goal() };
      const state = runState({}, {
        goal_controls: { revision: "r", actions: [{ action, admitted: true, reason: null }] },
      });
      const run = { changeGoal: () => { state.goalChanging = action; } };
      const form = open(draft.goalDraftDecision.Component, () => ({
        run, state, decision, slots: { input: {}, action: {} },
        onReleaseFocus: (id: string) => releases.push(id),
      }));
      await form.settle();
      const objective = form.find("textarea")[0].props;
      objective.onFocus();
      objective.onChange({ target: { value: "Make downloads resume" } });
      await form.settle();
      objective.onBlur();
      const button = form.find("button")[0].props;
      button.onFocus();
      button.onClick();
      await form.settle();
      const busy = form.find("button", { "aria-busy": true })[0];
      assert.ok(busy, "the focused action stays mounted while submitting");
      if (moved) busy.props.onBlur();
      form.close();
      assert.deepEqual(releases, moved ? [] : ["goal-draft"]);
    }
  }
});
