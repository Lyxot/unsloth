// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import * as surfaceRegistry from "../src/lib/surface-registry.ts";
import * as subagentModule from "../src/features/coding/subagent.ts";
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as ReactDOM from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import type * as ApprovalModule from "../src/features/coding/pending-approval.tsx";
import type * as QuestionCardModule from "../src/features/coding/question-card.tsx";
import * as approvalModule from "../src/features/coding/approval.ts";
import * as childTypes from "../src/features/coding/child-types.ts";
import * as workspaceModel from "../src/features/coding/workspace-model.ts";
import * as lucide from "lucide-react";
import * as questionFlow from "../src/features/coding/question-flow.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";
import { codingSendBlockedReason, createCodingRun } from "../src/features/coding/run-session.ts";
import { CodingHttpError } from "../src/features/coding/errors.ts";
import type {
  AnswerTarget,
  CodingRow,
  NativeAnswer,
  NativeState,
  RunApi,
} from "../src/features/coding/run-types.ts";
import { memorySubmissionStorage } from "./coding-storage-fixture.ts";

/** The question the composer asks, if it asks one. */
function questionForm(state: Parameters<typeof workspaceModel.composerDecision>[0]) {
  const decision = workspaceModel.composerDecision(state);
  return decision?.kind === "question" ? decision.form : null;
}
function currentTarget(run: ReturnType<typeof createCodingRun>): AnswerTarget {
  const target = run.getSnapshot().answerTargets[0];
  assert.ok(target, "A current native answer target must exist");
  return target;
}
const waiting = (id = "question"): NativeState => ({
  info: { id: "conversation", cwd: "/project" },
  configuration: {
    provider: "fixture",
    model: "model",
    reasoning: null,
    mode: "build",
  },
  running_configuration: null,
  active_request: "request",
  requests: [{ id: "request", status: "running", submission_key: "key" }],
  plan: null,
  action_disabled_reason: null,
  user_requests: [{
    id,
    source: { kind: "main" },
    questions: [
      {
        id: "choice",
        prompt: "Which option?",
        allow_multiple: false,
        options: [
          { label: "First", description: "Native first" },
          { label: "Second", description: "Native second" },
        ],
      },
    ],
  }],
});
const answers: NativeAnswer[] = [
  {
    question_id: "choice",
    selected_options: ["Second"],
    freeform_text: "Keep this draft",
  },
];
test("the next question can take focus from an answer in its turn only", () => {
  const rows: CodingRow[] = ["earlier", "request"].map((id) => ({
    id,
    kind: "user",
    answer: { request_id: id, user_request_id: `answer-${id}`, answers },
  }));
  const state = { native: waiting("followup"), rows };
  assert.equal(questionFlow.followsAnswer(state, "answer-request"), true);
  assert.equal(questionFlow.followsAnswer(state, "answer-earlier"), false);
  assert.equal(questionFlow.followsAnswer(state, "missing"), false);
  assert.equal(questionFlow.followsAnswer(state, null), false);
});

function harness() {
  let deliver!: (view: unknown) => Promise<void>;
  let failWatch!: (reason: unknown) => void;
  let generation = 0;
  let position = 0;
  let rows: CodingRow[] = [];
  let respond: RunApi["answer"] = async (id, target) => ({
    conversation_id: id,
    ...target,
    accepted: true,
  });
  const calls: { id: string; target: AnswerTarget; answers: NativeAnswer[] }[] =
    [];
  const api: RunApi = {
    async setMode() {
      throw new Error("Question answers must not change native mode");
    },
    async decidePlan() {
      throw new Error("Question answers must not decide a native plan");
    },
    async configure() {
      throw new Error("Question tests must not configure the conversation");
    },
    async checkOverlap() {
      return { cwd: "/project", conversations: [] };
    },
    async readChild() {
      return { child: null, outcome: null };
    },
    async answer(id, target, input) {
      calls.push({ id, target, answers: input });
      return await respond(id, target, input);
    },
    async submit(id, key) {
      return {
        conversation_id: id,
        request_id: "request",
        submission_key: key,
      };
    },
    async cancel(id, request) {
      return {
        conversation_id: id,
        request_id: request,
        cancel_requested: true,
      };
    },
    async readPublicEntry() {
      throw new Error("No referenced entry expected in this fixture.");
    },
    async readEntries(_id, cut) {
      return {
        cut,
        rows,
        older: false,
        newer: false,
        first_id: rows[0]?.id ?? null,
        last_id: rows.at(-1)?.id ?? null,
      };
    },
    async watch(_id, _signal, _connected, consume) {
      generation++;
      position = 0;
      deliver = consume;
      await new Promise<void>((_resolve, reject) => { failWatch = reject; });
    },
  };
  const run = createCodingRun("conversation", api, () => "key", {
    storage: () => memorySubmissionStorage(),
  });
  run.connect();
  const event = (event: unknown) =>
    deliver({
      subscription: `view-${generation}`,
      position: ++position,
      event,
    });
  const start = (state = waiting()) =>
    event({
      type: "start",
      state,
      root: {
        cut: { journal: "root", leaf: `cut-${generation}` },
        live_invocations: [],
      },
    });
  return {
    run,
    api,
    calls,
    event,
    start,
    failWatch: (reason: unknown) => failWatch(reason),
    setRows: (value: CodingRow[]) => {
      rows = value;
    },
    respond: (value: RunApi["answer"]) => {
      respond = value;
    },
  };
}

/** The real numbered option card, as the decisions render it. */
function optionCard() {
  return loadWithStubs<Record<string, unknown>>(
    new URL("../src/features/coding/ui/numbered-option-card.tsx", import.meta.url),
    {
      react: React,
      "react/jsx-runtime": jsxRuntime,
      "@/lib/utils": { cn: (...parts: unknown[]) => parts.filter(Boolean).join(" ") },
      "lucide-react": lucide,
    },
    { relativePassthrough: true },
  );
}

function loadQuestionCard() {
  const card = loadWithStubs<typeof QuestionCardModule>(
    new URL("../src/features/coding/question-card.tsx", import.meta.url),
    {
      "@/lib/surface-registry": surfaceRegistry,
      react: React,
      "react-dom": ReactDOM,
      "react/jsx-runtime": jsxRuntime,
      "@/components/ui/button": { Button: "button" },
      "lucide-react": lucide,
      "./question-flow": questionFlow,
      "./ui": optionCard(),
    },
  );
  /** The connected composer pieces, as the composer places them. */
  function Composer(props: Omit<Parameters<typeof card.useQuestionWizard>[0], "onReleaseFocus">) {
    const wizard = card.useQuestionWizard({ ...props, onReleaseFocus: () => {} });
    if (!wizard) return null;
    return React.createElement(React.Fragment, null,
      React.createElement(card.QuestionPrompt, { wizard }),
      React.createElement(card.QuestionAnswerInput, { wizard }),
      React.createElement(card.QuestionAnswerButton, { wizard }));
  }
  return { ...card, Composer };
}

test("rendered question controls and submission preserve long native IDs, labels and verbatim freeform", async () => {
  // Real React/HTML rendering; only the unrelated styled Button is substituted.
  const { Composer } = loadQuestionCard();
  const h = harness();
  const questionId = "q".repeat(4096);
  const label = "L".repeat(8192);
  const freeform = ` \n${"é".repeat(65537)}\r\n `;
  const input = [{ question_id: questionId, selected_options: [label], freeform_text: freeform }];
  try {
    await h.start({
      ...waiting(),
      user_requests: [{ id: "question", source: { kind: "main" }, questions: [{
        id: questionId, prompt: "Keep the full answer", allow_multiple: false,
        options: [{ label, description: "Native long option" }],
      }] }],
    });
    const target = currentTarget(h.run);
    h.run.editAnswer(target, input);
    const html = renderToStaticMarkup(React.createElement(Composer, {
      form: questionForm(h.run.getSnapshot()), run: h.run, live: true, focus: false,
    }));
    assert.doesNotMatch(html, /<form\b/, "the composer's own form is the only form");
    assert.equal(/\bmaxlength=/i.test(html), false, "the textarea must not impose an independent answer cap");
    assert.equal(html.includes(`>${label}<`), true, "the option shows its full native label");
    assert.equal(html.includes(freeform), true, "the rendered draft is not clipped or normalized");
    await h.run.answer(target);
    assert.deepEqual(h.calls, [{ id: "conversation", target, answers: input }]);
    assert.equal(h.run.getSnapshot().answerForms[0].status, "accepted");
  } finally {
    h.run.detach();
  }
});

test("same-owner view invalidation preserves rows and question draft but renews answer authority without replay", async () => {
  const h = harness();
  try {
    h.setRows([{ id: "saved", kind: "user", text: "Accepted prompt" }]);
    await h.start();
    const target = currentTarget(h.run);
    h.run.editAnswer(target, answers);
    const before = h.run.getSnapshot();
    const published: ReturnType<typeof h.run.getSnapshot>[] = [];
    h.run.subscribe(() => published.push(h.run.getSnapshot()));
    h.failWatch(Object.assign(new Error("View invalidated by compatible reopen"), { viewInvalidated: true }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.run.getSnapshot().connection, "loading");
    assert.deepEqual(h.run.getSnapshot().answerTargets, []);
    assert.deepEqual(h.run.getSnapshot().rows, before.rows);
    assert.deepEqual(h.run.getSnapshot().native, before.native);
    await h.run.answer(target);
    assert.equal(h.calls.length, 0, "old answer capability is not actionable during recapture");
    await h.start();
    const renewed = currentTarget(h.run);
    assert.notEqual(renewed.subscription, target.subscription);
    assert.equal(renewed.user_request_id, target.user_request_id);
    assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
    assert.ok(published.every((state) => !state.disconnected && !state.reopenRequired && state.error === null));
    await h.run.answer(target);
    assert.equal(h.calls.length, 0, "old controls cannot answer the renewed view");
    await h.run.answer(renewed); // Only explicit submission uses the fresh capability.
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].target, renewed);
  } finally {
    h.run.detach();
  }
});

for (const status of [409, 503]) {
  test(`answer loss evidence ${status} requires deliberate owner reopen without replaying the retained draft`, async () => {
    const h = harness();
    await h.start();
    const target = currentTarget(h.run);
    h.run.editAnswer(target, answers);
    h.respond(async () => { throw new CodingHttpError(status, "Runtime changed; deliberately reopen", true); });
    try {
      await h.run.answer(target);
      assert.equal(h.run.getSnapshot().reopenRequired, true);
      assert.equal(h.run.getSnapshot().connection, "disconnected");
      assert.deepEqual(h.run.getSnapshot().answerTargets, []);
      assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
      h.run.connect();
      await h.run.answer(target);
      assert.equal(h.calls.length, 1, "an answer cannot reach a replacement owner or replay itself");
      assert.equal(h.run.getSnapshot().connection, "disconnected");
    } finally {
      h.run.detach();
    }
  });

  test(`accepted native answer history does not hide owner-loss evidence ${status} from a late ACK`, async () => {
    const h = harness();
    await h.start();
    const target = currentTarget(h.run);
    h.run.editAnswer(target, answers);
    h.respond(async () => {
      h.setRows([{
        id: "accepted",
        kind: "user",
        answer: { request_id: "request", user_request_id: "question", answers },
      }]);
      await h.event({
        type: "checkpoint",
        cut: { journal: "root", leaf: "accepted-answer-cut" },
        live_invocations: [],
      });
      assert.equal(h.run.getSnapshot().answerForms[0].status, "accepted");
      throw new CodingHttpError(status, "Runtime changed; deliberately reopen", true);
    });
    try {
      await h.run.answer(target);
      assert.equal(h.run.getSnapshot().reopenRequired, true);
      assert.equal(h.run.getSnapshot().connection, "disconnected");
      assert.deepEqual(h.run.getSnapshot().answerTargets, []);
      assert.equal(h.run.getSnapshot().answerForms[0].status, "accepted");
      assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
      assert.equal(h.run.getSnapshot().rows[0].id, "accepted");
      h.run.connect();
      await h.run.answer(target);
      assert.equal(h.calls.length, 1);
    } finally {
      h.run.detach();
    }
  });
}
test("mode selection preserves the current question draft without deciding its plan or replaying answers", async () => {
  const h = harness();
  const plan = {
    id: "plan-exact",
    revision: "revision-exact",
    name: "Native proposal",
    path: "/project/plan.md",
    markdown: "# Native proposal",
    status: "review_pending" as const,
  };
  const state = { ...waiting(), plan };
  const modes: string[] = [];
  const decisions: string[] = [];
  h.api.setMode = async (id, mode) => {
    modes.push(mode);
    return { conversation_id: id, mode };
  };
  h.api.decidePlan = async (id, selected, decision) => {
    decisions.push(decision);
    return {
      conversation_id: id,
      plan_id: selected.id,
      decision,
      request_id: null,
    };
  };
  await h.start(state);
  const stale = currentTarget(h.run);
  h.run.editAnswer(stale, answers);
  await h.run.decidePlan(plan, "implement");
  assert.deepEqual(
    decisions,
    [],
    "Pending native questions block plan decisions",
  );
  assert.match(h.run.getSnapshot().planControlError ?? "", /question/);
  await h.run.setMode("plan");
  assert.deepEqual(modes, ["plan"]);
  assert.equal(
    h.run.getSnapshot().native?.configuration.mode,
    "build",
    "No optimistic mode change",
  );
  assert.deepEqual(
    h.run.getSnapshot().answerTargets,
    [stale],
    "A mode-only command keeps the ordered view; question controls stay live",
  );
  assert.equal(h.run.getSnapshot().planControl?.kind, "mode");
  assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
  // Any later fresh capture (here an explicit reconnect) does replace them.
  h.run.connect();
  state.configuration.mode = "plan";
  await h.start(state);
  const fresh = currentTarget(h.run);
  assert.notEqual(fresh.subscription, stale.subscription);
  await h.run.answer(stale);
  assert.deepEqual(h.calls, []);
  await h.run.answer(fresh);
  assert.deepEqual(h.calls, [{ id: "conversation", target: fresh, answers }]);
  assert.deepEqual(h.run.getSnapshot().native?.plan, plan);
  assert.deepEqual(
    h.run.getSnapshot().rows,
    [],
    "No optimistic answer or implementation row",
  );
  assert.deepEqual(decisions, []);
  h.run.detach();
});

test("native controls and exact conversation/view/request/question answers; no optimistic transcript", async () => {
  const h = harness();
  await h.start();
  const target = currentTarget(h.run);
  assert.deepEqual(
    h.run.getSnapshot().answerForms[0].question,
    waiting().user_requests[0],
  );
  h.run.editAnswer(target, answers);
  let resolve!: (result: Awaited<ReturnType<RunApi["answer"]>>) => void;
  h.respond(
    async () =>
      await new Promise((done) => {
        resolve = done;
      }),
  );
  const submission = h.run.answer(target);
  assert.equal(h.run.getSnapshot().answerForms[0].status, "submitting");
  assert.deepEqual(h.run.getSnapshot().rows, []);
  await h.run.answer(target);
  assert.deepEqual(h.calls, [{ id: "conversation", target, answers }]);
  resolve({ conversation_id: "conversation", ...target, accepted: true });
  await submission;
  assert.equal(h.run.getSnapshot().answerForms[0].status, "accepted");
  assert.deepEqual(
    h.run.getSnapshot().rows,
    [],
    "only native public history creates accepted transcript rows",
  );
  await h.run.answer(target);
  assert.equal(h.calls.length, 1);
  h.run.detach();
});

test("reconnect rejects old controls but retains draft for explicit action against a new live view", async () => {
  const h = harness();
  await h.start();
  const stale = currentTarget(h.run);
  h.run.editAnswer(stale, answers);
  h.run.connect();
  await h.run.answer(stale);
  await h.start();
  await h.run.answer(stale);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
  const fresh = currentTarget(h.run);
  assert.notEqual(fresh.subscription, stale.subscription);
  await h.run.answer(fresh);
  assert.equal(h.calls.length, 1);
  h.run.detach();
});

test("replacement and Stop invalidate stale answers without modifying the replacement", async () => {
  const h = harness();
  await h.start();
  const stale = currentTarget(h.run);
  h.run.editAnswer(stale, answers);
  await h.event({ type: "state", state: waiting("replacement") });
  await h.run.answer(stale);
  h.run.editAnswer(stale, []);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
  assert.equal(h.run.getSnapshot().answerForms[0].status, "inactive");
  assert.equal(
    h.run.getSnapshot().answerTargets[0]?.user_request_id,
    "replacement",
  );
  const replacement = currentTarget(h.run);
  await h.run.stop();
  await h.run.answer(replacement);
  assert.equal(h.calls.length, 0);
  assert.equal(h.run.getSnapshot().stopping, "request");
  await h.event({
    type: "completed",
    request_id: "request",
    stop_reason: "cancelled",
    error: null,
  });
  await h.event({
    type: "state",
    state: {
      ...waiting(),
      active_request: null,
      user_requests: [],
      requests: [{ id: "request", status: "cancelled", submission_key: "key" }],
    },
  });
  assert.deepEqual(h.run.getSnapshot().answerTargets, []);
  await h.run.answer(replacement);
  assert.equal(h.calls.length, 0);
  h.run.detach();
});

test("lost ACK reconciles against accepted public history and never replays", async () => {
  const h = harness();
  await h.start();
  const target = currentTarget(h.run);
  h.run.editAnswer(target, answers);
  h.respond(async () => {
    throw new Error("Lost acknowledgement");
  });
  await h.run.answer(target);
  assert.equal(h.run.getSnapshot().answerForms[0].status, "uncertain");
  assert.deepEqual(h.run.getSnapshot().answerTargets, []);
  h.setRows([
    {
      id: "accepted",
      kind: "user",
      text: "Second; Keep this draft",
      answer: { request_id: "request", user_request_id: "question", answers },
    },
  ]);
  await h.start({
    ...waiting(),
    user_requests: [],
  });
  assert.equal(h.run.getSnapshot().answerForms[0].status, "accepted");
  assert.equal(h.run.getSnapshot().rows[0].historical, true);
  assert.equal(h.calls.length, 1);
  await h.run.answer(target);
  assert.equal(h.calls.length, 1);
  h.run.detach();
});

test("another live view's accepted answer replaces an unsubmitted local draft with native values", async () => {
  const h = harness();
  await h.start();
  h.run.editAnswer(currentTarget(h.run), answers);
  const nativeAnswers = [
    {
      question_id: "choice",
      selected_options: ["First"],
      freeform_text: "Actual accepted answer from another view",
    },
  ];
  h.setRows([
    {
      id: "native-accepted",
      kind: "user",
      answer: {
        request_id: "request",
        user_request_id: "question",
        answers: nativeAnswers,
      },
    },
  ]);
  h.run.connect();
  await h.start({
    ...waiting(),
    user_requests: [],
  });
  assert.equal(h.run.getSnapshot().answerForms[0].status, "accepted");
  assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, nativeAnswers);
  assert.equal(h.calls.length, 0);
  h.run.detach();
});

test("failed delivery retains actionable draft only after fresh native waiting evidence", async () => {
  const h = harness();
  await h.start();
  const target = currentTarget(h.run);
  h.run.editAnswer(target, answers);
  h.respond(async () => {
    throw new Error("Transport failure before delivery");
  });
  await h.run.answer(target);
  await h.run.answer(target);
  assert.equal(h.calls.length, 1);
  await h.start();
  const form = h.run.getSnapshot().answerForms[0];
  assert.equal(form.status, "error");
  assert.match(form.error ?? "", /still waiting.*send it again/);
  assert.deepEqual(form.answers, answers);
  assert.equal(h.calls.length, 1);
  h.respond(async (id, fresh) => ({
    conversation_id: id,
    ...fresh,
    accepted: true,
  }));
  await h.run.answer(currentTarget(h.run));
  assert.equal(h.calls.length, 2);
  assert.notEqual(
    h.calls[0].target.subscription,
    h.calls[1].target.subscription,
  );
  h.run.detach();
});

test("pending capture reconciles uncertain answers only after its history arrives", async () => {
  for (const stillWaiting of [true, false]) {
    const h = harness();
    await h.start();
    const target = currentTarget(h.run);
    h.run.editAnswer(target, answers);
    h.respond(async () => {
      throw new Error("Lost ACK");
    });
    await h.run.answer(target);
    let release!: () => void;
    const history = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = h.api.readEntries;
    h.api.readEntries = async (...args) => {
      await history;
      return read(...args);
    };
    const capture = h.start(
      stillWaiting
        ? waiting()
        : { ...waiting(), user_requests: [] },
    );
    assert.equal(h.run.getSnapshot().connection, "loading");
    assert.equal(h.run.getSnapshot().answerForms[0].status, "uncertain");
    await h.run.answer(target);
    assert.equal(h.calls.length, 1);
    release();
    await capture;
    assert.equal(
      h.run.getSnapshot().answerForms[0].status,
      stillWaiting ? "error" : "inactive",
    );
    assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
    assert.equal(h.calls.length, 1);
    h.run.detach();
  }
});

test("completion disables stale question before the clearing state event", async () => {
  const h = harness();
  await h.start();
  const target = currentTarget(h.run);
  await h.run.stop();
  await h.event({
    type: "completed",
    request_id: "request",
    stop_reason: "cancelled",
    error: null,
  });
  assert.deepEqual(h.run.getSnapshot().answerTargets, []);
  await h.run.answer(target);
  assert.equal(h.calls.length, 0);
  h.run.detach();
});

test("failed Stop preserves an exact still-live question draft through intervening state", async () => {
  const h = harness();
  await h.start();
  const target = currentTarget(h.run);
  h.run.editAnswer(target, answers);
  let reject!: (reason: Error) => void;
  h.api.cancel = async () =>
    await new Promise((_resolve, fail) => {
      reject = fail;
    });
  const stopping = h.run.stop();
  await h.event({ type: "state", state: waiting() });
  reject(new Error("Stop delivery failed"));
  await stopping;
  await h.start();
  assert.equal(h.run.getSnapshot().stopping, null);
  assert.notEqual(h.run.getSnapshot().answerForms[0].status, "inactive");
  assert.deepEqual(h.run.getSnapshot().answerForms[0].answers, answers);
  await h.run.answer(currentTarget(h.run));
  assert.equal(h.calls.length, 1);
  h.run.detach();
});

test("wrong ACK identity and late replies after reconnect are not acceptance", async () => {
  const h = harness();
  await h.start();
  let resolve!: (result: Awaited<ReturnType<RunApi["answer"]>>) => void;
  const target = currentTarget(h.run);
  h.respond(async (id, target) => ({
    conversation_id: id,
    ...target,
    user_request_id: "wrong",
    accepted: true,
  }));
  await h.run.answer(target);
  assert.equal(h.run.getSnapshot().answerForms[0].status, "uncertain");
  await h.start();
  const fresh = currentTarget(h.run);
  h.respond(
    async () =>
      await new Promise((done) => {
        resolve = done;
      }),
  );
  const submission = h.run.answer(fresh);
  h.run.connect();
  await h.start({
    ...waiting(),
    user_requests: [],
  });
  resolve({ conversation_id: "conversation", ...fresh, accepted: true });
  await submission;
  assert.equal(h.run.getSnapshot().answerForms[0].status, "inactive");
  assert.match(h.run.getSnapshot().answerForms[0].error ?? "", /couldn't confirm your answer/);
  h.run.detach();
});


test("the composer presents only a host-confirmed approval with the complete effective command", async () => {
  const { PendingApproval } = loadWithStubs<typeof ApprovalModule>(
    new URL("../src/features/coding/pending-approval.tsx", import.meta.url),
    { react: React, "react-dom": ReactDOM, "react/jsx-runtime": jsxRuntime,
      "@/lib/surface-registry": surfaceRegistry,
      "@/components/ui/button": { Button: "button" }, "@/lib/utils": { cn: (...parts: unknown[]) => parts.filter(Boolean).join(" ") },
      "lucide-react": lucide, "./api": { alwaysAllowCommand: async () => {} }, "./approval": approvalModule,
      "./child-types": childTypes, "./panel-controller": { useCodingPanel: () => ({ open() {} }) }, "./project-files-api": { projectFilesApi: {} }, "./subagent": subagentModule,
      "./question-flow": questionFlow, "./ui": { ...optionCard(), DiffCount: () => null },
      "./workspace-model": workspaceModel },
  );
  const h = harness();
  const state = waiting();
  state.user_requests[0].questions = [{ id: "approve_tool_execution", prompt: "Allow shell?",
    allow_multiple: false, options: [{ label: "Approve", description: "Run the command" },
    {label: "Deny", description: "Decline the command"}] }];
  const render = () => {
    const decision = workspaceModel.composerDecision(h.run.getSnapshot());
    if (decision?.kind !== "approval") return "";
    return renderToStaticMarkup(React.createElement(PendingApproval, {
      decision, state: h.run.getSnapshot(), run: h.run, slots: { input: null, action: null },
      focusOnArrival: false, onReleaseFocus: () => {},
    }));
  };
  try {
    await h.start(state);
    assert.equal(render(), "", "an ordinary question cannot impersonate a tool approval");
    assert.equal(codingSendBlockedReason(h.run.getSnapshot()), "Answer the question first.");
    const command = "printf " + "x".repeat(270) + " distinguish-the-suffix";
    const approval = { tool: "shell", cwd: "/project/example", reason: "Run the tests", input: {command} };
    const confirmed = {...state, user_requests: [{...state.user_requests[0], approval}]};
    await h.event({type: "state", state: confirmed});
    assert.ok(render().includes(command));
    assert.equal(codingSendBlockedReason(h.run.getSnapshot()), "Allow or deny the request above first.",
      "a pending approval is not called a question");
    assert.equal(h.run.getSnapshot().answerForms[0].question.approval?.tool, "shell");
    assert.match(render(), /Allow once/);
    assert.match(render(), /Deny/);
    h.run.connect();
    await h.start(confirmed);
    assert.ok(render().includes(command), "the current capture can restore the approval without replay");
    assert.equal(h.calls.length, 0);
    await h.event({type: "state", state: {...state, user_requests: []}});
    assert.equal(render(), "");
  } finally {
    h.run.detach();
  }
});

test("the composer asks one question at a time with numbered options, paging and Stop", async () => {
  const { Composer } = loadQuestionCard();
  const h = harness();
  try {
    await h.start({
      ...waiting(),
      user_requests: [{ id: "question", source: { kind: "main" }, questions: [
        { id: "change", prompt: "Which change?", allow_multiple: false,
          options: [{ label: "Focused", description: "Small" }, { label: "Careful", description: "" }] },
        { id: "checks", prompt: "Which checks?", allow_multiple: true,
          options: [{ label: "Unit", description: "" }] },
        { id: "notes", prompt: "Anything else?", allow_multiple: false, options: [] },
      ] }],
    });
    const state = h.run.getSnapshot();
    const form = questionForm(state);
    assert.ok(form);
    assert.equal(questionFlow.questionLive(state, form), true);
    const html = renderToStaticMarkup(React.createElement(Composer, {
      form, run: h.run, live: true, focus: false,
    }));
    // No nested form: every control is an explicit button or input.
    assert.doesNotMatch(html, /<form\b|type="submit"/);
    // Only the first question is asked; the rest wait behind Next.
    assert.match(html, /<h3[^>]*>Which change\?<\/h3>/);
    assert.doesNotMatch(html, /Which checks\?|Anything else\?/);
    assert.match(html, /1 of 3/);
    assert.match(html, /data-testid="coding-question-next"/);
    assert.doesNotMatch(html, /data-testid="coding-submit-answer"/);
    assert.doesNotMatch(html, /aria-label="Previous question"/);
    assert.match(html, /aria-keyshortcuts="1"[^>]*>.*?Focused.*?<\/button>/);
    assert.match(html, /aria-label="Which change\? — Additional or custom answer"/);
    // The answer sits in the composer's own input slot and button place.
    assert.match(html, /<textarea[^>]*class="aui-composer-input unsloth-composer-input/);
    assert.match(html, /data-testid="coding-question-next"[^>]*>|aria-label="Next question"/);
    assert.doesNotMatch(html, /Stop/);
    // Waiting needs no visible status line; assistive technology still hears it.
    assert.match(html, /class="sr-only"[^>]*>Waiting for your answer</);
    // Nothing to carry yet: Next waits for a choice or text.
    assert.equal(questionFlow.hasAnswer(form.answers[0]), false);
    const picked = questionFlow.pickOption(form.question.questions[1], form.answers[1], "Unit");
    assert.deepEqual(picked.selected_options, ["Unit"]);
    assert.deepEqual(
      questionFlow.pickOption(form.question.questions[1], picked, "Unit").selected_options,
      [],
    );
    assert.equal(questionFlow.hasAnswer({ ...form.answers[2], freeform_text: "  " }), false);
    assert.equal(questionFlow.hasAnswer({ ...form.answers[2], freeform_text: "x" }), true);
  } finally {
    h.run.detach();
  }
});

test("with several requests pending, an earlier question of this request stays one click away", async () => {
  const card = loadQuestionCard();
  const h = harness();
  try {
    await h.start({
      ...waiting(),
      user_requests: [
        {
          id: "question",
          source: { kind: "main" },
          questions: [
            {
              id: "change",
              prompt: "Which change?",
              allow_multiple: false,
              options: [{ label: "Focused", description: "" }],
            },
            {
              id: "checks",
              prompt: "Which checks?",
              allow_multiple: false,
              options: [{ label: "Unit", description: "" }],
            },
          ],
        },
      ],
    });
    const form = questionForm(h.run.getSnapshot());
    assert.ok(form);
    function SecondPage() {
      const wizard = card.useQuestionWizard({
        form,
        run: h.run,
        live: true,
        focus: false,
        onReleaseFocus() {},
      });
      if (!wizard) return null;
      return React.createElement(card.QuestionPrompt, {
        wizard: { ...wizard, index: 1, last: true },
        requests: { index: 0, total: 2, onPrevious: null, onNext() {} },
      });
    }
    const html = renderToStaticMarkup(React.createElement(SecondPage));
    assert.match(html, /aria-label="Next request"/);
    assert.match(html, /aria-label="Previous question"/);
    assert.match(html.replace(/<[^>]+>/g, ""), /Question 2 of 2/);
  } finally {
    h.run.detach();
  }
});

test("tool approvals and answered questions never take the question slot", async () => {
  const h = harness();
  try {
    await h.start();
    const state = h.run.getSnapshot();
    const form = state.answerForms[0];
    assert.equal(questionForm(state), form);
    const answered = { ...state, rows: [{ id: "answer", kind: "user" as const, text: "x",
      answer: { request_id: "request", user_request_id: form.target.user_request_id, answers } }] };
    assert.equal(questionForm(answered), null);
    const native = state.native;
    assert.ok(native);
    const approval = { ...state, native: { ...native, user_requests: [{ ...native.user_requests[0],
      approval: { tool: "shell", cwd: "/project", reason: "", input: null } }] } };
    assert.equal(questionForm(approval), null);
    const inactive = { ...state, answerForms: [{ ...form, status: "inactive" as const }] };
    assert.equal(questionForm(inactive), null);
  } finally {
    h.run.detach();
  }
});

test("each pending request keeps its own draft and is answered on its own", async () => {
  const h = harness();
  const approval: NativeState["user_requests"][number] = {
    id: "child-approval",
    source: { kind: "child", handle: "agent-a", attempt: 1 },
    questions: [{ id: "approve_tool_execution", prompt: "Allow shell?", allow_multiple: false,
      options: [{ label: "Approve", description: "" }, { label: "Deny", description: "" }] }],
    approval: { tool: "shell", cwd: "/project", reason: "Runs a command", input: { command: "pytest" } },
  };
  const both = { ...waiting(), user_requests: [...waiting().user_requests, approval] };
  try {
    await h.start(both);
    const [question, child] = h.run.getSnapshot().answerTargets;
    assert.deepEqual([question.user_request_id, child.user_request_id], ["question", "child-approval"]);
    const reason = [{ question_id: "approve_tool_execution", selected_options: ["Deny"],
      freeform_text: "Use the staging database instead." }];
    h.run.editAnswer(question, answers);
    h.run.editAnswer(child, reason);
    h.run.showRequest("child-approval");
    const shown = workspaceModel.composerDecision(h.run.getSnapshot());
    assert.deepEqual(shown?.kind === "approval" && shown.form.answers, reason, "paging keeps each draft with its request");
    await h.run.answer(child);
    assert.deepEqual(h.calls, [{ id: "conversation", target: child, answers: reason }]);
    await h.event({ type: "state", state: waiting() });
    assert.deepEqual(h.run.getSnapshot().answerTargets, [question]);
    const next = workspaceModel.composerDecision(h.run.getSnapshot());
    assert.deepEqual(next?.kind === "question" && next.form.answers, answers, "the other request still holds its draft");
  } finally {
    h.run.detach();
  }
});

test("a subagent's approval stays answerable while the main agent is idle", async () => {
  const h = harness();
  const request = {
    id: "background-approval",
    source: { kind: "child" as const, handle: "agent-b", attempt: 2 },
    questions: [{ id: "approve_tool_execution", prompt: "Allow shell?", allow_multiple: false,
      options: [{ label: "Approve", description: "" }, { label: "Deny", description: "" }] }],
    approval: { tool: "shell", cwd: "/project", reason: "", input: { command: "ls" } },
  };
  try {
    await h.start({ ...waiting(), active_request: null, requests: [], user_requests: [request] });
    assert.deepEqual(h.run.getSnapshot().answerTargets.map((item) => item.user_request_id), [
      "background-approval",
    ]);
    await h.start({ ...waiting(), active_request: null, requests: [],
      user_requests: [{ ...request, source: { kind: "main" } }] });
    assert.deepEqual(h.run.getSnapshot().answerTargets, [], "a main-agent request needs its running turn");
  } finally {
    h.run.detach();
  }
});
