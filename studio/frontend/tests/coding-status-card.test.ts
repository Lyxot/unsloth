// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import {
  type CommitAction,
  availableCommitActions,
} from "../src/features/coding/commit-actions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import * as approvalModule from "../src/features/coding/approval.ts";
import type { ChildAttempt } from "../src/features/coding/child-types.ts";
import type { CodingCommand } from "../src/features/coding/command-types.ts";
import type {
  CodingRun,
  CodingRunState,
} from "../src/features/coding/run-session.ts";
import type { NativeGoal, NativeState } from "../src/features/coding/run-types.ts";
import * as format from "../src/features/coding/format.ts";
import * as runSession from "../src/features/coding/run-session.ts";
import * as goalModule from "../src/features/coding/goal.ts";
import * as subagent from "../src/features/coding/subagent.ts";
import type * as BackgroundModule from "../src/features/coding/status-background.tsx";
import type * as StatusCardModule from "../src/features/coding/status-card.tsx";
import * as workspaceModel from "../src/features/coding/workspace-model.ts";
import { childAttempt, runState, todoList } from "./helpers/coding-fixtures.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";

const passthrough = ({ children }: { children?: React.ReactNode }) =>
  React.createElement(React.Fragment, null, children);
const tag =
  (name: string) =>
  ({ children, ...props }: Record<string, unknown>) =>
    React.createElement(name, props, children as React.ReactNode);

const opened: unknown[] = [];
let commitActions: readonly CommitAction[] = [];
const panelStub = {
  useCodingPanel: () => ({
    open: (target: unknown) => opened.push(target),
    commitActions,
  }),
};
const background = loadWithStubs<typeof BackgroundModule>(
  new URL("../src/features/coding/status-background.tsx", import.meta.url),
  {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@/lib/utils": { cn: (...names: unknown[]) => names.filter(Boolean).join(" ") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "./format": format,
    "./panel-controller": panelStub,
  },
);

const { StatusCardView } = loadWithStubs<typeof StatusCardModule>(
  new URL("../src/features/coding/status-card.tsx", import.meta.url),
  {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@/components/ui/hover-card": {
      HoverCard: passthrough,
      HoverCardTrigger: passthrough,
      HoverCardContent: passthrough,
    },
    "@/lib/utils": {
      cn: (...names: unknown[]) => names.filter(Boolean).join(" "),
    },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    zustand: { create: () => () => () => ({}) },
    "zustand/middleware": { persist: (store: unknown) => store },
    "./approval": approvalModule,
    // The menu as its items, each picking the action.
    "./commit-box": {
      CommitMenu: ({
        actions,
        onPick,
        children,
      }: {
        actions: CommitAction[];
        onPick: (action: CommitAction) => void;
        children: React.ReactNode;
      }) =>
        React.createElement(
          "div",
          null,
          children,
          actions.map((action) =>
            React.createElement(
              "button",
              { key: action.id, type: "button", "data-menu": action.id, onClick: () => onPick(action) },
              action.label,
            ),
          ),
        ),
    },
    "./format": format,
    "./goal": goalModule,
    "./panel-controller": panelStub,
    "./status-background": background,
    "./subagent": subagent,
    "./subagent-card": { useElapsed: (reported: number | null) => reported },
    "./ui": {
      DiffCount: ({
        added,
        removed,
      }: { added: number | null; removed: number | null }) =>
        `${added === null ? "" : `+${added}`} ${removed === null ? "" : `−${removed}`}`,
      PillButton: tag("button"),
      StatusIcon: ({ kind }: { kind: string }) =>
        React.createElement("i", { "data-icon": kind }),
    },
    "./workspace-model": workspaceModel,
    "./run-session": runSession,
  },
);


const git = (totals: workspaceModel.GitChangeTotals | null) =>
  workspaceModel.toGitSummary(
    {
      checkout: "/p",
      branch: "feat/x",
      head: "abc",
      base: "def",
      base_branch: "main",
      id: "x",
      linked_worktree: true,
    },
    totals,
  );

const executed: string[] = [];
const run = {
  executeCommand: async (name: string) => {
    executed.push(name);
  },
} as unknown as CodingRun;

function render(
  state: CodingRunState,
  options: {
    pinned?: boolean;
    children?: ChildAttempt[];
    totals?: workspaceModel.GitChangeTotals | null;
    /** False for a checkout without Git. */
    git?: false;
    background?: BackgroundModule.BackgroundView;
  } = {},
) {
  const view = workspaceModel.deriveWorkspace({
    run: state,
    children: options.children ?? [],
    git:
      options.git === false
        ? null
        : git(options.totals === undefined ? null : options.totals),
    finishedUnread: false,
  });
  return renderToStaticMarkup(
    React.createElement(StatusCardView, {
      view,
      state,
      run,
      pinned: options.pinned ?? true,
      onPinnedChange() {},
      background: options.background,
    }),
  ).replace(/<!-- -->/g, "");
}

const running: Partial<NativeState> = {
  active_request: "r1",
  requests: [{ id: "r1", status: "running", submission_key: null }],
};
const usage = (used: number) => ({
  usage: {
    stale: false,
    context_window: 1000,
    prompt_tokens: {
      used_prompt_tokens: used,
      confirmed_prompt_tokens: used,
      estimated_tail_tokens: 0,
      provider_confirmed: true,
    },
  },
});
const compress: CodingCommand = {
  name: "compress",
  aliases: ["compact"],
  description: "Compress context",
  argument: null,
  availability: "idle-only",
};

test("waiting on you names the request in the pill and lists every request in the card", () => {
  const state = runState(
    {},
    {
      ...running,
      user_requests: [
        {
          id: "ur-1",
          approval: {
            tool: "shell",
            cwd: "/p",
            reason: "Convert",
            input: { command: "python convert.py" },
          },
          questions: [],
          source: { kind: "main" },
        },
      ],
      plan: {
        id: "plan-1",
        name: "Export to GGUF",
        path: "/plans/p.md",
        markdown: "# Export",
        status: "review_pending",
        revision: "rev",
        clipped: false,
        action_disabled_reason: null,
      },
    },
  );
  const pill = render(state, { pinned: false });
  assert.match(pill, /Approve a command/);
  assert.match(pill, /\+1/);
  const card = render(state);
  assert.match(card, /2 requests/);
  assert.match(card, /Run a command.*python convert\.py.*Answer ↓/);
  assert.match(card, /Review the plan.*Export to GGUF.*next/);
  assert.doesNotMatch(
    card,
    /Allow|Deny|Approve</,
    "approvals are answered only in the composer",
  );
});

test("waiting on you lists every pending request with who asks, and marks the one shown", () => {
  const command = (id: string, line: string, source: NativeState["user_requests"][number]["source"]) => ({
    id,
    approval: { tool: "shell", cwd: "/p", reason: "", input: { command: line } },
    questions: [{ id: "approve_tool_execution", prompt: "Allow?", allow_multiple: false, options: [] }],
    source,
  });
  const requests = [
    command("main", "git status", { kind: "main" }),
    command("child", "pytest export", { kind: "child", handle: "runner", attempt: 1 }),
  ];
  const state = (shownRequest: string | null) =>
    runState(
      {
        shownRequest,
        answerForms: requests.map((question) => ({
          target: { subscription: "s", user_request_id: question.id },
          question,
          answers: [],
          status: "waiting" as const,
          error: null,
        })),
      },
      { ...running, user_requests: requests },
    );
  const children = [childAttempt("runner", { profile: "Test runner" })];
  const card = render(state(null), { children });
  assert.match(card, /2 requests/);
  assert.match(card, /Run a command.*git status.*Answer ↓.*Test runner · run a command.*pytest export.*next/);
  const paged = render(state("child"), { children });
  assert.match(paged, /git status.*next.*Test runner · run a command.*pytest export.*Answer ↓/);
});

test("a finished turn folds into summaries with Review and Commit", () => {
  const state = runState(
    { completion: { request_id: "r1", stop_reason: "end", error: null } },
    {
      requests: [{ id: "r1", status: "completed", submission_key: null }],
      todos: todoList([
        ["completed", "Find it"],
        ["completed", "Fix it"],
      ]),
    },
  );
  const done = (handle: string, tokens: number) =>
    childAttempt(handle, {
      status: "completed",
      presentation: {
        agent_id: handle,
        attempt: 1,
        agent: "Explore",
        description: "Look",
        status: "completed",
        tokens,
      },
    });
  commitActions = availableCommitActions({
    commit: true,
    push: true,
    pull_request: false,
    amend: false,
  });
  const html = render(state, {
    children: [done("a", 30_000), done("b", 11_000)],
    totals: { total: 6, additions: 184, deletions: 37 },
  });
  assert.match(html, /Turn finished/);
  assert.match(html, /Review 6 files/);
  // The Commit menu holds only what Git allows now.
  assert.deepEqual(
    [...html.matchAll(/data-menu="([^"]+)"/g)].map((match) => match[1]),
    ["commit", "commit_push"],
  );
  commitActions = [];
  assert.doesNotMatch(
    render(state, { totals: { total: 6, additions: 184, deletions: 37 } }),
    />Commit</,
    "no Commit when nothing can be committed",
  );
  assert.match(html, /2 of 2 tasks/);
  assert.match(html.replace(/<[^>]+>/g, ""), /2 agents finished.* · 41k tokens/);
  const stopped = childAttempt("c", {
    status: "stopped",
    presentation: { agent_id: "c", attempt: 1, agent: "Explore", description: "Look", status: "stopped" },
  });
  assert.match(
    render(state, { children: [done("a", 30_000), stopped] }).replace(/<[^>]+>/g, ""),
    /1 agent finished · 1 stopped/,
    "an agent the person stopped is not counted as finished",
  );
  assert.match(
    render(state, { pinned: false }),
    /Done</,
    "no duration is claimed without turn timing",
  );
  assert.ok(state.native);
  const timed = {
    ...state,
    native: {
      ...state.native,
      usage: { execution: { started_at_ms: null, duration_ms: 552_000 } },
    },
  };
  assert.match(render(timed, { pinned: false }), /Done · 9m</);
  assert.match(render(timed), /Turn finished.*9m 12s/);
});

test("the running card's footer shows output speed, else the turn's time so far", () => {
  const footer = (timing: NonNullable<NativeState["usage"]>) =>
    render(
      runState({}, { ...running, usage: { ...usage(500).usage, ...timing } }),
    );
  const started = Date.now() - 72_000;
  assert.match(
    footer({
      execution: { started_at_ms: started, duration_ms: null },
      last_response: { output_tokens: 812, duration_ms: 9400 },
    }),
    /Context .*50%.*86 tok\/s/,
  );
  assert.match(
    footer({
      execution: { started_at_ms: started, duration_ms: null },
      last_response: null,
    }),
    /Context .*50%.*1m 1[23]s/,
  );
  const unknown = footer({
    execution: { started_at_ms: null, duration_ms: null },
    last_response: { output_tokens: 10, duration_ms: 0 },
  });
  assert.doesNotMatch(unknown, /tok\/s|\d+s</);
});

test("Compact shows at high usage and only when the native command can run now", () => {
  const high = (
    overrides: Partial<CodingRunState>,
    native: Partial<NativeState> = {},
  ) => render(runState(overrides, { ...usage(900), ...native }));
  assert.match(
    high({ commands: [compress] }),
    /Context .*90%.*900 \/ 1k.*Compact/,
  );
  for (const phase of ["blocked", "paused"] as const) {
    const goal = {
      id: "g", revision: 2, objective: "Resume work", done_when: [], phase,
      cause: phase === "paused" ? "round_limit" : "blocked", reason: "Needs input",
      review_gap: null, rounds: 1, max_rounds: 1, started_at: "2026-12-01T10:00:00Z",
      completion: null, alternative: null, accepted_alternatives: [],
    };
    assert.match(high({ commands: [compress] }, { goal }), /Waiting on you[^]*Compact/);
  }
  assert.doesNotMatch(high({ commands: [] }), /Compact/);
  assert.doesNotMatch(
    high({ commands: [compress] }, running),
    /Compact/,
    "idle-only while a request runs",
  );
  assert.doesNotMatch(
    high({ commands: [compress], commandBusy: true }),
    /Compact/,
  );
  assert.doesNotMatch(
    render(runState({ commands: [compress] }, usage(500))),
    /Compact/,
  );
});

test("Compact offers recovery for the latest overflow even without token or Git data", () => {
  const completion = { request_id: "a", stop_reason: "context_overflow", error: "Too long" };
  const state = runState({ commands: [compress], completion }, {
    requests: [{ id: "a", status: "failed", submission_key: null }],
  });
  for (const pinned of [true, false]) {
    assert.match(render(state, { pinned, git: false }), />Compact</);
    assert.doesNotMatch(render({ ...state, completion: { ...completion, request_id: "old" } }, { pinned, git: false }), />Compact</);
    assert.doesNotMatch(render({ ...state, completion: { ...completion, stop_reason: "error" } }, { pinned, git: false }), />Compact</);
  }
  assert.match(render({ ...state, native: { ...state.native!, ...usage(500) } }), /50%.*Compact/);
});

test("Compact waits for admission, queued work and native confirmation", () => {
  const ready = runState({ commands: [compress] }, usage(900));
  const pending = { outcome: "submitted" as const, conversation_id: "a", operation_id: "o", request_id: "b" };
  for (const state of [
    { ...ready, storageError: "offline" },
    { ...ready, configuring: true },
    { ...ready, commandOutcome: pending },
    runState({ commands: [compress] }, { ...usage(900), action_disabled_reason: "busy" }),
    runState({ commands: [compress] }, { ...usage(900), requests: [{ id: "b", submission_key: null, status: "queued" }] }),
  ]) assert.doesNotMatch(render(state), />Compact</);
  assert.match(render({ ...ready, commandOutcome: pending, completion: { request_id: "b", stop_reason: "end_turn", error: null } }), />Compact</);
});

test("a finished turn keeps context use, with Compact when it runs high", () => {
  const finished = runState(
    {
      commands: [compress],
      completion: { request_id: "r1", stop_reason: "end", error: null },
    },
    {
      ...usage(900),
      requests: [{ id: "r1", status: "completed", submission_key: null }],
    },
  );
  assert.match(
    render(finished),
    /Turn finished.*Context .*90%.*900 \/ 1k.*Compact/,
  );
});

test("the workspace toggle stays available without repeating the header's context count", () => {
  const pill = render(runState({}, usage(500)), { pinned: false, git: false });
  assert.match(pill, /aria-label="Show workspace details"/);
  assert.match(pill, />Workspace</);
  assert.doesNotMatch(pill, /Context|50%/);
  assert.equal(pill.match(/<button/g)?.length, 1);
  assert.equal(
    render(runState(), { pinned: false, git: false }),
    "",
    "nothing to show, no pill",
  );
});

test("unknown counts stay hidden instead of reading as zero", () => {
  const html = render(runState({}, running), { totals: null });
  assert.doesNotMatch(html, /files|Context|tok\/s/);
  assert.match(html, /feat\/x/);
  assert.match(html, /worktree/);
  assert.match(
    render(runState(), {
      pinned: false,
      totals: { total: 0, additions: 0, deletions: 0 },
    }),
    /clean/,
  );
});

test("the expanded card lists tasks and agents with their state and live activity", () => {
  const html = render(
    runState(
      {},
      {
        ...running,
        todos: todoList([
          ["completed", "Find it"],
          ["in_progress", "Fix it", "Fixing it"],
          ["pending", "Test it"],
        ]),
      },
    ),
    {
      children: [
        childAttempt("a", {
          activity: "1 failure so far",
          presentation: {
            agent_id: "a",
            attempt: 1,
            agent: "Test runner",
            description: "Run the tests",
            status: "running",
            elapsed_ms: 72_000,
          },
        }),
        childAttempt("b", {
          status: "completed",
          activity: "All 12 passed",
          presentation: {
            agent_id: "b",
            attempt: 1,
            agent: "Explore",
            description: "Read the code",
            status: "completed",
          },
        }),
      ],
    },
  );
  assert.match(html, /1 of 3/);
  assert.match(
    html,
    /data-icon="done".*Find it.*data-icon="running".*Fixing it.*data-icon="idle".*Test it/,
  );
  assert.match(html, /1 running/);
  assert.match(html, /Test runner.*1 failure so far.*1m 12s/);
  assert.match(html, /Explore.*All 12 passed/, "a finished agent shows how it ended");
});

test("a goal the harness paused at its turn limit waits on the person and says why", () => {
  const goal = {
    id: "g1", revision: 2, objective: "Resume downloads", done_when: [], phase: "paused" as const,
    cause: "round_limit", reason: null, review_gap: null, rounds: 50, max_rounds: 50,
    started_at: "2026-12-01T10:00:00Z", completion: null, alternative: null, accepted_alternatives: [],
  };
  const pill = render(runState({}, { goal }), { pinned: false });
  assert.match(pill, /data-status="waiting"/);
  assert.match(pill, /Turn limit reached/);
  assert.match(render(runState({}, { goal }), { pinned: true }), /coding-status-request[^]*Turn limit reached/);
  assert.doesNotMatch(render(runState({}, { goal: { ...goal, cause: "user_paused" } }), { pinned: false }), /data-status="waiting"/);
});

test("a blocked goal's card lists the block and what the agent needs, as its pill does", () => {
  const goal = {
    id: "g1", revision: 2, objective: "Write the token prefix", done_when: [], phase: "blocked" as const,
    cause: "blocked", reason: "I need the TEXTKIT_API_TOKEN value.", review_gap: null, rounds: 1, max_rounds: 10,
    started_at: "2026-12-01T10:00:00Z", completion: null, alternative: null, accepted_alternatives: [],
  };
  assert.match(render(runState({}, { goal }), { pinned: false }), /Goal blocked[^]*TEXTKIT_API_TOKEN/);
  assert.match(
    render(runState({}, { goal }), { pinned: true }),
    /Waiting on you[^]*coding-status-request[^]*Goal blocked[^]*TEXTKIT_API_TOKEN/,
  );
});

const terminals = (stopping: string[] = []): BackgroundModule.BackgroundView => ({
  terminals: workspaceModel.toBackgroundTerminals(
    [
      { launch_id: "vite", command: "pnpm dev", status: "running", duration_ms: 5_000, url: "http://localhost:5173/" },
      { launch_id: "watch", command: "  \npnpm test --watch\necho done", status: "running", duration_ms: 72_000, url: null },
      { launch_id: "old", command: "make build", status: "completed", duration_ms: 9_000, url: null },
    ],
    Date.now(),
  ),
  stopping,
  onStop() {},
});

const finishedTurn = () =>
  runState(
    { completion: { request_id: "r1", stop_reason: "end", error: null } },
    { requests: [{ id: "r1", status: "completed", submission_key: null }] },
  );
const rowsOf = (html: string) =>
  html.match(/<li data-testid="coding-background-terminal".*?<\/li>/g) ?? [];

test("while the agent works, Background shows where each command serves and opens it, with no Stop", () => {
  const html = render(runState({}, running), { background: terminals() });
  assert.match(html, /<h3[^>]*>Background<\/h3>/);
  const rows = rowsOf(html);
  assert.equal(rows.length, 2, "a finished command leaves the section");
  assert.match(rows[0], /pnpm dev.*localhost:5173.*aria-label="Open localhost:5173 in the side panel browser"/);
  assert.match(rows[1], /pnpm test --watch<\/span>.*1m 12s/, "no address: how long it has run");
  assert.doesNotMatch(rows[1], /<button/);
  assert.doesNotMatch(html, /Stop pnpm/);
  assert.doesNotMatch(render(runState({}, running), { background: { ...terminals(), terminals: [] } }), /Background/);
});

test("a finished turn lists commands that outlived it as still running, each with Stop and no globe", () => {
  const html = render(finishedTurn(), { background: terminals() });
  assert.match(html, /Turn finished/);
  const rows = rowsOf(html);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /pnpm dev<\/span>.*still running.*aria-label="Stop pnpm dev"/);
  assert.match(rows[1], /pnpm test --watch<\/span>.*still running.*aria-label="Stop pnpm test --watch"/);
  assert.doesNotMatch(html, /side panel browser|localhost:5173|>Background</);
});

test("a finished turn with a verified goal says the reviewer accepted it and offers to show it", () => {
  const goal = (completion: NativeGoal["completion"]) =>
    render(
      runState(
        { completion: { request_id: "r1", stop_reason: "end", error: null } },
        {
          requests: [{ id: "r1", status: "completed", submission_key: null }],
          goal: {
            id: "g1", revision: 2, objective: "Resume downloads", done_when: [], phase: "complete",
            cause: "review_accepted", reason: null, review_gap: null, rounds: 3, max_rounds: null,
            started_at: "2026-12-01T10:00:00Z", completion, alternative: null, accepted_alternatives: [],
          },
        },
      ),
    );
  const verified = goal({ checklist: [{ requirement: "Tests pass", evidence: "12 passed" }], limitations: null, completed_at: "2026-12-01T10:09:12Z" });
  assert.match(verified, /<button[^>]*aria-label="Goal verified, reviewer accepted. Show the goal"[^>]*>.*Goal verified.* · reviewer accepted/);
  assert.doesNotMatch(goal(null), /Goal verified|reviewer accepted/, "no review verdict reached Studio");
});

test("a subagent's command names the subagent and can be stopped like the main agent's", () => {
  const view: BackgroundModule.BackgroundView = {
    terminals: workspaceModel.toBackgroundTerminals(
      [
        { launch_id: "main", command: "pnpm dev", status: "running", duration_ms: 5_000, url: null, agent: { kind: "main" } },
        { launch_id: "child", command: "pytest -f", status: "running", duration_ms: 5_000, url: null, agent: { kind: "child", handle: "runner", attempt: 1 } },
      ],
      Date.now(),
    ),
    stopping: [],
    onStop() {},
  };
  const children = [childAttempt("runner", { profile: "test-runner", status: "completed" })];
  const working = rowsOf(render(runState({}, running), { background: view, children }));
  assert.doesNotMatch(working[0] ?? "", /Test runner/, "the main agent's command names no one");
  assert.match(working[1] ?? "", /pytest -f<\/span>.*Test runner/);
  const finished = rowsOf(render(finishedTurn(), { background: view, children }));
  assert.match(finished[1] ?? "", /pytest -f<\/span>.*Test runner.*still running.*aria-label="Stop pytest -f"/);
});

test("a command being stopped says so in place of its Stop button", () => {
  const html = render(finishedTurn(), { background: terminals(["vite"]) });
  assert.match(html, /role="status".*?Stopping pnpm dev/);
  assert.doesNotMatch(html, /aria-label="Stop pnpm dev"/);
  assert.match(html, /aria-label="Stop pnpm test --watch"/);
});
