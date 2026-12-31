// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import type { NativePlan } from "../src/features/coding/plan-types.ts";
import type { QuestionAnswerForm } from "../src/features/coding/run-session.ts";
import type {
  CodingRow,
  NativeGoal,
  NativeUserRequest,
} from "../src/features/coding/run-types.ts";
import {
  type WorkspaceSources,
  chatStatus,
  composerDecision,
  composerPlaceholder,
  deriveWorkspace,
  dockStrips,
  endedChanges,
  filesBeingWritten,
  goalActions,
  panelTabId,
  toContextUsage,
  toGitSummary,
  toPlan,
  toTurnTiming,
} from "../src/features/coding/workspace-model.ts";
import { onBrowserClock } from "../src/features/coding/command-types.ts";
import { childAttempt, runState, todoList } from "./helpers/coding-fixtures.ts";

function workspace(sources: Partial<WorkspaceSources> = {}) {
  return deriveWorkspace({
    run: runState(),
    children: [],
    git: null,
    finishedUnread: false,
    ...sources,
  });
}

const shellApproval: NativeUserRequest = {
  id: "ur-1",
  approval: {
    tool: "shell",
    cwd: "/project",
    reason: "Run the tests",
    input: { command: "pytest -q" },
  },
  questions: [
    {
      id: "q-1",
      prompt: "Allow?",
      allow_multiple: false,
      options: [
        { label: "Approve", description: "" },
        { label: "Deny", description: "" },
      ],
    },
  ],
  source: { kind: "main" },
};
const target = (userRequest: string) => ({
  subscription: "s",
  user_request_id: userRequest,
});
const form = (
  question: NativeUserRequest,
  status: QuestionAnswerForm["status"] = "waiting",
): QuestionAnswerForm => ({
  target: target(question.id),
  question,
  answers: [],
  status,
  error: null,
});
const plan = (status: NativePlan["status"]): NativePlan => ({
  id: "plan-1",
  name: "Resume downloads",
  path: "/plans/p.md",
  markdown: "# Resume downloads",
  status,
  revision: "rev",
});
const goal = (overrides: Partial<NativeGoal>): NativeGoal => ({
  id: "goal-1",
  objective: "Make downloads resume",
  phase: "active",
  cause: "user",
  reason: null,
  review_gap: null,
  revision: 1,
  done_when: [],
  rounds: 3,
  max_rounds: null,
  alternative: null,
  accepted_alternatives: [],
  started_at: "2026-12-01T10:00:00Z",
  completion: null,
  ...overrides,
});

test("a chat needing the user outranks running work, and running outranks an unread finish", () => {
  const approval = { kind: "approval", from: "main", requestId: "u" } as const;
  assert.equal(
    chatStatus({ waits: [approval], running: true, finishedUnread: true }).kind,
    "waiting",
  );
  assert.equal(
    chatStatus({ waits: [], running: true, finishedUnread: true }).kind,
    "running",
  );
  assert.equal(
    chatStatus({ waits: [], running: false, finishedUnread: true }).kind,
    "done_unread",
  );
  assert.equal(
    chatStatus({ waits: [], running: false, finishedUnread: false }).kind,
    "idle",
  );
});

test("a running request shows a working pill with running agents and task progress", () => {
  const view = workspace({
    run: runState(
      {},
      {
        active_request: "r1",
        requests: [{ id: "r1", status: "running", submission_key: null }],
        todos: todoList([
          ["completed", "Find it"],
          ["in_progress", "Fix it"],
          ["pending", "Test it"],
        ]),
      },
    ),
    children: [
      childAttempt("a", {
        presentation: {
          agent_id: "a",
          attempt: 1,
          agent: "Explore",
          description: "Look around",
          status: "running",
        },
      }),
      childAttempt("b", { status: "completed" }),
    ],
    git: toGitSummary(
      {
        checkout: "/project",
        branch: "feat/x",
        head: "abc",
        base: null,
        base_branch: null,
        id: null,
        linked_worktree: false,
      },
      { total: 2, additions: 30, deletions: 4 },
    ),
  });
  assert.equal(view.status.kind, "running");
  assert.deepEqual(view.pill, {
    kind: "working",
    branch: {
      name: "feat/x",
      changedFiles: 2,
      additions: 30,
      deletions: 4,
    },
    runningAgents: 1,
    tasks: { done: 1, total: 3 },
  });
  assert.deepEqual(
    view.subagents.map((agent) => [agent.name, agent.status]),
    [
      ["Explore", "running"],
      ["Agent", "done"],
    ],
  );
});

test("a pending shell approval owns the composer and makes the chat wait on the main agent", () => {
  const view = workspace({
    run: runState(
      { answerForms: [form(shellApproval)] },
      {
        active_request: "r1",
        user_requests: [shellApproval],
        plan: plan("review_pending"),
      },
    ),
  });
  assert.equal(view.decision?.kind, "approval");
  if (view.decision?.kind === "approval") {
    assert.equal(view.decision.approval.kind, "command");
    assert.equal(
      view.decision.approval.kind === "command" &&
        view.decision.approval.command,
      "pytest -q",
    );
    assert.equal(
      view.decision.approval.effect,
      null,
      "effect is not on the wire",
    );
    assert.equal(view.decision.approval.outsideProject, null);
  }
  assert.deepEqual(view.status, {
    kind: "waiting",
    reasons: [
      { kind: "approval", from: "main", requestId: "ur-1" },
      { kind: "plan", from: "main" },
    ],
  });
  assert.equal(view.pill.kind, "waiting");
});

test("an answered approval leaves the composer empty rather than falling through to the plan", () => {
  const view = workspace({
    run: runState(
      { answerForms: [form(shellApproval, "accepted")] },
      {
        active_request: "r1",
        user_requests: [shellApproval],
        plan: plan("review_pending"),
      },
    ),
  });
  assert.equal(view.decision, null);
});

test("the prompt's placeholder follows a plan or a pending request before the goal", () => {
  const placeholder = (state: ReturnType<typeof runState>) =>
    composerPlaceholder(state, composerDecision(state));
  const running = goal({ cause: "started" });
  assert.equal(placeholder(runState()), "Do anything…");
  assert.equal(
    placeholder(runState({}, { goal: running })),
    "Steer the goal or queue a message…",
  );
  assert.equal(
    placeholder(runState({}, { goal: running, plan: plan("review_pending") })),
    "Or say what to change…",
  );
  assert.equal(
    placeholder(
      runState(
        { answerForms: [form(shellApproval)] },
        { active_request: "r1", goal: running, user_requests: [shellApproval] },
      ),
    ),
    "Do anything…",
    "an approval owns the input",
  );
  assert.equal(
    placeholder(
      runState(
        { answerForms: [form(shellApproval, "accepted")] },
        { active_request: "r1", goal: running, user_requests: [shellApproval] },
      ),
    ),
    "Do anything…",
    "a request still pending after its answer is not the goal's turn",
  );
});

test("a non-shell tool approval keeps its raw input", () => {
  const request: NativeUserRequest = {
    ...shellApproval,
    approval: {
      tool: "write",
      cwd: "/p",
      reason: "",
      input: { path: "a", text: "b" },
    },
  };
  const view = workspace({
    run: runState(
      { answerForms: [form(request)] },
      { active_request: "r1", user_requests: [request] },
    ),
  });
  assert.equal(
    view.decision?.kind === "approval" && view.decision.approval.kind,
    "tool",
  );
});

test("an open question asks in the composer before a plan decision", () => {
  const question: NativeUserRequest = {
    id: "ur-2",
    questions: [
      { id: "q", prompt: "Which?", allow_multiple: false, options: [] },
    ],
    source: { kind: "main" },
  };
  const view = workspace({
    run: runState(
      { answerForms: [form(question)] },
      {
        active_request: "r1",
        user_requests: [question],
        plan: plan("review_pending"),
      },
    ),
  });
  assert.equal(view.decision?.kind, "question");
  assert.equal(
    view.status.kind === "waiting" && view.status.reasons[0].kind,
    "question",
  );
});

const childApproval: NativeUserRequest = {
  ...shellApproval,
  id: "ur-child",
  source: { kind: "child", handle: "agent-a", attempt: 2 },
};

test("every pending request waits, oldest first, and the composer pages through them", () => {
  const question: NativeUserRequest = {
    id: "ur-q",
    questions: [{ id: "q", prompt: "Which?", allow_multiple: false, options: [] }],
    source: { kind: "main" },
  };
  const requests = [shellApproval, childApproval, question];
  const run = (shownRequest: string | null) =>
    runState(
      { answerForms: requests.map((item) => form(item)), shownRequest },
      { active_request: "r1", user_requests: requests },
    );
  const view = workspace({ run: run(null) });
  assert.deepEqual(
    view.status.kind === "waiting" && view.status.reasons,
    [
      { kind: "approval", from: "main", requestId: "ur-1" },
      {
        kind: "approval",
        from: { subagentId: '["agent-a",2]' },
        requestId: "ur-child",
      },
      { kind: "question", from: "main", requestId: "ur-q" },
    ],
  );
  assert.deepEqual(
    view.decision?.kind === "approval" && view.decision.queue,
    { index: 0, total: 3, previous: null, next: "ur-child" },
  );
  const paged = workspace({ run: run("ur-child") }).decision;
  assert.equal(paged?.kind === "approval" && paged.approval.id, "ur-child");
  assert.deepEqual(paged?.kind === "approval" && paged.approval.from, {
    subagentId: '["agent-a",2]',
  });
  assert.deepEqual(paged?.kind === "approval" && paged.queue, {
    index: 1,
    total: 3,
    previous: "ur-1",
    next: "ur-q",
  });
  const last = workspace({ run: run("ur-q") }).decision;
  assert.equal(last?.kind, "question");
  // A shown request that was answered falls back to the oldest still pending.
  const gone = workspace({ run: run("answered-elsewhere") }).decision;
  assert.equal(gone?.kind === "approval" && gone.approval.id, "ur-1");
});

test("a subagent with a pending request reads as waiting and needs the user", () => {
  const view = workspace({
    run: runState(
      { answerForms: [form(childApproval)] },
      { user_requests: [childApproval] },
    ),
    children: [
      childAttempt("agent-a", { attempt: 2, profile: "Test runner" }),
      childAttempt("agent-b", { profile: "Explore" }),
    ],
  });
  assert.deepEqual(
    view.subagents.map((agent) => [agent.name, agent.status]),
    [
      ["Test runner", "waiting"],
      ["Explore", "running"],
    ],
  );
  assert.equal(view.status.kind, "waiting");
  assert.equal(view.pill.kind, "waiting");
});

test("a plan awaiting review is a composer decision and a ready strip; a plan being built is a building strip", () => {
  // A plan saved by an earlier session reads as one awaiting review.
  for (const status of ["review_pending", "saved_stopped"] as const) {
    const run = runState({}, { plan: plan(status) });
    const view = workspace({ run });
    assert.equal(view.decision?.kind, "plan", status);
    assert.equal(view.plan?.status, "ready", status);
    assert.deepEqual(
      dockStrips(run).map((strip) => strip.kind === "plan" && strip.plan.status),
      ["ready"],
      status,
    );
  }
  for (const status of ["accepted", "implementing"] as const) {
    const run = runState({}, { plan: plan(status) });
    const view = workspace({ run });
    assert.equal(view.decision, null, status);
    assert.deepEqual(
      dockStrips(run).map((strip) => strip.kind === "plan" && strip.plan.status),
      ["building"],
      status,
    );
  }
  for (const status of ["completed", "abandoned"] as const)
    assert.deepEqual(dockStrips(runState({}, { plan: plan(status) })), []);
  const reading = runState({ viewingEarlier: true }, { plan: plan("implementing") });
  assert.deepEqual(dockStrips(reading), []);
});

const stagedPlan = (
  status: NativePlan["status"],
  markdown = "# Export\n## Delivery Plan\n### 1. Merge `export/merge.py`\n### 2. Convert\nIn `export/gguf.py`.\n### 3. Test\n",
): NativePlan => ({ ...plan(status), markdown, revision: `${status}:${markdown.length}` });
const planRow = (id: string, record: NativePlan): CodingRow => ({
  id,
  kind: "plan",
  text: "",
  plan: record,
});

test("the plan's version is the harness's number, and earlier loaded revisions count back from it", () => {
  const first = stagedPlan("review_pending", "# Export\n## Summary\nFirst.");
  const second = { ...stagedPlan("review_pending"), version: 3 };
  const rows: CodingRow[] = [
    { id: "u1", kind: "user", text: "Plan the export" },
    planRow("p1", first),
    { id: "u2", kind: "user", text: "Use the converter" },
    planRow("p2", stagedPlan("review_pending")),
  ];
  const view = workspace({ run: runState({ rows }, { plan: second }) });
  assert.equal(view.plan?.version, 3, "the harness counted a revision the loaded rows do not hold");
  assert.deepEqual(
    view.plan?.revisions.map(({ version, feedback }) => [version, feedback]),
    [
      [2, null],
      [3, "Use the converter"],
    ],
  );
  assert.deepEqual(
    view.plan?.steps?.map(({ title, file, status }) => [title, file, status]),
    [
      ["Merge `export/merge.py`", "export/merge.py", null],
      ["Convert", "export/gguf.py", null],
      ["Test", null, null],
    ],
  );
  const unsent = workspace({
    run: runState({ rows }, { plan: stagedPlan("review_pending") }),
  });
  assert.equal(unsent.plan?.version, null, "no number when the harness sends none");
  assert.deepEqual(unsent.plan?.revisions, []);
  const unloaded = workspace({ run: runState({}, { plan: second }) });
  assert.equal(unloaded.plan?.version, 3, "the number needs no loaded history");
  assert.deepEqual(unloaded.plan?.revisions, []);
  const noStages = workspace({ run: runState({}, { plan: plan("review_pending") }) });
  assert.equal(noStages.plan?.steps, null);
  assert.equal(noStages.plan?.progress, null);
});

test("while the plan is built, its steps tick off from the task list", () => {
  const building = stagedPlan("implementing");
  const rows = [
    planRow("p1", stagedPlan("review_pending")),
    planRow("p2", building),
  ];
  const view = workspace({
    run: runState(
      { rows },
      {
        plan: building,
        todos: todoList([
          ["completed", "Merge `export/merge.py`"],
          ["in_progress", "Convert", "Converting"],
          ["pending", "Test"],
        ]),
      },
    ),
  });
  assert.deepEqual(
    view.plan?.steps?.map((step) => step.status),
    ["done", "active", "pending"],
  );
  assert.deepEqual(view.plan?.progress, { total: 3, done: 1, active: 1, step: 2 });
  const other = workspace({
    run: runState(
      { rows: [planRow("p2", building)] },
      { plan: building, todos: todoList([["in_progress", "Something else"]]) },
    ),
  });
  assert.equal(other.plan?.progress, null);
  assert.deepEqual(
    other.plan?.steps?.map((step) => step.status),
    [null, null, null],
  );
});

test("a blocked goal waits on the user with its reason and no invented fix", () => {
  const run = runState(
    {},
    { goal: goal({ phase: "blocked", reason: "Needs a token" }) },
  );
  const view = workspace({ run });
  assert.deepEqual(view.pill, {
    kind: "goal_blocked",
    reason: "Needs a token",
    branch: null,
  });
  assert.equal(view.goal?.status, "blocked");
  if (view.goal?.status === "blocked") {
    assert.equal(view.goal.alternative, null);
    assert.deepEqual(view.goal.checks, [], "no criteria, no checks");
  }
  assert.equal(view.goal?.maxTurns, null);
  assert.deepEqual(
    dockStrips(run).map((strip) => strip.kind),
    ["goal"],
  );
});

test("a goal is verified only with the reviewer's checklist", () => {
  const verified = workspace({
    run: runState(
      {},
      {
        goal: goal({
          phase: "complete",
          completion: {
            checklist: [{ requirement: "Tests pass", evidence: "12 passed" }],
            limitations: null,
            completed_at: "2026-12-01T11:00:00Z",
          },
        }),
      },
    ),
  }).goal;
  assert.equal(verified?.status, "verified");
  if (verified?.status === "verified")
    assert.deepEqual(verified.checks, [
      { text: "Tests pass", status: "met", evidence: "12 passed" },
    ]);
  assert.equal(
    workspace({ run: runState({}, { goal: goal({ phase: "complete" }) }) }).goal
      ?.status,
    "unverified",
  );
  const restarted = workspace({
    run: runState({}, { goal: goal({ cause: "restart" }) }),
  }).goal;
  assert.equal(
    restarted?.status === "paused" && restarted.stop,
    "interrupted",
  );
  const cleared = workspace({
    run: runState({}, { goal: goal({ phase: "cleared" }) }),
  });
  assert.equal(cleared.goal, null);
});

test("goal actions list only what native admits right now", () => {
  const controls = {
    revision: "1",
    actions: [
      { action: "pause" as const, admitted: true, reason: null },
      { action: "clear" as const, admitted: false, reason: "busy" },
    ],
  };
  assert.deepEqual(goalActions(runState({}, { goal_controls: controls })), [
    "pause",
  ]);
  assert.deepEqual(
    goalActions(
      runState({ goalChanging: "pause" }, { goal_controls: controls }),
    ),
    [],
  );
  assert.deepEqual(
    goalActions(
      runState({ connection: "disconnected" }, { goal_controls: controls }),
    ),
    [],
  );
});

test("a turn that completed while watched shows finished; otherwise the chat is idle", () => {
  const requests = [
    { id: "r1", status: "completed" as const, submission_key: null },
  ];
  assert.equal(
    workspace({
      run: runState(
        { completion: { request_id: "r1", stop_reason: "end", error: null } },
        { requests },
      ),
    }).pill.kind,
    "finished",
  );
  assert.equal(
    workspace({ run: runState({}, { requests }) }).pill.kind,
    "idle",
  );
  assert.equal(
    workspace({ run: runState({}, { requests }), finishedUnread: true }).status
      .kind,
    "done_unread",
  );
});

test("subagents restored as running from history are not shown as running", () => {
  const view = workspace({
    children: [
      childAttempt("a", { historical: true }),
      childAttempt("b", { status: "deadline" }),
    ],
  });
  assert.deepEqual(
    view.subagents.map((agent) => agent.status),
    ["unknown", "failed"],
  );
  assert.equal(view.status.kind, "idle");
});

test("a subagent reads as read-only only when the harness says it cannot change the workspace", () => {
  const view = workspace({
    children: [
      childAttempt("a", { can_modify_workspace: false }),
      childAttempt("b", { can_modify_workspace: true }),
      childAttempt("c", { can_modify_workspace: null }),
      childAttempt("d"),
    ],
  });
  assert.deepEqual(
    view.subagents.map((agent) => agent.readOnly),
    [true, false, false, false],
  );
});

test("confirmed usage with a signed estimate or a stale reading stays approximate", () => {
  for (const [tail, stale] of [[-20, false], [10, false], [0, true], [0, false]] as const) {
    const usage = toContextUsage({
      stale, context_window: 1000,
      prompt_tokens: { used_prompt_tokens: 700, provider_confirmed: true, estimated_tail_tokens: tail, confirmed_prompt_tokens: 700 - tail },
    });
    assert.equal(usage?.estimated, stale || tail !== 0);
  }
});

test("unknown usage and line counts stay unknown, never zero", () => {
  assert.equal(toContextUsage(null), null);
  assert.equal(
    toContextUsage({
      stale: false,
      context_window: null,
      prompt_tokens: null,
      request_usage: null,
    } as never),
    null,
  );
  const usage = toContextUsage({
    stale: false,
    context_window: 1000,
    prompt_tokens: { used_prompt_tokens: 900, provider_confirmed: true },
  } as never);
  assert.deepEqual(usage, {
    used: 900,
    window: 1000,
    percent: 90,
    estimated: false,
    high: true,
  });
  const git = toGitSummary(
    {
      checkout: "/p",
      branch: null,
      head: "0123456789",
      base: null,
      base_branch: "main",
      id: "w",
      linked_worktree: true,
    },
    // Git leaves totals uncounted past 200 untracked files.
    { total: 240, additions: null, deletions: null },
  );
  assert.deepEqual(git, {
    branch: "01234567",
    changedFiles: 240,
    additions: null,
    deletions: null,
    baseBranch: "main",
    worktree: true,
  });
});

test("tasks are the harness's list: the active form while in progress, blockers kept", () => {
  assert.equal(workspace().todos, null, "no list until the model publishes one");
  const todos = todoList(
    [
      ["in_progress", "Write tests", "Writing tests"],
      ["pending", "Ship", "Shipping"],
    ],
    "Run the suite",
  );
  todos.items[1].blocked_by = [1];
  // Live state, so reading earlier history does not hide it.
  const view = workspace({
    run: runState({ viewingEarlier: true }, { todos }),
  });
  assert.deepEqual(view.todos, {
    items: [
      {
        number: 1,
        step: "Write tests",
        label: "Writing tests",
        status: "in_progress",
        blockedBy: [],
      },
      { number: 2, step: "Ship", label: "Ship", status: "pending", blockedBy: [1] },
    ],
    nextStep: "Run the suite",
  });
});

test("a file or agent opens in one tab; each New tab is its own", () => {
  assert.equal(
    panelTabId({ kind: "file", path: "a.ts", line: 4 }),
    panelTabId({ kind: "file", path: "a.ts", line: null }),
    "revealing a line reuses the file's tab",
  );
  assert.notEqual(
    panelTabId({ kind: "agent", child: { handle: "h", attempt: 1 } }),
    panelTabId({ kind: "agent", child: { handle: "h", attempt: 2 } }),
  );
  assert.notEqual(
    panelTabId({ kind: "new", id: "1" }),
    panelTabId({ kind: "new", id: "2" }),
  );
  assert.equal(
    panelTabId({ kind: "changes" }),
    panelTabId({ kind: "changes" }),
  );
});

test("a running request's start moves to the browser's clock; a finished one keeps only its duration", () => {
  const running = onBrowserClock(
    { usage: { execution: { started_at_ms: 1, duration_ms: null, elapsed_ms: 5_000 } } },
    100_000,
  );
  assert.deepEqual(running.usage?.execution, { started_at_ms: 95_000, duration_ms: null });
  const finished = onBrowserClock(
    { usage: { execution: { started_at_ms: 1, duration_ms: 9_000 } } },
    100_000,
  );
  assert.deepEqual(finished.usage?.execution, { started_at_ms: null, duration_ms: 9_000 });
  const unannotated = onBrowserClock(
    { usage: { execution: { started_at_ms: 1, duration_ms: null } } },
    100_000,
  );
  assert.equal(unannotated.usage?.execution?.started_at_ms, null, "never mixes the plugin's clock with the browser's");
});

test("output speed comes from the last response; a missing or zero-length one shows nothing", () => {
  assert.deepEqual(
    toTurnTiming({
      execution: { started_at_ms: 95_000, duration_ms: null },
      last_response: { output_tokens: 812, duration_ms: 9_400 },
    }),
    { startedAt: 95_000, durationMs: null, tokensPerSecond: (812 * 1000) / 9_400 },
  );
  assert.equal(toTurnTiming({ last_response: { output_tokens: 5, duration_ms: 0 } }).tokensPerSecond, null);
  assert.deepEqual(toTurnTiming(null), { startedAt: null, durationMs: null, tokensPerSecond: null });
  const finished = workspace({
    run: runState(
      { completion: { request_id: "r1", stop_reason: "end", error: null } },
      {
        requests: [{ id: "r1", status: "completed", submission_key: null }],
        usage: { execution: { started_at_ms: null, duration_ms: 552_000 } },
      },
    ),
  });
  assert.deepEqual(finished.pill, { kind: "finished", elapsedMs: 552_000, branch: null });
});

test("a plan handed to another chat to implement waits on no one and offers no decision here", () => {
  const plan = {
    id: "p", name: "Parser", path: "/p.md", markdown: "# Parser", revision: "r1",
    status: "saved_stopped" as const,
  };
  const saved = runState({}, { plan });
  assert.equal(composerDecision(saved)?.kind, "plan", "a plan saved here is still decided here");
  const handed = runState({}, { plan: { ...plan, implemented_in: "fresh" } });
  assert.equal(toPlan(handed)?.status, "elsewhere");
  assert.equal(composerDecision(handed), null);
  assert.deepEqual(dockStrips(handed), []);
  assert.equal(workspace({ run: handed }).status.kind, "idle");
});

test("the files being written are the running write and edit calls' target paths, and nothing else", () => {
  const tool = (id: string, status: string, target: string | null): CodingRow => ({
    id,
    kind: "tool",
    at: null,
    tool: {
      invocation_id: id,
      call_id: id,
      request_id: null,
      name: "write_file",
      title: "Writing file",
      status,
      output: "",
      clipped: false,
      quiet: false,
      row_group: null,
      target_path: target,
    },
  });
  assert.deepEqual(
    [
      ...filesBeingWritten([
        tool("a", "running", "hub/a.py"),
        tool("b", "running", "hub/b.py"),
        tool("c", "completed", "hub/c.py"),
        tool("d", "running", null),
        { id: "u", kind: "user", text: "hub/e.py" },
      ]),
    ],
    ["hub/a.py", "hub/b.py"],
  );
});

test("the checkout is read again after each write, edit or command ends, not after reads", () => {
  const ended = (id: string, display_kind: string, status: string): CodingRow => ({
    id,
    kind: "tool",
    at: null,
    tool: {
      invocation_id: id, call_id: id, request_id: null, name: id, title: id, status,
      output: "", clipped: false, quiet: false, row_group: null, display_kind,
    },
  });
  assert.equal(
    endedChanges([
      ended("edit", "file_change", "completed"),
      ended("test", "shell", "failed"),
      ended("write", "file_change", "running"),
      ended("read", "file_read", "completed"),
      { id: "u", kind: "user", text: "edit" },
    ]),
    2,
  );
});
