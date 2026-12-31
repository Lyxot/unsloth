// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  codingRunCompletion,
  codingRunLabel,
  codingCanContinue,
  codingStopTarget,
  createCodingRun,
} from "../src/features/coding/run-session.ts";
import type {
  CodingRow,
  EntryPage,
  JournalCut,
  NativeState,
  RunApi,
} from "../src/features/coding/run-types.ts";

import {
  CodingHttpError,
  CodingOverlapError,
} from "../src/features/coding/errors.ts";
import {
  type SubmissionStorage,
  pendingSubmissionStorageKey,
} from "../src/features/coding/pending-submission.ts";
import {
  memoryImageStorage,
  memorySubmissionStorage,
} from "./coding-storage-fixture.ts";
import { createTranscriptProjection, transcriptWindow } from "../src/features/coding/transcript-model.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const storageName = pendingSubmissionStorageKey("conversation");
const native = (active: string | null = null): NativeState => ({
  info: { id: "conversation", cwd: "/project" },
  configuration: {
    provider: "external",
    model: "model",
    reasoning: null,
    mode: "build",
  },
  running_configuration: active
    ? { provider: "external", model: "model", reasoning: null, mode: "build" }
    : null,
  active_request: active,
  requests: active
    ? [{ id: active, status: "running", submission_key: "key" }]
    : [],
  plan: null,
  action_disabled_reason: null,
  user_requests: [],
});
function harness(
  storage: SubmissionStorage = memorySubmissionStorage(),
  reconnectDelay?: (attempt: number) => number,
  disabledProviders?: () => readonly { id: string }[],
  permissions?: RunApi["permissions"],
) {
  let deliver!: (value: unknown) => Promise<void>;
  let connection: AbortSignal | null = null;
  let failWatch!: (reason: unknown) => void;
  let pos = 0;
  const reads: { cut: JournalCut; anchor: unknown }[] = [];
  const submissions: unknown[] = [];
  const cancellations: unknown[] = [];
  let rows: CodingRow[] = [];
  let submitError: Error | null = null;
  const api: RunApi = {
    permissions,
    async setMode(id, mode) {
      return { conversation_id: id, mode };
    },
    async decidePlan(id, plan, decision) {
      return {
        conversation_id: id,
        plan_id: plan.id,
        decision,
        request_id: null,
      };
    },
    async answer(id, target) {
      return { conversation_id: id, ...target, accepted: true };
    },
    async configure() {
      return native().configuration;
    },
    async checkOverlap() {
      return { cwd: "/project", conversations: [] };
    },
    async readChild() {
      return { child: null, outcome: null };
    },
    async submit(id, key, text, extras, overlapConfirmed) {
      submissions.push({
        id,
        key,
        text,
        ...extras,
        ...(overlapConfirmed ? { overlapConfirmed } : {}),
      });
      if (submitError) throw submitError;
      return {
        conversation_id: id,
        request_id: "request",
        submission_key: key,
      };
    },
    async cancel(id, request) {
      cancellations.push({ id, request });
      return {
        conversation_id: id,
        request_id: request,
        cancel_requested: true,
      };
    },
    async readPublicEntry() {
      throw new Error("No referenced entry expected in this fixture.");
    },
    async readEntries(_id, cut, anchor) {
      reads.push({ cut, anchor });
      return {
        cut,
        rows,
        older: false,
        newer: false,
        first_id: rows[0]?.id ?? null,
        last_id: rows.at(-1)?.id ?? null,
      };
    },
    async watch(_id, signal, _connected, onView) {
      deliver = onView;
      connection = signal;
      await new Promise<void>((_resolve, reject) => {
        failWatch = reject;
      });
    },
  };
  const images = memoryImageStorage();
  const run = createCodingRun("conversation", api, () => "key", {
    storage: () => storage,
    imageStorage: () => images,
    reconnectDelay,
    disabledProviders,
  });
  run.connect();
  const event = (event: unknown) =>
    deliver({ subscription: "view", position: ++pos, event });
  const start = (state = native()) =>
    event({
      type: "start",
      state,
      root: { cut: { journal: "root", leaf: "cut1" }, live_invocations: [] },
    });
  return {
    run,
    api,
    storage,
    images,
    reads,
    submissions,
    cancellations,
    event,
    start,
    view(epoch: string, position: number, event: unknown) {
      return deliver({
        subscription: "view",
        observation_epoch: epoch,
        position,
        event,
      });
    },
    setRows(value: CodingRow[]) {
      rows = value;
    },
    holdHistory() {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const read = api.readEntries;
      api.readEntries = async (...args) => {
        await pending;
        return read(...args);
      };
      return () => {
        api.readEntries = read;
        release();
      };
    },
    setSubmitError(error: Error | null) {
      submitError = error;
    },
    signal: () => connection,
    failWatch: (reason: unknown) => failWatch(reason),
  };
}

test("disabling the selected Studio connection preserves an unsent prompt in an open session", async () => {
  let disabled = [{ id: "example" }];
  const h = harness(undefined, undefined, () => disabled);
  const state = native();
  state.configuration.provider = "studio-connection-example";
  await h.start(state);
  assert.equal(await h.run.send("hello"), false);
  assert.deepEqual(h.submissions, []);
  assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "hello");
  disabled = [{ id: "other" }];
  assert.equal(await h.run.send("hello"), true);
  assert.equal(h.submissions.length, 1);
  h.run.detach();
});

test("5000 exact Unicode deltas notify once per render budget while Stop stays immediate", async (t) => {
  const h = harness();
  await h.start(native("request"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let notifications = 0;
  const release = h.run.subscribe(() => notifications++);
  const row = {
    id: "stream",
    entry_id: null,
    request_id: "request",
    kind: "assistant",
  };
  for (let n = 0; n < 5000; n++)
    await h.event({ type: "text_delta", row, offset: n * 7, delta: "漢🙂" });
  assert.equal(
    h.run.getSnapshot().rows.find((item) => item.id === row.id)?.text,
    "漢🙂".repeat(5000),
  );
  assert.equal(h.run.getSnapshot().activityVersion, 5000);
  t.diagnostic(
    `5000 deltas produced ${notifications} immediate subscriber notifications`,
  );
  assert.equal(notifications, 0);
  t.mock.timers.tick(16);
  assert.equal(notifications, 1);
  assert.equal(codingStopTarget(h.run.getSnapshot()), "request");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [
    { id: "conversation", request: "request" },
  ]);
  assert.equal(h.run.getSnapshot().stopping, "request");
  assert.equal(notifications, 2);
  release();
  h.run.detach();
});

test("5000 inspected child deltas share a render budget without losing uninspected state", async (t) => {
  const h = harness();
  const child = { handle: "agent", attempt: 1 };
  await h.event({
    type: "start",
    state: native("request"),
    root: { cut: { journal: "root", leaf: null }, live_invocations: [] },
    children: [
      { ...child, status: "running", completion_pending: false, cut: null },
    ],
  });
  await h.run.childView.open(child);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let parentNotifications = 0;
  let childNotifications = 0;
  const releaseParent = h.run.subscribe(() => parentNotifications++);
  const releaseChild = h.run.childView.subscribe(() => childNotifications++);
  const row = {
    id: "child-stream",
    entry_id: null,
    request_id: "child-request",
    kind: "reasoning",
  };
  for (let n = 0; n < 5000; n++)
    await h.event({
      type: "text_delta",
      child,
      row,
      offset: n * 7,
      delta: "漢🙂",
    });
  assert.equal(
    h.run.childView.getSnapshot().inspection?.rows[0].text,
    "漢🙂".repeat(5000),
  );
  assert.equal(parentNotifications, 0);
  assert.equal(childNotifications, 0);
  t.mock.timers.tick(16);
  assert.equal(parentNotifications, 1);
  assert.equal(childNotifications, 1);
  releaseParent();
  releaseChild();
  h.run.detach();
});

function referencePage(cut: JournalCut, entry: string): EntryPage {
  return {
    cut,
    rows: [
      {
        id: entry,
        entry_id: entry,
        request_id: null,
        kind: "content_ref",
        content_ref: {
          cut,
          entry_id: entry,
        },
      },
    ],
    older: false,
    newer: false,
    first_id: entry,
    last_id: entry,
  };
}
const referenceRead: RunApi["readPublicEntry"] = async (_id, ref) => [
  {
    id: `${ref.entry_id}-row`,
    entry_id: ref.entry_id,
    request_id: null,
    kind: "assistant",
    text: `${ref.entry_id} 漢🙂 complete`,
  },
];

for (const direction of ["before", "after"] as const) {
  test(`${direction} pagination preserves content resolved while its page was pending`, async () => {
    const h = harness();
    let releaseContent!: () => void;
    const contentGate = new Promise<void>((resolve) => {
      releaseContent = resolve;
    });
    h.api.readPublicEntry = async (...args) => {
      await contentGate;
      return referenceRead(...args);
    };
    h.api.readEntries = async (_id, cut, anchor) => {
      if (direction === "before")
        return { ...referencePage(cut, "target"), older: true };
      if (anchor === "latest")
        return {
          cut,
          rows: [
            {
              id: "latest",
              entry_id: "latest",
              kind: "assistant",
              text: "latest",
            },
          ],
          first_id: "latest",
          last_id: "latest",
          older: true,
          newer: false,
        };
      const page = referencePage(cut, "target");
      return {
        ...page,
        rows: [
          ...page.rows,
          {
            id: "large",
            entry_id: "large",
            kind: "assistant",
            text: "x".repeat(2 * 1024 * 1024 + 1),
          },
        ],
        last_id: "large",
        older: true,
        newer: true,
      };
    };
    await h.start();
    if (direction === "after") {
      await h.run.loadEarlier();
      assert.equal(h.run.getSnapshot().newer, true);
    }
    assert.equal(h.run.getSnapshot().rows[0].kind, "content_ref");
    let releasePage!: (page: EntryPage) => void;
    h.api.readEntries = async () =>
      new Promise<EntryPage>((resolve) => {
        releasePage = resolve;
      });
    const pending =
      direction === "before" ? h.run.loadEarlier() : h.run.loadNewer();
    releaseContent();
    await tick();
    assert.ok(
      h.run
        .getSnapshot()
        .rows.some((row) => row.text === "target 漢🙂 complete"),
    );
    releasePage({
      cut: { journal: "root", leaf: "cut1" },
      rows: [
        {
          id: "adjacent",
          entry_id: "adjacent",
          kind: "assistant",
          text: "adjacent",
        },
      ],
      first_id: "adjacent",
      last_id: "adjacent",
      older: false,
      newer: false,
    });
    await pending;
    assert.ok(
      h.run
        .getSnapshot()
        .rows.some((row) => row.text === "target 漢🙂 complete"),
    );
    assert.equal(
      h.run.getSnapshot().rows.some((row) => row.kind === "content_ref"),
      false,
    );
    h.run.detach();
  });
}

for (const path of [
  "capture",
  "checkpoint-latest",
  "checkpoint-after",
  "earlier",
  "newer",
] as const) {
  test(`${path} uses complete-page resolution without losing a referenced entry`, async () => {
    const h = harness();
    h.api.readPublicEntry = referenceRead;
    h.api.readEntries = async (_id, cut, anchor) => {
      const entry =
        typeof anchor === "object" && "before" in anchor
          ? "earlier"
          : typeof anchor === "object" && "after" in anchor
            ? "newer"
            : "capture";
      if (path === "capture" || cut.leaf === "checkpoint" || entry === path)
        return referencePage(cut, "target");
      return {
        cut,
        rows: [
          {
            id: entry,
            entry_id: entry,
            kind: "assistant",
            text:
              path === "newer" && entry === "earlier"
                ? "x".repeat(2 * 1024 * 1024 + 1)
                : entry,
          },
        ],
        first_id: entry,
        last_id: entry,
        older: true,
        newer: entry === "earlier",
      };
    };
    await h.event({
      type: "start",
      state: native(),
      root: {
        cut: {
          journal: "root",
          leaf: path === "checkpoint-latest" ? null : "initial",
        },
        live_invocations: [],
      },
    });
    if (path.startsWith("checkpoint"))
      await h.event({
        type: "checkpoint",
        cut: { journal: "root", leaf: "checkpoint" },
        live_invocations: [],
      });
    else if (path !== "capture") {
      await h.run.loadEarlier();
      if (path === "newer") await h.run.loadNewer();
    }
    await tick();
    assert.ok(
      h.run
        .getSnapshot()
        .rows.some((row) => row.text === "target 漢🙂 complete"),
    );
    assert.equal(
      h.run.getSnapshot().rows.some((row) => row.kind === "content_ref"),
      false,
    );
    assert.equal(h.run.getSnapshot().connection, "connected");
    h.run.detach();
  });
}

test("content references resolve without delaying capture or Stop", async () => {
  const h = harness();
  const cut = { journal: "root" as const, leaf: "cut1" };
  const complete = [
    {
      id: "large-row",
      entry_id: "entry",
      request_id: null,
      kind: "assistant",
      text: "漢🙂",
    },
  ];
  h.setRows([
    {
      id: "entry",
      entry_id: "entry",
      request_id: null,
      kind: "content_ref",
      content_ref: { cut, entry_id: "entry" },
    } as unknown as CodingRow,
  ]);
  let resolve!: (value: unknown) => void;
  let reads = 0;
  Object.assign(h.api, {
    readPublicEntry: async () => {
      reads++;
      return await new Promise((done) => {
        resolve = done;
      });
    },
  });
  await h.start(native("request"));
  assert.equal(h.run.getSnapshot().connection, "connected");
  assert.equal(codingStopTarget(h.run.getSnapshot()), "request");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [
    { id: "conversation", request: "request" },
  ]);
  resolve(complete);
  await tick();
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.text),
    ["漢🙂"],
  );
  assert.equal(reads, 1);
  h.run.detach();
});

test("failed content stays retryable while native streaming and Send remain available", async () => {
  const h = harness();
  h.api.readEntries = async (_id, cut) => referencePage(cut, "entry");
  h.api.readPublicEntry = async () => {
    throw new Error("chunk unavailable");
  };
  await h.start();
  await tick();
  assert.equal(h.run.getSnapshot().connection, "connected");
  assert.equal(h.run.getSnapshot().rows[0].content?.status, "error");
  assert.match(
    h.run.getSnapshot().rows[0].content?.error ?? "",
    /chunk unavailable/,
  );
  await h.event({
    type: "text_delta",
    row: { id: "live", entry_id: null, request_id: "r", kind: "assistant" },
    offset: 0,
    delta: "live",
  });
  assert.equal(h.run.getSnapshot().rows.at(-1)?.text, "live");
  assert.equal(await h.run.send("next input"), true);
  assert.equal(h.submissions.length, 1);
  await h.event({ type: "state", state: native("request") });
  assert.equal(codingStopTarget(h.run.getSnapshot()), "request");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [
    { id: "conversation", request: "request" },
  ]);
  h.api.readPublicEntry = referenceRead;
  h.run.getSnapshot().rows[0].content?.retry();
  await tick();
  assert.equal(h.run.getSnapshot().rows[0].text, "entry 漢🙂 complete");
  h.run.detach();
});

test("disconnect turns pending content into explicit retry feedback while preserving Stop and fresh capture recovery", async () => {
  const h = harness(undefined, () => 60000);
  h.api.readEntries = async (_id, cut) => referencePage(cut, "entry");
  let signal: AbortSignal | undefined;
  h.api.readPublicEntry = async (_id, _ref, received) => {
    signal = received;
    return await new Promise<never>(() => {});
  };
  await h.start(native("request"));
  h.failWatch(new Error("stream interrupted"));
  await tick();
  assert.equal(signal?.aborted, true);
  assert.equal(h.run.getSnapshot().rows[0].content?.status, "error");
  assert.match(h.run.getSnapshot().rows[0].content?.error ?? "", /interrupted/);
  assert.equal(codingStopTarget(h.run.getSnapshot()), "request");
  h.api.readPublicEntry = referenceRead;
  h.run.getSnapshot().rows[0].content?.retry();
  await h.start(native("request"));
  await tick();
  assert.equal(h.run.getSnapshot().connection, "connected");
  assert.equal(h.run.getSnapshot().rows[0].text, "entry 漢🙂 complete");
  h.run.detach();
});

test("reference owner loss propagates deliberate reopen without permitting stale Stop", async () => {
  const h = harness();
  h.api.readEntries = async (_id, cut) => referencePage(cut, "entry");
  h.api.readPublicEntry = async () => {
    throw new CodingHttpError(409, "runtime changed", true);
  };
  await h.start(native("request"));
  await tick();
  assert.equal(h.run.getSnapshot().reopenRequired, true);
  assert.equal(h.run.getSnapshot().connection, "disconnected");
  assert.equal(codingStopTarget(h.run.getSnapshot()), null);
  assert.match(h.run.getSnapshot().error ?? "", /runtime changed/);
  h.run.detach();
});

test("reset aborts old entry reads and a late failed result cannot change the replacement branch", async () => {
  const h = harness();
  h.api.readEntries = async (_id, cut) =>
    referencePage(cut, cut.leaf === "cut1" ? "old" : "new");
  let reject!: (error: Error) => void;
  let oldSignal: AbortSignal | undefined;
  h.api.readPublicEntry = async (...args) => {
    if (args[1].entry_id === "old") {
      oldSignal = args[2];
      return await new Promise((_resolve, fail) => {
        reject = fail;
      });
    }
    return referenceRead(...args);
  };
  await h.start();
  await h.event({
    type: "reset",
    state: native(),
    root: { cut: { journal: "root", leaf: "new-cut" }, live_invocations: [] },
  });
  await tick();
  assert.equal(oldSignal?.aborted, true);
  assert.equal(h.run.getSnapshot().rows[0].text, "new 漢🙂 complete");
  reject(new CodingHttpError(409, "obsolete failure", true));
  await tick();
  assert.equal(h.run.getSnapshot().reopenRequired, false);
  assert.equal(h.run.getSnapshot().rows[0].text, "new 漢🙂 complete");
  h.run.detach();
});

test("compact capture seeds exact UTF8 text deltas and reset replaces the base", async () => {
  const h = harness();
  const row = {
    id: "live-text",
    kind: "assistant",
    entry_id: null,
    request_id: "request",
  };
  await h.event({
    type: "start",
    state: native("request"),
    root: { cut: { journal: "root", leaf: null }, live_invocations: [] },
    activity: [{ type: "text_delta", row, offset: 0, delta: "漢🙂" }],
  });
  await h.event({ type: "text_delta", row, offset: 7, delta: " tail" });
  assert.equal(
    h.run.getSnapshot().rows.find((item) => item.id === row.id)?.text,
    "漢🙂 tail",
  );
  await assert.rejects(
    h.event({ type: "text_delta", row, offset: 7, delta: "duplicate" }),
    /couldn't read/,
  );
  await h.event({
    type: "reset",
    state: native("request"),
    root: { cut: { journal: "root", leaf: null }, live_invocations: [] },
    activity: [{ type: "text_delta", row, offset: 0, delta: "new" }],
  });
  assert.equal(
    h.run.getSnapshot().rows.find((item) => item.id === row.id)?.text,
    "new",
  );
  h.run.detach();
});

test("reconnect capture restores unfinished text and running tools without another checkpoint", async () => {
  const h = harness();
  await h.start(native("request"));
  const row = { id: "text", kind: "assistant", entry_id: null, request_id: "request" };
  const tool: CodingRow = {
    id: "running-tool",
    kind: "tool",
    tool: {
      invocation_id: "invocation",
      call_id: "call",
      request_id: "request",
      name: "shell",
      title: "Run shell",
      status: "running",
      output: "partial output",
      clipped: false,
      quiet: false,
      row_group: null,
    },
  };
  await h.event({ type: "text_delta", row, offset: 0, delta: "漢🙂" });
  await h.event({ type: "activity", rows: [tool] });
  h.run.connect();
  const release = h.holdHistory();
  const capture = h.event({
    type: "start",
    state: native("request"),
    root: { cut: { journal: "root", leaf: "cut1" }, live_invocations: ["invocation"] },
    activity: [
      { type: "text_delta", row, offset: 0, delta: "漢🙂 while away" },
      { type: "activity", rows: [tool] },
    ],
  });
  assert.equal(h.run.getSnapshot().connection, "loading");
  release();
  await capture;
  assert.equal(h.run.getSnapshot().connection, "connected");
  assert.deepEqual(h.run.getSnapshot().rows.map((item) => item.id), ["text", "running-tool"]);
  assert.equal(h.run.getSnapshot().rows[0].text, "漢🙂 while away");
  assert.deepEqual(h.run.getSnapshot().rows[1].tool, tool.tool);
  await h.event({ type: "text_delta", row, offset: 18, delta: " tail" });
  assert.equal(h.run.getSnapshot().rows[0].text, "漢🙂 while away tail");
  assert.equal(codingStopTarget(h.run.getSnapshot()), "request");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [{ id: "conversation", request: "request" }]);
  h.run.detach();
});

test("compact capture seeds uninspected child text before later deltas even without a saved child cut", async () => {
  const h = harness();
  const child = { handle: "agent", attempt: 1 };
  const row = {
    id: "child-text",
    entry_id: null,
    request_id: "child-request",
    kind: "reasoning",
  };
  await h.event({
    type: "start",
    state: native("request"),
    root: { cut: { journal: "root", leaf: null }, live_invocations: [] },
    children: [
      { ...child, status: "running", completion_pending: false, cut: null },
    ],
    activity: [{ type: "text_delta", child, row, offset: 0, delta: "漢🙂" }],
  });
  await h.event({ type: "text_delta", child, row, offset: 7, delta: " tail" });
  await h.run.childView.open(child);
  assert.equal(
    h.run.childView
      .getSnapshot()
      .inspection?.rows.find((item) => item.id === row.id)?.text,
    "漢🙂 tail",
  );
  assert.equal(
    h.run.getSnapshot().rows.some((item) => item.id === row.id),
    false,
  );
  h.run.detach();
});

test("one saved multirow entry and all provisional text survive display-window pressure", async () => {
  const h = harness();
  h.setRows([
    {
      id: "one",
      entry_id: "entry",
      kind: "assistant",
      text: "x".repeat(1500000),
    },
    {
      id: "two",
      entry_id: "entry",
      kind: "assistant",
      text: "y".repeat(1500000),
    },
  ]);
  await h.start(native("request"));
  await h.event({
    type: "activity",
    rows: [
      { id: "live-one", kind: "assistant", text: "a".repeat(2200000) },
      { id: "live-two", kind: "reasoning", text: "b".repeat(2200000) },
    ],
  });
  assert.deepEqual(
    h.run.getSnapshot().rows.map((item) => item.id),
    ["one", "two", "live-one", "live-two"],
  );
  h.run.detach();
});

test("local preparation comes from native state; retry does not replay and cleanup stays protected", async () => {
  const h = harness();
  const state = native("request");
  state.running_configuration = null;
  state.execution_preparation = {
    request_id: "request",
    configuration: state.configuration,
    phase: "loading",
    error_code: null,
    message: "Loading",
    retryable: false,
  };
  await h.start(state);
  assert.equal(
    codingRunLabel(h.run.getSnapshot()),
    "Loading Studio local model…",
  );
  assert.equal(h.run.getSnapshot().native?.running_configuration, null);
  state.active_request = null;
  state.requests[0].status = "failed";
  state.execution_preparation.phase = "busy";
  state.execution_preparation.retryable = true;
  await h.event({ type: "state", state });
  assert.equal(
    codingRunLabel(h.run.getSnapshot()),
    "Studio busy · retry when it's free",
  );
  const configurations: unknown[] = [];
  h.api.configure = async (_id, change) => {
    configurations.push(change);
    return state.configuration;
  };
  await h.run.configure({});
  assert.deepEqual(configurations, [{}]);
  assert.deepEqual(h.submissions, []);
  state.execution_preparation.phase = "cleanup_pending";
  state.execution_preparation.retryable = false;
  await h.event({ type: "state", state });
  assert.equal(
    codingRunLabel(h.run.getSnapshot()),
    "Cleanup pending · local model protection retained",
  );
  await assert.rejects(h.run.send("new work"), /current step to finish/);
  assert.deepEqual(h.submissions, []);
  h.run.detach();
});

test("initial capture reconstructs only its immutable history cut, without optimistic messages", async () => {
  const h = harness();
  const row: CodingRow = { id: "history1", kind: "user", text: "Saved input" };
  h.setRows([row]);
  await h.start();
  assert.deepEqual(h.reads, [
    { cut: { journal: "root", leaf: "cut1" }, anchor: "latest" },
  ]);
  assert.deepEqual(h.run.getSnapshot().rows, [{ ...row, historical: true }]);
  await h.run.send("New input");
  assert.deepEqual(h.submissions, [
    { id: "conversation", key: "key", text: "New input" },
  ]);
  assert.deepEqual(h.run.getSnapshot().rows, [{ ...row, historical: true }]);
  assert.equal(codingRunLabel(h.run.getSnapshot()), "Ready");
  h.run.detach();
});

test("a checkpoint never exposes both the live and hydrated saved reply while paging", async () => {
  const h = harness();
  await h.start(native("request"));
  const reply = "target 漢🙂 complete";
  await h.event({
    type: "activity",
    rows: [{ id: "live", kind: "assistant", text: reply }],
  });
  const cut = { journal: "root" as const, leaf: "last" };
  let release!: (page: EntryPage) => void;
  h.api.readPublicEntry = referenceRead;
  h.api.readEntries = async (_id, cut, anchor) =>
    typeof anchor === "object" && "after" in anchor && anchor.after === "target"
      ? new Promise<EntryPage>((resolve) => {
          release = resolve;
        })
      : { ...referencePage(cut, "target"), newer: true };
  const snapshots: number[] = [];
  const unsubscribe = h.run.subscribe(() => {
    const visible = h.run.getSnapshot().rows;
    snapshots.push(visible.filter((row) => row.text === reply).length);
  });
  const pending = h.event({ type: "checkpoint", cut, live_invocations: [] });
  await tick();
  release({ cut, rows: [], first_id: null, last_id: null, older: true, newer: false });
  await pending;
  await tick();
  assert.equal(h.run.getSnapshot().rows[0]?.text, reply);
  assert.ok(
    snapshots.every((count) => count <= 1),
    "duplicate reply in a published frame",
  );
  unsubscribe();
  h.run.detach();
});

test("the first checkpoint saves both prompt and reasoning without closing or remounting their group", async () => {
  for (const same of [true, false]) {
    const h = harness();
    await h.start(native("request"));
    const view = createTranscriptProjection();
    const tail = () => {
      const state = h.run.getSnapshot();
      const group = view.project(state.rows, transcriptWindow(state)).at(-1);
      assert.ok(group?.kind === "activity");
      return group;
    };
    await h.event({
      type: "activity",
      rows: [
        { id: "live:1", request_id: "request", kind: "user", text: "Check" },
        { id: "live:2", request_id: "request", kind: "reasoning", text: "Looking" },
      ],
    });
    const live = tail();
    assert.ok(live.live);
    h.setRows([
      { id: "u", entry_id: "u", kind: "user", text: same ? "Check" : "Another prompt" },
      { id: "r", entry_id: "r", kind: "reasoning", text: "Looking now" },
    ]);
    await h.event({
      type: "checkpoint", cut: { journal: "root", leaf: "r" }, live_invocations: [],
    });
    const saved = tail();
    assert.equal(saved.live, same);
    assert.equal(saved.key === live.key, same, "an explicit fold follows only the matching prompt");
    assert.deepEqual(h.run.getSnapshot().rows.map((row) => row.id), ["u", "r"]);
    assert.equal(saved.items[0].row.entry_id, "r");
    await h.event({ type: "state", state: native() });
    assert.equal(tail().live, false);
    assert.equal(tail().key, saved.key);
    h.run.detach();
  }
});

test("checkpoint replaces provisional rows, preserves still-live exact tool invocation, and reset discards old branch", async () => {
  const h = harness();
  await h.start();
  const tool: CodingRow = {
    id: "live-tool",
    kind: "tool",
    tool: {
      invocation_id: "invocation",
      call_id: "call",
      request_id: "request",
      name: "shell",
      title: "Run shell",
      status: "running",
      output: "",
      clipped: false,
      quiet: false,
      row_group: null,
    },
  };
  await h.event({
    type: "activity",
    rows: [{ id: "provisional", kind: "assistant", text: "Partial" }, tool],
  });
  h.setRows([{ id: "saved", kind: "assistant", text: "Saved reply" }]);
  await h.event({
    type: "checkpoint",
    cut: { journal: "root", leaf: "cut2" },
    live_invocations: ["invocation"],
  });
  assert.deepEqual(h.reads.at(-1)?.anchor, { after: "cut1" });
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.id),
    ["saved", "live-tool"],
  );
  h.setRows([{ id: "newbranch", kind: "user", text: "Different branch" }]);
  const release = h.holdHistory();
  const reset = h.event({
    type: "reset",
    state: native(),
    root: { cut: { journal: "root", leaf: "branch" }, live_invocations: [] },
  });
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.deepEqual(h.run.getSnapshot().rows, []);
  await assert.rejects(h.run.send("must not run"), /Wait for/);
  release();
  await reset;
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.id),
    ["newbranch"],
  );
  assert.equal(h.run.getSnapshot().connection, "connected");
  h.run.detach();
});

test("Stop addresses the captured active request and stays stopping through acceptance and unrelated completion", async () => {
  const h = harness();
  await h.start(native("exact-request"));
  await h.run.stop();
  assert.deepEqual(h.cancellations, [
    { id: "conversation", request: "exact-request" },
  ]);
  assert.match(codingRunLabel(h.run.getSnapshot()), /^Stopping/);
  await h.event({ type: "state", state: native("different-queued-request") });
  await h.event({
    type: "completed",
    request_id: "unrelated",
    stop_reason: "completed",
    error: null,
  });
  assert.equal(h.run.getSnapshot().stopping, "exact-request");
  await h.run.stop();
  assert.equal(h.cancellations.length, 1);
  await h.event({
    type: "completed",
    request_id: "exact-request",
    stop_reason: "cancelled",
    error: "Native cleanup failed",
  });
  assert.equal(h.run.getSnapshot().stopping, null);
  assert.equal(h.run.getSnapshot().completion?.error, "Native cleanup failed");
  h.run.detach();
});

test("request feedback never attributes an earlier failure to a later running or stopping request", async () => {
  const h = harness();
  await h.start(native("old-request"));
  const failed = native();
  failed.requests = [
    { id: "old-request", status: "failed", submission_key: "old-key" },
  ];
  await h.event({ type: "state", state: failed });
  await h.event({
    type: "completed",
    request_id: "old-request",
    stop_reason: "error",
    error: "Old provider failure",
  });
  assert.equal(
    codingRunCompletion(h.run.getSnapshot())?.error,
    "Old provider failure",
  );
  await h.event({ type: "state", state: native("new-request") });
  assert.equal(codingRunLabel(h.run.getSnapshot()), "Running");
  assert.equal(codingRunCompletion(h.run.getSnapshot()), null);
  await h.run.stop();
  assert.match(codingRunLabel(h.run.getSnapshot()), /^Stopping/);
  assert.equal(codingRunCompletion(h.run.getSnapshot()), null);
  const complete = native();
  complete.requests = [
    { id: "new-request", status: "completed", submission_key: "new-key" },
  ];
  await h.event({ type: "state", state: complete });
  // Failure from this exact request must remain visible after native cleanup,
  // including if its saved terminal status arrived before the completion item.
  await h.event({
    type: "completed",
    request_id: "new-request",
    stop_reason: "error",
    error: "Current cleanup failure",
  });
  assert.equal(
    codingRunCompletion(h.run.getSnapshot())?.error,
    "Current cleanup failure",
  );
  assert.match(codingRunLabel(h.run.getSnapshot()), /^Failed/);
  await h.event({ type: "state", state: native("third-request") });
  const third = native();
  third.requests = [
    { id: "third-request", status: "completed", submission_key: "third-key" },
  ];
  await h.event({ type: "state", state: third });
  assert.equal(codingRunCompletion(h.run.getSnapshot()), null);
  assert.equal(
    codingRunLabel(h.run.getSnapshot()),
    "Completed",
    "old completion cannot corrupt a newer native terminal label",
  );
  h.run.detach();
});

test("disconnect never reports stopped and detach only cancels viewing", async () => {
  const h = harness();
  await h.start(native("running"));
  h.failWatch(new Error("Connection lost"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.run.getSnapshot().connection, "disconnected");
  assert.match(
    codingRunLabel(h.run.getSnapshot()),
    /work may still be running/,
  );
  // An explicit Stop still reaches the exact known request; it is not settlement.
  await h.run.stop();
  assert.deepEqual(h.cancellations, [
    { id: "conversation", request: "running" },
  ]);
  assert.equal(
    codingRunLabel(h.run.getSnapshot()),
    "Disconnected · stopping unconfirmed",
  );
  h.run.detach();
  assert.equal(h.signal()?.aborted, true);
  assert.equal(h.cancellations.length, 1, "detach only cancels viewing");
});

test("uncertain prompt retry reuses original submission identity and is reconciled by native request state", async () => {
  const h = harness();
  await h.start();
  h.setSubmitError(new Error("Lost acceptance"));
  await h.run.send("Only once");
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "key");
  await assert.rejects(h.run.send("Duplicate"), /still checking/);
  h.setSubmitError(null);
  await h.run.retrySubmission();
  assert.deepEqual(h.submissions, [
    { id: "conversation", key: "key", text: "Only once" },
    { id: "conversation", key: "key", text: "Only once" },
  ]);
  h.setSubmitError(new Error("Lost acceptance"));
  await h.run.send("Next");
  await h.event({ type: "state", state: native("request") });
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  h.run.detach();
});

test("out-of-order or wrong-conversation native evidence is rejected", async () => {
  const h = harness();
  await h.start();
  await assert.rejects(
    h.event({
      type: "state",
      state: { ...native(), info: { id: "other", cwd: "/other" } },
    }),
    /another chat's updates/,
  );
  const bad: RunApi = {
    ...h.api,
    readEntries: async () =>
      ({
        cut: { journal: "root", leaf: "not-captured" },
        rows: [],
        older: false,
        newer: false,
        first_id: null,
        last_id: null,
      }) as EntryPage,
  };
  const run = createCodingRun("conversation", bad);
  run.connect();
  await assert.rejects(h.start(), /load this part of the chat/);
  run.detach();
  h.run.detach();
});

test("definite pre-admission rejection permits corrected input instead of locking the conversation", async () => {
  const h = harness();
  await h.start();
  h.setSubmitError(
    Object.assign(new Error("Prompt rejected (422)"), {
      admissionRejected: true,
    }),
  );
  await h.run.send("x".repeat(70000));
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  assert.match(h.run.getSnapshot().error ?? "", /rejected/);
  h.setSubmitError(null);
  await h.run.send("Corrected input");
  assert.equal(h.submissions.length, 2);
  h.run.detach();
});

test("late cancellation refusal or failure cannot overwrite matching terminal cleanup", async () => {
  for (const reject of [false, true]) {
    const h = harness();
    await h.start(native("exact-request"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.api.cancel = async (conversationId, requestId) => {
      await gate;
      if (reject) throw new Error("Lost cancel reply");
      return {
        conversation_id: conversationId,
        request_id: requestId,
        cancel_requested: false,
      };
    };
    const stop = h.run.stop();
    await h.event({
      type: "completed",
      request_id: "exact-request",
      stop_reason: "cancelled",
      error: null,
    });
    release();
    await stop;
    assert.equal(h.run.getSnapshot().stopping, null);
    assert.equal(h.run.getSnapshot().error, null);
    h.run.detach();
  }
});

test("reconnect releases an earlier-history loading flag from the old view incarnation", async () => {
  const h = harness();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.api.readEntries = async (_id, cut, anchor) => {
    if (typeof anchor === "object" && "before" in anchor) await gate;
    return {
      cut,
      rows: [{ id: "first", entry_id: "first", kind: "user", text: "Saved" }],
      older: true,
      newer: false,
      first_id: "first",
      last_id: "first",
    };
  };
  await h.start();
  const earlier = h.run.loadEarlier();
  assert.equal(h.run.getSnapshot().loadingEarlier, true);
  h.run.connect();
  await h.start();
  assert.equal(h.run.getSnapshot().loadingEarlier, false);
  release();
  await earlier;
  h.run.detach();
});

for (const rejected of [false, true]) {
  test(`Jump to latest supersedes the first pending older-history ${rejected ? "failure" : "page"} and settles loading`, async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.api.readEntries = async (_id, cut, anchor) => {
      const earlier = anchor !== "latest";
      if (earlier) {
        await gate;
        if (rejected) throw new Error("Superseded older-history failure");
      }
      const entry = earlier ? "older" : "latest";
      return {
        cut,
        rows: [{ id: entry, entry_id: entry, kind: "assistant", text: entry }],
        older: !earlier,
        newer: earlier,
        first_id: entry,
        last_id: entry,
      };
    };
    try {
      await h.start(native("running-request"));
      const signal = h.signal();
      const loading = h.run.loadEarlier();
      assert.equal(h.run.getSnapshot().loadingEarlier, true);
      assert.equal(h.run.getSnapshot().viewingEarlier, false);
      h.run.showLatest();
      assert.equal(h.run.getSnapshot().loadingEarlier, true);
      release();
      await loading;
      assert.equal(h.run.getSnapshot().loadingEarlier, false);
      assert.equal(h.run.getSnapshot().viewingEarlier, false);
      assert.equal(h.run.getSnapshot().newer, false);
      assert.deepEqual(
        h.run.getSnapshot().rows.map((row) => row.id),
        ["latest"],
      );
      assert.equal(h.run.getSnapshot().error, null);
      assert.equal(
        h.run.getSnapshot().native?.active_request,
        "running-request",
      );
      assert.equal(h.signal(), signal);
      assert.equal(signal?.aborted, false);
      assert.deepEqual(h.cancellations, []);
      if (!rejected) {
        // Supersession is not a permanent ban on a later explicit history action.
        await h.run.loadEarlier();
        assert.equal(h.run.getSnapshot().loadingEarlier, false);
        assert.equal(h.run.getSnapshot().viewingEarlier, true);
        assert.deepEqual(
          h.run.getSnapshot().rows.map((row) => row.id),
          ["older", "latest"],
        );
      }
    } finally {
      release();
      h.run.detach();
    }
  });
}

test("reconnect preserves historical navigation while capture is pending; reset removes it", async () => {
  const h = harness();
  h.api.readEntries = async (_id, cut, anchor) => {
    const entry = anchor === "latest" ? "latest" : "older";
    return {
      cut,
      rows: [{ id: entry, entry_id: entry, kind: "assistant", text: entry }],
      older: true,
      newer: anchor !== "latest",
      first_id: entry,
      last_id: entry,
    };
  };
  await h.start();
  await h.run.loadEarlier();
  const prior = h.run.getSnapshot();
  assert.equal(prior.older, true);
  assert.equal(prior.viewingEarlier, true);
  const read = h.api.readEntries;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.api.readEntries = async (...args) => {
    await gate;
    return read(...args);
  };
  try {
    h.run.connect();
    const capturing = h.start();
    assert.equal(h.run.getSnapshot().connection, "loading");
    assert.deepEqual(h.run.getSnapshot().rows, prior.rows);
    assert.equal(h.run.getSnapshot().older, prior.older);
    assert.equal(h.run.getSnapshot().newer, prior.newer);
    assert.equal(h.run.getSnapshot().viewingEarlier, prior.viewingEarlier);
    release();
    await capturing;
    assert.equal(h.run.getSnapshot().viewingEarlier, true);
    h.api.readEntries = async (...args) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return read(...args);
    };
    const resetting = h.event({
      type: "reset",
      state: native(),
      root: { cut: { journal: "root", leaf: "cut3" }, live_invocations: [] },
    });
    assert.equal(h.run.getSnapshot().older, false);
    assert.equal(h.run.getSnapshot().newer, false);
    assert.equal(h.run.getSnapshot().viewingEarlier, false);
    assert.deepEqual(h.run.getSnapshot().rows, []);
    release();
    await resetting;
  } finally {
    release();
    h.run.detach();
  }
});

for (const retained of ["history", "reading"] as const) {
  test(`Jump to latest supersedes retained ${retained} intent during pending reconnect capture without aborting native authority`, async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.api.readEntries = async (_id, cut, anchor) => {
      const entry = anchor === "latest" ? "previous-latest" : "older";
      return {
        cut,
        rows: [{ id: entry, entry_id: entry, kind: "assistant", text: entry }],
        older: anchor === "latest",
        newer: anchor !== "latest",
        first_id: entry,
        last_id: entry,
      };
    };
    try {
      await h.start();
      if (retained === "history") await h.run.loadEarlier();
      else h.run.setReading(true);
      const previous = h.run.getSnapshot().rows;
      const reads: { cut: JournalCut; anchor: unknown }[] = [];
      h.api.readEntries = async (_id, cut, anchor, signal) => {
        reads.push({ cut, anchor });
        if (anchor === "latest") await gate;
        assert.equal(
          signal?.aborted,
          false,
          "Reading intent must not abort authoritative native history capture",
        );
        return {
          cut,
          rows: [
            {
              id: "fresh-latest",
              entry_id: "fresh-latest",
              kind: "assistant",
              text: "Fresh captured native output",
            },
          ],
          older: true,
          newer: false,
          first_id: "fresh-latest",
          last_id: "fresh-latest",
        };
      };
      h.run.connect();
      const signal = h.signal();
      const reconstructing = h.event({
        type: "start",
        state: native("reconnected-request"),
        root: { cut: { journal: "root", leaf: "cut2" }, live_invocations: [] },
      });
      assert.equal(h.run.getSnapshot().connection, "loading");
      assert.deepEqual(h.run.getSnapshot().rows, previous);
      h.run.showLatest();
      release();
      await reconstructing;
      assert.equal(h.run.getSnapshot().connection, "connected");
      assert.equal(h.run.getSnapshot().loadingEarlier, false);
      assert.equal(h.run.getSnapshot().viewingEarlier, false);
      assert.equal(h.run.getSnapshot().newer, false);
      assert.deepEqual(
        h.run.getSnapshot().rows.map((row) => row.id),
        ["fresh-latest"],
      );
      assert.equal(
        h.run.getSnapshot().native?.active_request,
        "reconnected-request",
      );
      assert.equal(h.run.getSnapshot().activityVersion, 0);
      assert.equal(h.signal(), signal);
      assert.equal(signal?.aborted, false);
      assert.deepEqual(h.cancellations, []);
      // Capture advanced the authoritative cut even though historical UI intent
      // was superseded; the subsequent checkpoint continues from the new cut.
      await h.event({
        type: "checkpoint",
        cut: { journal: "root", leaf: "cut3" },
        live_invocations: [],
      });
      assert.deepEqual(reads, [
        { cut: { journal: "root", leaf: "cut2" }, anchor: "latest" },
        { cut: { journal: "root", leaf: "cut3" }, anchor: { after: "cut2" } },
      ]);
      assert.equal(h.run.getSnapshot().viewingEarlier, false);
    } finally {
      release();
      h.run.detach();
    }
  });
}

test("bounded history navigation anchors the retained entry and shows an earlier window without hiding omission", async () => {
  const h = harness();
  await h.start();
  for (let batch = 0; batch < 11; batch++) {
    h.setRows(
      Array.from({ length: 100 }, (_, n): CodingRow => ({
        id: `entry-${batch * 100 + n}`,
        entry_id: `entry-${batch * 100 + n}`,
        kind: "assistant",
        text: `Row ${batch * 100 + n}`,
      })),
    );
    await h.event({
      type: "checkpoint",
      cut: { journal: "root", leaf: `cut-${batch}` },
      live_invocations: [],
    });
  }
  const oldest = h.run.getSnapshot().rows[0].entry_id;
  assert.equal(h.run.getSnapshot().rows.length, 1000);
  assert.equal(h.run.getSnapshot().older, true);
  let anchorSeen: unknown;
  h.api.readEntries = async (_id, cut, anchor) => {
    anchorSeen = anchor;
    return {
      cut,
      rows: [
        {
          id: "entry-99",
          entry_id: "entry-99",
          kind: "assistant",
          text: "Previously evicted",
        },
      ],
      older: true,
      newer: true,
      first_id: "entry-99",
      last_id: "entry-99",
    };
  };
  await h.run.loadEarlier();
  assert.deepEqual(anchorSeen, { before: oldest });
  assert.equal(h.run.getSnapshot().rows[0].text, "Previously evicted");
  assert.equal(h.run.getSnapshot().older, true);
  assert.equal(h.run.getSnapshot().newer, true);
  assert.equal(h.run.getSnapshot().rows.length, 1000);
  const retained = h.run.getSnapshot().rows.at(-1)?.entry_id;
  h.api.readEntries = async (_id, cut, anchor) => {
    anchorSeen = anchor;
    return {
      cut,
      rows: [
        {
          id: "entry-1099",
          entry_id: "entry-1099",
          kind: "assistant",
          text: "Newest retained entry",
        },
      ],
      older: true,
      newer: false,
      first_id: "entry-1099",
      last_id: "entry-1099",
    };
  };
  await h.run.loadNewer();
  assert.deepEqual(anchorSeen, { after: retained });
  assert.equal(h.run.getSnapshot().rows.length, 1000);
  assert.equal(h.run.getSnapshot().rows.at(-1)?.text, "Newest retained entry");
  assert.equal(h.run.getSnapshot().older, true);
  assert.equal(h.run.getSnapshot().newer, false);
  h.run.detach();
});

test("history prepends keep the current reading rows and can navigate forward at the same immutable cut", async () => {
  const h = harness();
  const row = (n: number): CodingRow => ({
    id: `entry-${n}`,
    entry_id: `entry-${n}`,
    kind: "assistant",
    text: `Row ${n}`,
  });
  h.api.readEntries = async (_id, cut, anchor) => {
    const values =
      anchor === "latest" ? [3, 4] : "before" in anchor ? [1, 2] : [5, 6];
    return {
      cut,
      rows: values.map(row),
      older: values[0] !== 1,
      newer: values[0] !== 5,
      first_id: `entry-${values[0]}`,
      last_id: `entry-${values.at(-1)}`,
    };
  };
  // Initial latest capture must not claim newer content.
  const read = h.api.readEntries;
  h.api.readEntries = async (...args) => ({
    ...(await read(...args)),
    ...(args[2] === "latest" ? { newer: false } : {}),
  });
  await h.start();
  await h.run.loadEarlier();
  assert.deepEqual(
    h.run.getSnapshot().rows.map((r) => r.id),
    [1, 2, 3, 4].map((n) => `entry-${n}`),
  );
  assert.equal(h.run.getSnapshot().viewingEarlier, true);
  assert.equal(h.run.getSnapshot().newer, false);
  h.run.showLatest();
  assert.deepEqual(
    h.run.getSnapshot().rows.map((r) => r.id),
    ["entry-3", "entry-4"],
  );
  h.run.detach();
});

test("same-epoch replay reconstructs rows without inventing new activity; unseen positions still count", async () => {
  const h = harness();
  const start = {
    type: "start",
    state: native(),
    root: { cut: { journal: "root", leaf: "cut1" }, live_invocations: [] },
  };
  const activity = {
    type: "activity",
    rows: [{ id: "live", kind: "assistant", text: "Seen text" }],
  };
  const completed = {
    type: "completed",
    completion: { request_id: "old", stop_reason: "completed", error: null },
  };
  try {
    await h.view("process-one", 10, start);
    await h.view("process-one", 11, activity);
    await h.view("process-one", 12, completed);
    assert.equal(h.run.getSnapshot().activityVersion, 2);
    h.run.connect();
    await h.view("process-one", 10, start);
    await h.view("process-one", 11, activity);
    await h.view("process-one", 12, completed);
    assert.equal(
      h.run.getSnapshot().rows[0].text,
      "Seen text",
      "Replay must still reconstruct the public projection",
    );
    assert.equal(h.run.getSnapshot().activityVersion, 2);
    await h.view("process-one", 13, {
      type: "activity",
      rows: [
        {
          id: "live",
          kind: "assistant",
          text: "Seen text plus genuinely unseen output",
        },
      ],
    });
    assert.equal(h.run.getSnapshot().activityVersion, 3);
  } finally {
    h.run.detach();
  }
});

test("same-epoch reset replay rebuilds the branch without inventing new activity", async () => {
  const h = harness();
  const capture = {
    state: native(),
    root: { cut: { journal: "root", leaf: "cut1" }, live_invocations: [] },
  };
  const activity = {
    type: "activity",
    rows: [{ id: "reset-live", kind: "assistant", text: "Seen after reset" }],
  };
  const completed = {
    type: "completed",
    completion: { request_id: "old", stop_reason: "completed", error: null },
  };
  try {
    await h.view("process-one", 10, { type: "start", ...capture });
    await h.view("process-one", 11, { type: "reset", ...capture });
    await h.view("process-one", 12, activity);
    await h.view("process-one", 13, completed);
    assert.equal(h.run.getSnapshot().activityVersion, 2);
    h.run.connect();
    await h.view("process-one", 10, { type: "start", ...capture });
    await h.view("process-one", 11, { type: "reset", ...capture });
    await h.view("process-one", 12, activity);
    await h.view("process-one", 13, completed);
    assert.equal(h.run.getSnapshot().rows[0].text, "Seen after reset");
    assert.equal(h.run.getSnapshot().activityVersion, 2);
    await h.view("process-one", 14, {
      type: "activity",
      rows: [
        {
          id: "reset-live",
          kind: "assistant",
          text: "Genuinely new after reset",
        },
      ],
    });
    assert.equal(h.run.getSnapshot().activityVersion, 3);
  } finally {
    h.run.detach();
  }
});

test("a new observation epoch never suppresses genuinely new low-position activity", async () => {
  const h = harness();
  const start = {
    type: "start",
    state: native(),
    root: { cut: { journal: "root", leaf: "cut1" }, live_invocations: [] },
  };
  try {
    await h.view("process-one", 100, start);
    await h.view("process-one", 101, {
      type: "activity",
      rows: [{ id: "old", kind: "assistant", text: "Previously observed" }],
    });
    h.run.connect();
    await h.view("process-two", 1, start);
    await h.view("process-two", 2, {
      type: "activity",
      rows: [{ id: "new", kind: "assistant", text: "New native lifetime" }],
    });
    assert.equal(h.run.getSnapshot().activityVersion, 2);
    assert.equal(h.run.getSnapshot().rows[0].text, "New native lifetime");
  } finally {
    h.run.detach();
  }
});

test("usage-only state reconstruction is not new transcript activity", async () => {
  const h = harness();
  try {
    await h.start();
    const captured = h.run.getSnapshot().native;
    assert.ok(captured);
    await h.event({
      type: "state",
      state: { ...captured, usage: { context_window: 128000, stale: true } },
    });
    assert.equal(h.run.getSnapshot().native?.usage?.context_window, 128000);
    assert.equal(h.run.getSnapshot().activityVersion, 0);
    await h.event({
      type: "state",
      state: { ...captured, active_request: "actual-new-request" },
    });
    assert.equal(h.run.getSnapshot().activityVersion, 1);
  } finally {
    h.run.detach();
  }
});

test("activity indication ignores captures/checkpoints and counts actual live public activity", async () => {
  const h = harness();
  await h.start();
  assert.equal(h.run.getSnapshot().activityVersion, 0);
  await h.event({
    type: "activity",
    rows: [{ id: "live", kind: "assistant", text: "New output" }],
  });
  assert.equal(h.run.getSnapshot().activityVersion, 1);
  await h.event({
    type: "checkpoint",
    cut: { journal: "root", leaf: "cut1" },
    live_invocations: [],
  });
  assert.equal(h.run.getSnapshot().activityVersion, 1);
  await h.start();
  assert.equal(h.run.getSnapshot().activityVersion, 1);
  h.run.detach();
});

test("reading snapshot survives latest-window eviction and reconnect without replacing native authority", async () => {
  const h = harness();
  const rows: CodingRow[] = Array.from({ length: 1000 }, (_, n) => ({
    id: `entry-${n}`,
    entry_id: `entry-${n}`,
    kind: "assistant",
    text: `Row ${n}`,
  }));
  h.setRows(rows);
  await h.start();
  h.run.setReading(true);
  await h.event({
    type: "activity",
    rows: [{ id: "live", kind: "assistant", text: "New output below reader" }],
  });
  assert.equal(h.run.getSnapshot().rows[0].id, "entry-0");
  assert.equal(h.run.getSnapshot().rows.length, 1000);
  assert.equal(h.run.getSnapshot().viewingEarlier, true);
  const version = h.run.getSnapshot().activityVersion;
  h.setRows([
    {
      id: "new-latest",
      entry_id: "new-latest",
      kind: "assistant",
      text: "Saved new output",
    },
  ]);
  await h.start(native("request"));
  assert.equal(h.run.getSnapshot().rows[0].id, "entry-0");
  assert.equal(h.run.getSnapshot().native?.active_request, "request");
  assert.equal(h.run.getSnapshot().activityVersion, version);
  h.run.showLatest();
  h.run.setReading(false);
  assert.equal(h.run.getSnapshot().rows[0].id, "new-latest");
  assert.equal(h.run.getSnapshot().viewingEarlier, false);
  h.run.setReading(true);
  h.setRows([
    { id: "branch", entry_id: "branch", kind: "notice", text: "New branch" },
  ]);
  await h.event({
    type: "reset",
    state: native(),
    root: { cut: { journal: "root", leaf: "branch" }, live_invocations: [] },
  });
  assert.equal(h.run.getSnapshot().rows[0].id, "branch");
  assert.equal(h.run.getSnapshot().viewingEarlier, false);
  h.run.detach();
});

test("eviction freezes the currently read projection, including rows received after the initial pause", async () => {
  const h = harness();
  h.setRows(
    Array.from({ length: 995 }, (_, n): CodingRow => ({
      id: `entry-${n}`,
      entry_id: `entry-${n}`,
      kind: "assistant",
      text: `Row ${n}`,
    })),
  );
  await h.start();
  h.run.setReading(true);
  const live = (n: number): CodingRow => ({
    id: `live-${n}`,
    kind: "assistant",
    text: `New row ${n}`,
  });
  await h.event({ type: "activity", rows: [0, 1, 2].map(live) });
  assert.equal(h.run.getSnapshot().rows.at(-1)?.id, "live-2");
  await h.event({ type: "activity", rows: [3, 4, 5].map(live) });
  assert.equal(h.run.getSnapshot().viewingEarlier, true);
  assert.equal(h.run.getSnapshot().rows.at(-1)?.id, "live-2");
  assert.equal(h.run.getSnapshot().rows[0].id, "entry-0");
  h.run.showLatest();
  assert.equal(h.run.getSnapshot().rows.at(-1)?.id, "live-5");
  h.run.detach();
});

test("next-request configuration never mutates active work or snapshots choice in prompt payloads", async () => {
  const h = harness();
  await h.start(native("request"));
  const running = h.run.getSnapshot().native?.running_configuration;
  const changes: unknown[] = [];
  h.api.configure = async (id, change) => {
    changes.push({ id, change });
    await h.event({
      type: "state",
      state: {
        ...native("request"),
        configuration: {
          provider: "other",
          model: "new-model",
          reasoning: "medium",
          mode: "build",
        },
      },
    });
    // A late HTTP reply must not overwrite an ordered native configuration.
    return native().configuration;
  };
  await h.run.configure({ provider: "other", model: "new-model" });
  assert.deepEqual(changes, [
    { id: "conversation", change: { provider: "other", model: "new-model" } },
  ]);
  assert.equal(h.run.getSnapshot().native?.configuration.model, "new-model");
  assert.deepEqual(h.run.getSnapshot().native?.running_configuration, running);
  await h.run.send("Queued input without model options");
  assert.deepEqual(h.submissions, [
    {
      id: "conversation",
      key: "key",
      text: "Queued input without model options",
    },
  ]);
  h.run.detach();
});

test("native configuration refusals retain selection, and uncertain errors require reconstruction without replay", async () => {
  const h = harness();
  await h.start(native("request"));
  const before = structuredClone(h.run.getSnapshot().native);
  let calls = 0;
  h.api.configure = async () => {
    calls++;
    throw Object.assign(new Error("Native model unavailable"), {
      admissionRejected: true,
    });
  };
  await assert.rejects(
    h.run.configure({ provider: "missing", model: "missing" }),
    /unavailable/,
  );
  assert.deepEqual(h.run.getSnapshot().native, before);
  assert.equal(h.run.getSnapshot().configurationUncertain, false);
  h.api.configure = async () => {
    calls++;
    throw new Error("Transport response lost");
  };
  await assert.rejects(h.run.configure({ reasoning: "high" }), /response lost/);
  assert.equal(h.run.getSnapshot().configurationUncertain, true);
  assert.deepEqual(h.run.getSnapshot().native, before);
  await assert.rejects(h.run.configure({ reasoning: "low" }), /Wait for/);
  await assert.rejects(
    h.run.send("Do not run with unconfirmed configuration"),
    /Wait for/,
  );
  assert.equal(calls, 2);
  h.run.connect();
  await h.start(native("request"));
  assert.equal(h.run.getSnapshot().configurationUncertain, false);
  assert.equal(calls, 2, "reconnect must not replay configure");
  h.run.detach();
});

test("stale configuration refusal requires deliberate owner reopen without mutation replay", async () => {
  const h = harness();
  try {
    await h.start(native("request"));
    const before = structuredClone(h.run.getSnapshot().native);
    const signal = h.signal();
    let calls = 0;
    h.api.configure = async () => {
      calls++;
      throw new CodingHttpError(
        409,
        "Earlier runtime incarnation. Deliberately reopen.",
        true,
      );
    };
    await assert.rejects(
      h.run.configure({ reasoning: "high" }),
      /Deliberately reopen/,
    );
    assert.equal(h.run.getSnapshot().reopenRequired, true);
    assert.equal(h.run.getSnapshot().connection, "disconnected");
    assert.deepEqual(h.run.getSnapshot().native, before);
    h.run.connect();
    assert.equal(
      h.signal(),
      signal,
      "view retry must not reacquire a replacement owner",
    );
    assert.equal(signal?.aborted, true);
    await assert.rejects(
      h.run.configure({ reasoning: "low" }),
      /Wait for/,
    );
    assert.equal(calls, 1);
    assert.deepEqual(h.submissions, []);
    assert.deepEqual(h.cancellations, []);
  } finally {
    h.run.detach();
  }
});

test("overlap continuation retains rich input while model configuration is pending or unconfirmed", async () => {
  const h = harness();
  const overlap = { cwd: "/project", conversations: [{ id: "other-native" }] };
  const input = {
    text: "@review inspect",
    skill_mentions: [
      { name: "review", path: "/project/review/SKILL.md", start: 0, end: 7 },
    ],
    images: [{ mime_type: "image/png", data: "original-base64" }],
  };
  h.api.checkOverlap = async () => overlap;
  await h.start();
  const { text, ...extras } = input;
  await h.run.send(text, extras);
  const warning = structuredClone(h.run.getSnapshot().overlapWarning);
  let rejectConfiguration!: (reason: Error) => void;
  h.api.configure = async () =>
    await new Promise((_resolve, reject) => {
      rejectConfiguration = reject;
    });
  const configuration = h.run.configure({ reasoning: "high" });
  const failedConfiguration = assert.rejects(
    configuration,
    /Configuration reply lost/,
  );
  try {
    assert.equal(await h.run.continueOverlap(), false);
    assert.deepEqual(h.run.getSnapshot().overlapWarning, warning);
    rejectConfiguration(new Error("Configuration reply lost"));
    await failedConfiguration;
    assert.equal(h.run.getSnapshot().configurationUncertain, true);
    assert.equal(await h.run.continueOverlap(), false);
    assert.deepEqual(h.run.getSnapshot().overlapWarning, warning);
    assert.deepEqual(h.submissions, []);
    h.run.connect();
    await h.start();
    assert.equal(await h.run.continueOverlap(), true);
    assert.deepEqual(h.submissions, [
      { id: "conversation", key: "key", ...input, overlapConfirmed: true },
    ]);
  } finally {
    rejectConfiguration(new Error("Configuration reply lost"));
    await failedConfiguration;
    h.run.detach();
  }
});

test("configuration submissions are serialized while active native work remains usable", async () => {
  const h = harness();
  await h.start(native("request"));
  let settle!: () => void;
  h.api.configure = async () => {
    await new Promise<void>((resolve) => {
      settle = resolve;
    });
    return native().configuration;
  };
  const pending = h.run.configure({ reasoning: "medium" });
  assert.equal(h.run.getSnapshot().configuring, true);
  await assert.rejects(h.run.configure({ reasoning: "high" }), /Wait for/);
  await h.run.stop();
  assert.equal(
    h.cancellations.length,
    1,
    "selection must never block exact cancellation",
  );
  settle();
  await pending;
  assert.equal(h.run.getSnapshot().configuring, false);
  assert.equal(h.run.getSnapshot().native?.active_request, "request");
  h.run.detach();
});

test("a reconnect overlapping configure cannot erase a later uncertain outcome", async () => {
  for (const failureBeforeCapture of [false, true]) {
    const h = harness();
    await h.start(native("request"));
    let rejectConfiguration!: (reason: Error) => void;
    let calls = 0;
    h.api.configure = async () => {
      calls++;
      await new Promise<void>((_resolve, reject) => {
        rejectConfiguration = reject;
      });
      return native().configuration;
    };
    const pending = h.run.configure({ provider: "other", model: "next" });
    const rejected = assert.rejects(pending, /Lost configuration response/);
    h.run.connect();
    if (!failureBeforeCapture) await h.start(native("request"));
    rejectConfiguration(new Error("Lost configuration response"));
    await rejected;
    if (failureBeforeCapture) await h.start(native("request"));
    assert.equal(h.run.getSnapshot().connection, "connected");
    assert.equal(
      h.run.getSnapshot().configurationUncertain,
      true,
      "a capture begun before the configure outcome cannot reconcile it",
    );
    await assert.rejects(
      h.run.send("Do not use an uncertain selection"),
      /Wait for/,
    );
    await assert.rejects(
      h.run.configure({ reasoning: "low" }),
      /Wait for/,
    );
    assert.equal(calls, 1);
    // Only a reconstruction started after that outcome permits further input.
    h.run.connect();
    await h.start(native("request"));
    assert.equal(h.run.getSnapshot().configurationUncertain, false);
    assert.equal(calls, 1);
    h.run.detach();
  }
});

test("delivery identity is durable before HTTP and survives reload without automatic replay", async () => {
  const h = harness();
  await h.start();
  h.api.submit = async (_id, key, text) => {
    const record = h.storage.getItem(storageName);
    assert.ok(record);
    assert.deepEqual(JSON.parse(record), {
      version: 2,
      conversation_id: "conversation",
      expected_route: { provider: "external", model: "model" },
      key,
      text,
    });
    h.submissions.push({ key, text });
    throw new Error("Lost delivery");
  };
  await h.run.send("Run only once");
  h.run.detach();
  const reopened = createCodingRun("conversation", h.api, () => "NEW-KEY", {
    storage: () => h.storage,
  });
  assert.deepEqual(reopened.getSnapshot().uncertainSubmission, {
    expected_route: { provider: "external", model: "model" },
    key: "key",
    text: "Run only once",
  });
  reopened.connect();
  await assert.rejects(reopened.retrySubmission(), /Wait for/);
  await h.start();
  assert.equal(
    h.submissions.length,
    1,
    "capture must not automatically replay input",
  );
  await reopened.retrySubmission();
  assert.deepEqual(h.submissions, [
    { key: "key", text: "Run only once" },
    { key: "key", text: "Run only once" },
  ]);
  const interrupted = native();
  interrupted.requests = [
    { id: "original", status: "interrupted", submission_key: "key" },
  ];
  await h.event({ type: "state", state: interrupted });
  assert.equal(reopened.getSnapshot().uncertainSubmission, null);
  assert.equal(h.storage.getItem(storageName), null);
  assert.equal(reopened.getSnapshot().acceptedSubmissionKey, "key");
  assert.match(
    codingRunLabel(reopened.getSnapshot()),
    /explicit continuation required/,
  );
  assert.equal(
    h.submissions.length,
    2,
    "delivery recovery is not process continuation",
  );
  reopened.detach();
});

test("accepted lost ACK is reconciled by fresh captured native history after restart", async () => {
  const h = harness();
  await h.start();
  h.setSubmitError(new Error("ACK lost"));
  await h.run.send("Accepted");
  h.run.detach();
  const reopened = createCodingRun("conversation", h.api, () => "different", {
    storage: () => h.storage,
  });
  reopened.connect();
  await h.start(native("original-request"));
  assert.equal(reopened.getSnapshot().uncertainSubmission, null);
  assert.equal(h.storage.getItem(storageName), null);
  assert.equal(h.submissions.length, 1);
  assert.equal(reopened.getSnapshot().acceptedSubmissionKey, "key");
  reopened.detach();
});

test("storage load/write/readback/corruption failures fail closed before prompt delivery", async () => {
  for (const failure of ["load", "write", "readback", "corrupt"]) {
    const storage = memorySubmissionStorage();
    if (failure === "load")
      storage.getItem = () => {
        throw new Error("Disabled");
      };
    if (failure === "write")
      storage.setItem = () => {
        throw new Error("Quota");
      };
    if (failure === "readback") storage.setItem = () => {};
    if (failure === "corrupt") storage.setItem(storageName, "{broken");
    const h = harness(storage);
    await h.start();
    if (h.run.getSnapshot().storageError)
      await assert.rejects(h.run.send("Must not run"));
    else await h.run.send("Must not run");
    assert.equal(h.submissions.length, 0, failure);
    assert.match(h.run.getSnapshot().storageError ?? "", /storage unavailable/);
    h.run.detach();
  }
});

test("failed pending cleanup prevents new input even after accepted delivery", async () => {
  const storage = memorySubmissionStorage();
  storage.removeItem = () => {
    throw new Error("Storage locked");
  };
  const h = harness(storage);
  await h.start();
  await h.run.send("Accepted");
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "key");
  assert.match(h.run.getSnapshot().storageError ?? "", /Sending is disabled/);
  await assert.rejects(h.run.send("New copy"), /still checking/);
  assert.equal(h.submissions.length, 1);
  h.run.detach();
});

test("automatic reconnect keeps disconnect banner until delayed history capture completes", async () => {
  const attempts: number[] = [];
  const h = harness(memorySubmissionStorage(), (attempt) => {
    attempts.push(attempt);
    return 0;
  });
  await h.start(native("running"));
  const firstSignal = h.signal();
  h.failWatch(new Error("Lost stream"));
  await tick();
  assert.equal(h.run.getSnapshot().disconnected, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(firstSignal?.aborted, true);
  assert.notEqual(h.signal(), firstSignal);
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(h.run.getSnapshot().disconnected, true);
  const release = h.holdHistory();
  const capture = h.start(native("running"));
  assert.equal(h.run.getSnapshot().disconnected, true);
  assert.equal(h.run.getSnapshot().connection, "loading");
  release();
  await capture;
  assert.equal(h.run.getSnapshot().disconnected, false);
  assert.equal(h.run.getSnapshot().connection, "connected");
  assert.deepEqual(attempts, [0]);
  assert.equal(h.submissions.length, 0);
  assert.equal(h.cancellations.length, 0);
  h.run.detach();
});

test("repeated reconnect failures back off until capture and detach cancels scheduled attempts", async () => {
  const attempts: number[] = [];
  const h = harness(memorySubmissionStorage(), (attempt) => {
    attempts.push(attempt);
    return 5;
  });
  h.failWatch(new Error("Offline"));
  await new Promise((resolve) => setTimeout(resolve, 15));
  h.failWatch(new Error("Still offline"));
  await tick();
  assert.deepEqual(attempts, [0, 1]);
  h.run.detach();
  const detachedSignal = h.signal();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(h.signal(), detachedSignal);
  assert.equal(detachedSignal?.aborted, true);
});

test("uncertain Stop must inspect fresh capture before offering explicit same-request retry", async () => {
  const h = harness();
  await h.start(native("exact"));
  h.api.cancel = async (id, request) => {
    h.cancellations.push({ id, request });
    throw new Error("Cancel ACK lost");
  };
  await h.run.stop();
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(h.run.getSnapshot().reconcilingAction, "exact");
  await h.run.stop();
  assert.equal(h.cancellations.length, 1);
  const release = h.holdHistory();
  const capture = h.start(native("exact"));
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(
    h.run.getSnapshot().retryStop,
    null,
    "unfinished capture is not a retry decision",
  );
  await h.run.stop();
  assert.equal(h.cancellations.length, 1);
  release();
  await capture;
  assert.equal(h.run.getSnapshot().retryStop, "exact");
  assert.equal(h.run.getSnapshot().stopping, null);
  assert.match(h.run.getSnapshot().error ?? "", /Press Stop again/);
  assert.equal(h.cancellations.length, 1, "never automatically replay Stop");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [
    { id: "conversation", request: "exact" },
    { id: "conversation", request: "exact" },
  ]);
  const settled = native("other");
  settled.requests.push({
    id: "exact",
    status: "cancelled",
    submission_key: null,
  });
  await h.start(settled);
  assert.equal(h.run.getSnapshot().retryStop, null);
  assert.equal(h.run.getSnapshot().stopping, null);
  assert.equal(h.run.getSnapshot().reconcilingAction, null);
  assert.equal(
    h.cancellations.length,
    2,
    "fresh view cannot substitute another cancellation target",
  );
  h.run.detach();
});

test("reset hides old provisional rows while capture is unfinished, and reopened tools are historical", async () => {
  const h = harness();
  await h.start();
  await h.event({
    type: "activity",
    rows: [{ id: "partial", kind: "assistant", text: "Old" }],
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.api.readEntries = async (_id, cut) => {
    await gate;
    return {
      cut,
      rows: [{ id: "saved-tool", kind: "tool" }],
      older: false,
      newer: false,
      first_id: "saved-tool",
      last_id: "saved-tool",
    };
  };
  const reset = h.event({
    type: "reset",
    state: native(),
    root: { cut: { journal: "root", leaf: "new" }, live_invocations: [] },
  });
  assert.deepEqual(h.run.getSnapshot().rows, []);
  assert.equal(h.run.getSnapshot().connection, "loading");
  release();
  await reset;
  assert.equal(h.run.getSnapshot().rows[0].historical, true);
  assert.equal(h.run.getSnapshot().connection, "connected");
  h.run.detach();
});

test("nonprogressing older history keeps omission actionable instead of presenting completion", async () => {
  const h = harness();
  h.api.readEntries = async (_id, cut, anchor) => ({
    cut,
    rows:
      anchor === "latest"
        ? [{ id: "first", entry_id: "first", kind: "user" }]
        : [],
    older: true,
    newer: anchor !== "latest",
    first_id: "first",
    last_id: "first",
  });
  await h.start();
  await h.run.loadEarlier();
  assert.equal(h.run.getSnapshot().older, true);
  assert.equal(h.run.getSnapshot().viewingEarlier, false);
  assert.match(
    h.run.getSnapshot().error ?? "",
    /couldn't load earlier messages.*Try again/,
  );
  h.run.detach();
});

test("persisted pending identities are conversation-scoped and delayed reset never replays them", async () => {
  const h = harness();
  h.storage.setItem(
    pendingSubmissionStorageKey("other"),
    JSON.stringify({
      version: 2,
      conversation_id: "other",
      key: "other-key",
      text: "Other prompt",
    }),
  );
  await h.start();
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  h.setSubmitError(new Error("Lost response"));
  await h.run.send("Pending here");
  const releaseStale = h.holdHistory();
  const staleCapture = h.start(native("accepted"));
  h.run.connect();
  releaseStale();
  await assert.rejects(staleCapture, { name: "AbortError" });
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "key");
  assert.equal(h.run.getSnapshot().acceptedSubmissionKey, undefined);
  assert.notEqual(h.storage.getItem(storageName), null);
  const release = h.holdHistory();
  const reset = h.event({
    type: "reset",
    state: native("accepted"),
    root: { cut: { journal: "root", leaf: "recovery" }, live_invocations: [] },
  });
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "key");
  assert.equal(h.run.getSnapshot().acceptedSubmissionKey, undefined);
  assert.notEqual(h.storage.getItem(storageName), null);
  await assert.rejects(h.run.retrySubmission(), /Wait for/);
  assert.equal(h.submissions.length, 1);
  release();
  await reset;
  assert.equal(h.run.getSnapshot().connection, "connected");
  assert.equal(h.run.getSnapshot().acceptedSubmissionKey, "key");
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  assert.equal(h.storage.getItem(storageName), null);
  assert.notEqual(
    h.storage.getItem(pendingSubmissionStorageKey("other")),
    null,
  );
  assert.equal(h.submissions.length, 1);
  h.run.detach();
});

test("disconnect banner is retained while reconnect captured history reads are outstanding", async () => {
  const h = harness();
  await h.start();
  h.failWatch(new Error("Stream lost"));
  await tick();
  h.run.connect();
  const release = h.holdHistory();
  const capture = h.start();
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(h.run.getSnapshot().disconnected, true);
  release();
  await capture;
  assert.equal(h.run.getSnapshot().disconnected, false);
  h.run.detach();
});

test("a closed native view requires deliberate reopen instead of automatic owner restart", async () => {
  const attempts: number[] = [];
  const h = harness(memorySubmissionStorage(), (attempt) => {
    attempts.push(attempt);
    return 0;
  });
  await h.start();
  h.failWatch(
    Object.assign(new Error("Native view closed. Reopen."), {
      requiresReopen: true,
    }),
  );
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.run.getSnapshot().reopenRequired, true);
  assert.equal(h.run.getSnapshot().disconnected, true);
  assert.deepEqual(attempts, []);
  const closedSignal = h.signal();
  h.run.connect();
  assert.equal(
    h.signal(),
    closedSignal,
    "manual reconnect cannot repair an owner requiring deliberate reopen",
  );
  assert.equal(closedSignal?.aborted, true);
  h.run.detach();
});

test("saved tool result replaces a provisional invocation without duplicate or live historical rows", async () => {
  const h = harness();
  await h.start();
  const tool = {
    invocation_id: "invocation",
    call_id: "call",
    request_id: "request",
    name: "shell",
    title: "Run shell",
    status: "running",
    output: "Partial",
    clipped: false,
    quiet: false,
    row_group: null,
  };
  await h.event({
    type: "activity",
    rows: [{ id: "live-tool", kind: "tool", tool }],
  });
  h.setRows([
    {
      id: "saved-tool",
      kind: "tool",
      entry_id: "saved-tool",
      tool: { ...tool, status: "completed", output: "Saved result" },
    },
  ]);
  await h.event({
    type: "checkpoint",
    cut: { journal: "root", leaf: "cut2" },
    live_invocations: ["invocation"],
  });
  assert.equal(h.run.getSnapshot().rows.length, 1);
  assert.equal(h.run.getSnapshot().rows[0].tool?.output, "Saved result");
  assert.equal(h.run.getSnapshot().rows[0].tool?.status, "completed");
  h.run.connect();
  await h.start();
  assert.equal(h.run.getSnapshot().rows.length, 1);
  assert.equal(h.run.getSnapshot().rows[0].historical, true);
  h.run.detach();
});

test("saved invocation start at a checkpoint preserves the exact live running tool", async () => {
  const h = harness();
  await h.start(native("request"));
  const tool = {
    invocation_id: "invocation",
    call_id: "call",
    request_id: "request",
    name: "shell",
    title: "Run shell",
    status: "running",
    output: "",
    clipped: false,
    quiet: false,
    row_group: null,
    historical: false,
  };
  await h.event({
    type: "activity",
    rows: [{ id: "live-tool", kind: "tool", tool }],
  });
  h.setRows([
    {
      id: "saved-start",
      entry_id: "saved-start",
      kind: "tool",
      historical: true,
      tool: { ...tool, status: "saved", historical: true },
    },
  ]);
  await h.event({
    type: "checkpoint",
    cut: { journal: "root", leaf: "cut2" },
    live_invocations: ["invocation"],
  });
  const rows = h.run.getSnapshot().rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool?.status, "running");
  assert.equal(rows[0].tool?.historical, false);
  assert.notEqual(rows[0].historical, true);
  assert.equal(rows[0].entry_id, "saved-start");
  h.run.detach();
});

for (const status of ["saved", "completed", "failed"]) {
  test(`capture reconciles ${status} tool rows with authoritative live invocation IDs`, async () => {
    const h = harness();
    h.setRows([
      {
        id: "saved-start",
        entry_id: "saved-start",
        kind: "tool",
        historical: true,
        tool: {
          invocation_id: "invocation",
          call_id: "call",
          request_id: "request",
          name: "shell",
          title: "Run shell",
          status,
          output: "",
          clipped: false,
          quiet: false,
          row_group: null,
          historical: true,
        },
      },
    ]);
    await h.event({
      type: "start",
      state: native("request"),
      root: {
        cut: { journal: "root", leaf: "cut1" },
        live_invocations: ["invocation"],
      },
    });
    const row = h.run.getSnapshot().rows[0];
    assert.equal(row.tool?.status, status === "saved" ? "running" : status);
    assert.equal(row.tool?.historical, status !== "saved");
    assert.equal(row.historical, status !== "saved");
    await h.event({
      type: "checkpoint",
      cut: { journal: "root", leaf: "cut1" },
      live_invocations: [],
    });
    assert.equal(h.run.getSnapshot().rows[0].tool?.status, status);
    assert.equal(h.run.getSnapshot().rows[0].historical, true);
    h.run.detach();
  });
}

test("oversized older entry remains complete and supports newer navigation", async () => {
  const h = harness();
  const text = "x".repeat(2 * 1024 * 1024 + 1);
  h.api.readEntries = async (_id, cut, anchor) => {
    const entry = anchor === "latest" ? "row" : "older-row";
    return {
      cut,
      rows: [
        {
          id: entry,
          entry_id: entry,
          kind: "assistant",
          text: anchor === "latest" ? "Saved" : text,
        },
      ],
      older: false,
      newer: anchor !== "latest",
      first_id: entry,
      last_id: entry,
      ...(anchor === "latest" ? { older: true } : {}),
    };
  };
  await h.start();
  await h.run.loadEarlier();
  assert.equal(h.run.getSnapshot().viewingEarlier, true);
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.id),
    ["older-row"],
  );
  assert.equal(h.run.getSnapshot().rows[0].text, text);
  assert.equal(h.run.getSnapshot().newer, true);
  assert.equal(h.run.getSnapshot().error, null);
  h.run.detach();
});

test("structured diffs cannot bypass the earlier-history presentation budget", async () => {
  const h = harness();
  const large: CodingRow = {
    id: "large",
    kind: "tool",
    tool: {
      invocation_id: "large-invocation",
      call_id: "large-call",
      request_id: null,
      name: "edit_file",
      title: "Edit",
      status: "saved",
      output: "Public",
      clipped: false,
      quiet: false,
      row_group: null,
      output_profile: {
        kind: "file_change",
        truncated: true,
        files: [
          {
            path: "large.txt",
            status: "updated",
            additions: null,
            deletions: null,
            binary: false,
            partial: true,
            truncated: true,
            hunks: [
              {
                lines: [
                  {
                    old_line: null,
                    new_line: 1,
                    kind: "added",
                    content: "x".repeat(2 * 1024 * 1024),
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  };
  h.api.readEntries = async (_id, cut, anchor) => ({
    cut,
    rows:
      anchor === "latest"
        ? [{ id: "saved", kind: "assistant", text: "Saved" }]
        : [large],
    older: true,
    newer: anchor !== "latest",
    first_id: "saved",
    last_id: "saved",
  });
  await h.start();
  await h.run.loadEarlier();
  assert.equal(h.run.getSnapshot().viewingEarlier, false);
  assert.equal(h.run.getSnapshot().rows[0].text, "Saved");
  assert.match(h.run.getSnapshot().error ?? "", /couldn't load earlier messages/);
  h.run.detach();
});

test("uncertain Stop does not offer retry while terminal request still holds cleanup admission", async () => {
  const h = harness();
  await h.start(native("exact"));
  h.api.cancel = async () => {
    throw new Error("Lost cancellation ACK");
  };
  await h.run.stop();
  const cleanup = native("exact");
  cleanup.requests[0].status = "cancelled";
  await h.start(cleanup);
  assert.equal(h.run.getSnapshot().stopping, "exact");
  assert.equal(h.run.getSnapshot().retryStop, null);
  await assert.rejects(h.run.send("Do not bypass cleanup"), /Wait for/);
  await h.event({
    type: "completed",
    request_id: "exact",
    stop_reason: "cancelled",
    error: null,
  });
  assert.equal(h.run.getSnapshot().stopping, null);
  assert.equal(h.run.getSnapshot().error, null);
  h.run.detach();
});

test("typed repeated file effects preserve invocation, call and file identities across captured replay", async () => {
  const h = harness();
  const edits: CodingRow[] = ["first", "second"].map((id) => ({
    id: `entry-${id}`,
    entry_id: `entry-${id}`,
    request_id: "exact-request",
    kind: "tool",
    tool: {
      invocation_id: `invocation-${id}`,
      call_id: `call-${id}`,
      request_id: "exact-request",
      name: "edit_file",
      title: "Edit file",
      status: "completed",
      output: `Actual ${id} output`,
      clipped: false,
      quiet: false,
      row_group: null,
      historical: true,
      output_profile: {
        kind: "file_change",
        truncated: false,
        files: [
          {
            path: "same.txt",
            status: "updated",
            additions: null,
            deletions: 1,
            binary: false,
            partial: true,
            truncated: false,
            unavailable: false,
            hunks: [
              {
                lines: [
                  { old_line: null, new_line: 1, kind: "added", content: id },
                ],
              },
            ],
          },
        ],
      },
    },
  }));
  await h.start(native("exact-request"));
  await h.event({
    type: "activity",
    rows: edits.map((row) => ({
      ...row,
      entry_id: null,
      tool: { ...row.tool, historical: false },
    })),
  });
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.tool?.call_id),
    ["call-first", "call-second"],
  );
  h.setRows(edits);
  await h.event({
    type: "checkpoint",
    cut: { journal: "root", leaf: "cut2" },
    live_invocations: [],
  });
  assert.equal(h.run.getSnapshot().rows.length, 2);
  const profiles = h.run
    .getSnapshot()
    .rows.map((row) => row.tool?.output_profile);
  await h.event({
    type: "reset",
    state: native(),
    root: { cut: { journal: "root", leaf: "cut2" }, live_invocations: [] },
  });
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.tool?.output_profile),
    profiles,
  );
  assert.deepEqual(
    h.run.getSnapshot().rows.map((row) => row.tool?.invocation_id),
    ["invocation-first", "invocation-second"],
  );
  assert.ok(h.run.getSnapshot().rows.every((row) => row.historical));
  assert.equal(h.run.getSnapshot().native?.active_request, null);
  assert.equal(codingRunLabel(h.run.getSnapshot()), "Ready");
  h.run.detach();
});

for (const rejected of [false, true]) {
  test(`detached late Stop ${rejected ? "rejection" : "refusal"} cannot resurrect a native watcher`, async () => {
    const h = harness();
    await h.start(native("exact"));
    const originalWatch = h.api.watch;
    let watches = 1;
    h.api.watch = async (...args) => {
      watches++;
      return originalWatch(...args);
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.api.cancel = async (id, request) => {
      await gate;
      if (rejected) throw new Error("Late cancellation ACK lost");
      return {
        conversation_id: id,
        request_id: request,
        cancel_requested: false,
      };
    };
    const stopping = h.run.stop();
    const previousSignal = h.signal();
    h.run.detach();
    const detached = h.run.getSnapshot();
    release();
    await stopping;
    await new Promise((resolve) => setImmediate(resolve));
    try {
      assert.equal(
        watches,
        1,
        "late replies must not reconnect an abandoned view",
      );
      assert.equal(h.signal(), previousSignal);
      assert.equal(previousSignal?.aborted, true);
      assert.equal(
        h.run.getSnapshot(),
        detached,
        "no stale post-detach reconciliation updates",
      );
    } finally {
      h.run.detach();
    }
  });
}

test("restored interrupted request preserves unavailable model identity and only explicit continuation admits a fresh key", async () => {
  const h = harness();
  const interrupted = native();
  interrupted.configuration.provider = "removed-provider";
  interrupted.configuration.model = "unavailable-saved-model";
  interrupted.requests = [
    {
      id: "original-accepted",
      status: "interrupted",
      submission_key: "original-key",
    },
  ];
  h.setRows([{ id: "history", kind: "assistant", text: "Partial saved work" }]);
  await h.start(interrupted);
  assert.match(codingRunLabel(h.run.getSnapshot()), /^Interrupted/);
  assert.equal(codingCanContinue(h.run.getSnapshot()), true);
  assert.deepEqual(h.submissions, [], "capture does not auto-submit or replay");
  assert.equal(
    h.run.getSnapshot().native?.configuration.model,
    "unavailable-saved-model",
  );
  await h.run.continueInterruptedWork();
  assert.deepEqual(h.submissions, [
    {
      id: "conversation",
      key: "key",
      text: "Continue the interrupted work from request original-accepted. Review saved history and the current project state first; do not blindly repeat commands or assume prior actions completed.",
    },
  ]);
  assert.notEqual((h.submissions[0] as { key: string }).key, "original-key");
  await h.run.continueInterruptedWork();
  assert.equal(
    h.submissions.length,
    1,
    "late native state does not permit a duplicate continuation",
  );
  assert.equal(h.run.getSnapshot().rows[0].text, "Partial saved work");
  await h.event({ type: "state", state: interrupted });
  assert.equal(h.run.getSnapshot().continuationRequested, "original-accepted");
  assert.equal(codingCanContinue(h.run.getSnapshot()), false);
  const finished = native("request");
  finished.active_request = null;
  finished.requests[0].status = "completed";
  await h.event({ type: "state", state: finished });
  assert.equal(h.run.getSnapshot().continuationRequested, null);
  h.run.detach();
});

test("Continue waits for send readiness and can retry after a definite rejection", async () => {
  const h = harness();
  const interrupted = native();
  interrupted.requests = [{ id: "old", status: "interrupted", submission_key: "old-key" }];
  await h.start(interrupted);
  const ready = h.run.getSnapshot();
  assert.equal(codingCanContinue({ ...ready, configuring: true }), false);
  assert.equal(codingCanContinue({ ...ready, commandBusy: true }), false);
  h.setSubmitError(Object.assign(new Error("Rejected"), { admissionRejected: true }));
  await h.run.continueInterruptedWork();
  assert.equal(codingCanContinue(h.run.getSnapshot()), true);
  assert.equal(h.run.getSnapshot().rejectedSubmission ?? null, null);
  assert.equal(h.run.getSnapshot().error, "Rejected");
  h.run.detach();
});

test("Continue preflight failures do not create an editable draft", async () => {
  for (const fault of ["disabled", "permissions", "storage", "detach", "disable on save"]) {
    let disabled = fault === "disabled";
    const guarded = fault === "permissions" ? guardedRun() : null;
    const h = guarded ?? harness(undefined, undefined, () => disabled ? [{ id: "example" }] : []);
    const interrupted = native();
    interrupted.configuration.provider = "studio-connection-example";
    interrupted.requests = [{ id: "old", status: "interrupted", submission_key: "old-key" }];
    await h.start(interrupted);
    if (guarded) {
      await guarded.run.refreshTerminalPermissions();
      guarded.policy.edits = "allow";
    }
    const save = h.storage.setItem.bind(h.storage);
    h.storage.setItem = (name, value) => {
      if (fault === "storage") throw new Error("Storage full");
      save(name, value);
      if (fault === "detach") h.run.detach();
      if (fault === "disable on save") disabled = true;
    };
    await h.run.continueInterruptedWork();
    assert.ok(h.run.getSnapshot().error || h.run.getSnapshot().storageError, fault);
    assert.deepEqual(h.submissions, [], fault);
    assert.equal(h.run.getSnapshot().rejectedSubmission ?? null, null, fault);
    h.run.detach();
  }
});

test("Continue preserves an earlier unsent draft on cancellation and rejection", async () => {
  const h = harness();
  const interrupted = native();
  interrupted.requests = [{ id: "old", status: "interrupted", submission_key: "old-key" }];
  await h.start(interrupted);
  const draft = { text: "Keep this edit" };
  h.run.retainUnsent(draft, new Error("Busy"));
  h.setSubmitError(new CodingOverlapError(overlap));
  await h.run.continueInterruptedWork();
  assert.ok(h.run.getSnapshot().overlapWarning);
  h.run.cancelOverlap();
  assert.deepEqual(h.run.getSnapshot().rejectedSubmission, draft);
  await h.run.continueInterruptedWork();
  h.setSubmitError(Object.assign(new Error("Rejected"), { admissionRejected: true }));
  await h.run.continueOverlap();
  assert.equal(h.run.getSnapshot().error, "Rejected");
  assert.deepEqual(h.run.getSnapshot().rejectedSubmission, draft);
  assert.equal(codingCanContinue(h.run.getSnapshot()), true);
  h.run.detach();
});

test("Continue retries after reload without restoring the generated prompt on refusal", async () => {
  const h = harness();
  const interrupted = native();
  interrupted.requests = [{ id: "old", status: "interrupted", submission_key: "old-key" }];
  await h.start(interrupted);
  h.setSubmitError(new Error("Response lost"));
  await h.run.continueInterruptedWork();
  h.run.detach();
  const reopened = harness(h.storage);
  await reopened.start(interrupted);
  assert.equal(codingCanContinue(reopened.run.getSnapshot()), false);
  reopened.setSubmitError(Object.assign(new Error("Refused"), { admissionRejected: true }));
  await reopened.run.retrySubmission();
  assert.deepEqual(reopened.submissions, h.submissions);
  assert.equal(reopened.run.getSnapshot().error, "Refused");
  assert.equal(reopened.run.getSnapshot().rejectedSubmission ?? null, null);
  assert.equal(codingCanContinue(reopened.run.getSnapshot()), true);
  reopened.run.detach();
});

test("Continue stays locked when retry is accepted before the native state changes", async () => {
  const h = harness();
  const interrupted = native();
  interrupted.requests = [{ id: "old", status: "interrupted", submission_key: "old-key" }];
  await h.start(interrupted);
  h.setSubmitError(new Error("Lost response"));
  await h.run.continueInterruptedWork();
  assert.equal(codingCanContinue(h.run.getSnapshot()), false);
  h.setSubmitError(null);
  await h.run.retrySubmission();
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  await h.run.continueInterruptedWork();
  assert.equal(h.submissions.length, 2);
  h.run.detach();
});

test("clean stop and incomplete native cleanup never enable interrupted continuation", async () => {
  const h = harness();
  const stopped = native();
  stopped.requests = [
    { id: "stopped", status: "cancelled", submission_key: "old" },
  ];
  await h.start(stopped);
  await h.run.continueInterruptedWork();
  assert.match(codingRunLabel(h.run.getSnapshot()), /^Stopped/);
  assert.equal(codingCanContinue(h.run.getSnapshot()), false);
  const draining = native("interrupted");
  draining.requests[0].status = "interrupted";
  await h.event({ type: "state", state: draining });
  await h.run.continueInterruptedWork();
  assert.equal(codingCanContinue(h.run.getSnapshot()), false);
  assert.deepEqual(h.submissions, []);
  h.run.detach();
});

test("same-key uncertain-delivery reconciliation remains distinct from new interrupted continuation", async () => {
  const h = harness();
  await h.start();
  h.setSubmitError(new Error("Lost acknowledgment"));
  await h.run.send("Original accepted work");
  await h.run.retrySubmission();
  assert.deepEqual(h.submissions, [
    { id: "conversation", key: "key", text: "Original accepted work" },
    { id: "conversation", key: "key", text: "Original accepted work" },
  ]);
  const interrupted = native();
  interrupted.requests = [
    { id: "original", status: "interrupted", submission_key: "key" },
  ];
  await h.start(interrupted);
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  assert.equal(h.run.getSnapshot().acceptedSubmissionKey, "key");
  assert.equal(
    h.submissions.length,
    2,
    "accepted interrupted recovery is not continuation",
  );
  h.run.detach();
});

test("runtime invalidation preserves native history and identity but never reconnects or submits until deliberate reopen", async () => {
  const h = harness();
  h.setRows([{ id: "saved", kind: "user", text: "Accepted prompt" }]);
  await h.start(native("accepted"));
  const previous = h.run.getSnapshot();
  const signal = h.signal();
  h.run.requireRuntimeReopen();
  assert.equal(signal?.aborted, true);
  assert.equal(h.run.getSnapshot().reopenRequired, true);
  assert.equal(h.run.getSnapshot().connection, "disconnected");
  assert.equal(h.run.getSnapshot().native, previous.native);
  assert.equal(h.run.getSnapshot().rows, previous.rows);
  assert.equal(
    h.run.getSnapshot().completion,
    null,
    "no fabricated clean completion",
  );
  h.run.connect();
  assert.equal(
    h.signal(),
    signal,
    "replacement does not automatically reopen or reconnect an old owner",
  );
  await h.run.continueInterruptedWork();
  assert.deepEqual(h.submissions, []);
  await assert.rejects(h.run.send("must deliberately reopen"), /Wait for/);
  h.run.detach();
});

test("stale-generation rejection of same-key retry requires reopen without erasing uncertain original acceptance", async () => {
  const h = harness();
  await h.start();
  h.setSubmitError(new Error("Original acceptance acknowledgment lost"));
  await h.run.send("Original work");
  h.setSubmitError(
    new CodingHttpError(
      409,
      "Stale runtime generation; deliberately reopen",
      true,
    ),
  );
  await h.run.retrySubmission();
  assert.deepEqual(h.submissions, [
    { id: "conversation", key: "key", text: "Original work" },
    { id: "conversation", key: "key", text: "Original work" },
  ]);
  assert.equal(h.run.getSnapshot().connection, "disconnected");
  assert.equal(h.run.getSnapshot().reopenRequired, true);
  assert.deepEqual(h.run.getSnapshot().uncertainSubmission, {
    expected_route: { provider: "external", model: "model" },
    key: "key",
    text: "Original work",
  });
  assert.ok(h.storage.getItem(pendingSubmissionStorageKey("conversation")));
  assert.match(
    h.run.getSnapshot().error ?? "",
    /check whether your message arrived/,
  );
  const signal = h.signal();
  h.run.connect();
  assert.equal(h.signal(), signal);
  await assert.rejects(h.run.retrySubmission(), /current step to finish/);
  assert.equal(
    h.submissions.length,
    2,
    "no accepted prompt was replayed against the replacement",
  );
  h.run.detach();
});

test("loss evidence during cancellation preserves the exact stopping target without automatically watching another owner", async () => {
  const h = harness();
  await h.start(native("exact-request"));
  h.api.cancel = async () => {
    throw new CodingHttpError(
      503,
      "Native process lost; deliberately reopen",
      true,
    );
  };
  const signal = h.signal();
  await h.run.stop();
  assert.equal(h.run.getSnapshot().stopping, "exact-request");
  assert.equal(h.run.getSnapshot().connection, "disconnected");
  assert.equal(h.run.getSnapshot().reopenRequired, true);
  assert.equal(signal?.aborted, true);
  assert.match(codingRunLabel(h.run.getSnapshot()), /stopping unconfirmed/);
  h.run.connect();
  assert.equal(h.signal(), signal);
  assert.equal(h.run.getSnapshot().completion, null);
  h.run.detach();
});

test("stale-generation earlier-history read requires reopen while retaining native history", async () => {
  const h = harness();
  h.api.readEntries = async (_id, cut) => ({
    cut,
    rows: [{ id: "saved", kind: "user", text: "Native history" }],
    older: true,
    newer: false,
    first_id: "saved",
    last_id: "saved",
  });
  await h.start();
  const saved = h.run.getSnapshot().rows;
  h.api.readEntries = async () => {
    throw new CodingHttpError(
      409,
      "Stale view generation; deliberately reopen",
      true,
    );
  };
  await h.run.loadEarlier();
  assert.equal(h.run.getSnapshot().reopenRequired, true);
  assert.equal(h.run.getSnapshot().loadingEarlier, false);
  assert.equal(h.run.getSnapshot().connection, "disconnected");
  assert.equal(h.run.getSnapshot().rows, saved);
  h.run.detach();
});

const overlap = {
  cwd: "/canonical/project",
  conversations: [{ id: "other-native-owner" }],
};

test("canonical overlap warning precedes prompt submission and durable pending identity; cancellation isolates other work", async () => {
  const h = harness();
  h.api.checkOverlap = async () => overlap;
  await h.start();
  await h.run.send("overlapping draft");
  assert.deepEqual(h.run.getSnapshot().overlapWarning, {
    route: native().configuration,
    key: "key",
    text: "overlapping draft",
    overlap,
  });
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  assert.equal(
    h.storage.getItem(pendingSubmissionStorageKey("conversation")),
    null,
  );
  assert.deepEqual(h.submissions, []);
  await assert.rejects(h.run.send("second draft"), /warning/);
  h.run.cancelOverlap();
  assert.equal(h.run.getSnapshot().overlapWarning, null);
  assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "overlapping draft");
  assert.deepEqual(h.submissions, []);
  assert.deepEqual(h.cancellations, []);
  h.run.detach();
});

test("explicit overlap continuation submits the same warned text/key once, without an optimistic transcript", async () => {
  const h = harness();
  h.api.checkOverlap = async () => overlap;
  await h.start();
  await h.run.send("intentional overlap");
  await Promise.all([h.run.continueOverlap(), h.run.continueOverlap()]);
  assert.deepEqual(h.submissions, [
    {
      id: "conversation",
      key: "key",
      text: "intentional overlap",
      overlapConfirmed: true,
    },
  ]);
  assert.equal(h.run.getSnapshot().overlapWarning, null);
  assert.deepEqual(h.run.getSnapshot().rows, []);
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  h.run.detach();
});

test("host pre-admission race refusal shows the warning, clears pending delivery, and preserves the original key", async () => {
  const h = harness();
  await h.start();
  h.setSubmitError(new CodingOverlapError(overlap));
  await h.run.send("race draft");
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  assert.equal(
    h.storage.getItem(pendingSubmissionStorageKey("conversation")),
    null,
  );
  assert.equal(h.run.getSnapshot().overlapWarning?.text, "race draft");
  h.setSubmitError(null);
  await h.run.continueOverlap();
  assert.deepEqual(h.submissions, [
    { id: "conversation", key: "key", text: "race draft" },
    {
      id: "conversation",
      key: "key",
      text: "race draft",
      overlapConfirmed: true,
    },
  ]);
  h.run.detach();
});

test("failed or superseded preflight never sends a prompt and keeps a known-unsent draft", async () => {
  for (const failure of [true, false]) {
    const h = harness();
    await h.start();
    let resolve!: (value: typeof overlap) => void;
    h.api.checkOverlap = failure
      ? async () => {
          throw new Error("native check unavailable");
        }
      : () =>
          new Promise((done) => {
            resolve = done;
          });
    const sending = h.run.send("do not lose draft");
    if (!failure) {
      h.run.detach();
      resolve(overlap);
    }
    await sending;
    assert.deepEqual(h.submissions, []);
    assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "do not lose draft");
    assert.equal(h.run.getSnapshot().submitting, false);
    assert.equal(h.run.getSnapshot().overlapWarning, null);
    h.run.detach();
  }
});

test("a follow-up retains its rich input, delivery choice and identity across a lost reply and reload", async () => {
  for (const delivery of ["steer", "queue"] as const) {
    const h = harness();
    const active = native("previous");
    active.requests[0].submission_key = "previous-key";
    await h.start(active);
    h.api.checkOverlap = async () => overlap;
    const text = "@lib inspect";
    const extras = { file_mentions: [{ path: "lib", kind: "file" as const, start: 0, end: 4 }] };
    assert.equal(await h.run.send(text, extras, delivery), false);
    h.setSubmitError(new Error("lost acknowledgement"));
    assert.equal(await h.run.continueOverlap(), false);
    h.run.detach();
    const reopened = harness(h.storage);
    await reopened.start(active);
    assert.equal(await reopened.run.retrySubmission(), true);
    assert.equal(reopened.run.getSnapshot().acceptedSubmission, null);
    const submission = { id: "conversation", key: "key", text, delivery, ...extras };
    assert.deepEqual(h.submissions, [{ ...submission, overlapConfirmed: true }]);
    assert.deepEqual(reopened.submissions, [submission]);
    reopened.run.detach();
  }
});

test("withdrawal uses only a pending follow-up id and leaves the active run running", async () => {
  const h = harness();
  const active = native("ongoing");
  const queued = { id: "later", status: "queued" as const, submission_key: "other",
    pending_follow_up: { delivery: "queue" as const, preview: "Run the tests" } };
  active.requests.push(queued);
  await h.start(active);
  const withdrawals: string[] = [];
  h.api.withdraw = async (_id, requestId) => {
    withdrawals.push(requestId);
    return { withdrawn: false };
  };
  assert.equal(await h.run.withdrawFollowUp("ongoing"), false);
  assert.equal(await h.run.withdrawFollowUp("later"), false);
  assert.deepEqual(withdrawals, ["later"]);
  assert.deepEqual(h.cancellations, []);
  assert.equal(h.run.getSnapshot().native?.active_request, "ongoing");
  h.run.detach();
});

test("uncertain prompt retries preserve deduplication without a fresh preflight or persisted overlap authority", async () => {
  const h = harness();
  await h.start();
  h.api.checkOverlap = async () => overlap;
  await h.run.send("warned uncertain input");
  h.setSubmitError(new Error("lost acknowledgement"));
  await h.run.continueOverlap();
  h.api.checkOverlap = async () => {
    throw new Error("retry must reach native keyed deduplication");
  };
  h.setSubmitError(null);
  await h.run.retrySubmission();
  assert.deepEqual(h.submissions, [
    {
      id: "conversation",
      key: "key",
      text: "warned uncertain input",
      overlapConfirmed: true,
    },
    { id: "conversation", key: "key", text: "warned uncertain input" },
  ]);
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  h.run.detach();
});

test("rich overlap confirmation and uncertain retry retain one exact input snapshot without persisting authority", async () => {
  const h = harness();
  h.api.checkOverlap = async () => overlap;
  await h.start();
  const extras = {
    skill_mentions: [
      { name: "review", path: "/project/review/SKILL.md", start: 0, end: 7 },
    ],
    images: [{ mime_type: "image/png", data: "original-base64" }],
  };
  const input = structuredClone({ text: "@review inspect", ...extras });
  assert.equal(await h.run.send(input.text, extras), false);
  extras.images[0].data = "edited-preview";
  extras.skill_mentions[0].path = "/changed/SKILL.md";
  assert.deepEqual(h.run.getSnapshot().overlapWarning, {
    route: native().configuration,
    key: "key",
    ...input,
    overlap,
  });
  h.setSubmitError(new Error("lost acknowledgement"));
  await h.run.continueOverlap();
  assert.deepEqual(h.run.getSnapshot().uncertainSubmission, {
    expected_route: { provider: "external", model: "model" },
    key: "key",
    ...input,
  });
  h.api.checkOverlap = async () => {
    throw new Error("retry must deduplicate natively");
  };
  h.setSubmitError(null);
  assert.equal(await h.run.retrySubmission(), true);
  assert.deepEqual(h.submissions, [
    { id: "conversation", key: "key", ...input, overlapConfirmed: true },
    { id: "conversation", key: "key", ...input },
  ]);
  h.run.detach();

  const cancelled = harness();
  cancelled.api.checkOverlap = async () => overlap;
  await cancelled.start();
  await cancelled.run.send(input.text, input);
  cancelled.run.cancelOverlap();
  assert.deepEqual(cancelled.run.getSnapshot().rejectedSubmission, input);
  assert.deepEqual(cancelled.submissions, []);
  cancelled.run.detach();
});

test("native capacity rejection after overlap continuation preserves the known-unsent prompt without replay", async () => {
  for (const status of [409, 429]) {
    const h = harness();
    await h.start();
    h.api.checkOverlap = async () => overlap;
    await h.run.send("retain this capacity-refused draft");
    h.setSubmitError(
      new CodingHttpError(
        status,
        "Native capacity is busy. Wait before retrying.",
      ),
    );
    await h.run.continueOverlap();
    assert.equal(
      h.run.getSnapshot().rejectedSubmission?.text,
      "retain this capacity-refused draft",
    );
    assert.match(h.run.getSnapshot().error ?? "", /capacity.*Wait/);
    assert.equal(h.run.getSnapshot().overlapWarning, null);
    assert.equal(h.run.getSnapshot().uncertainSubmission, null);
    assert.equal(
      h.storage.getItem(pendingSubmissionStorageKey("conversation")),
      null,
    );
    assert.equal(h.submissions.length, 1);
    assert.equal(h.cancellations.length, 0);
    h.run.detach();
  }
});

const lost = () => new Error("Studio lost the connection to this chat.");
const statuses = (
  active: string | null,
  ...requests: [string, string, string][]
): NativeState => ({
  ...native(active),
  requests: requests.map(([id, status, submission_key]) => ({
    id,
    status,
    submission_key,
  })) as NativeState["requests"],
});

test("a lost event stream keeps Stop on the exact last observed request; fresh native state settles it", async () => {
  const h = harness(memorySubmissionStorage(), () => 60_000);
  await h.start(native("R"));
  h.failWatch(lost());
  await tick();
  const disconnected = h.run.getSnapshot();
  assert.equal(disconnected.connection, "disconnected");
  assert.equal(codingStopTarget(disconnected), "R");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [{ id: "conversation", request: "R" }]);
  assert.equal(h.run.getSnapshot().stopping, "R");
  assert.match(codingRunLabel(h.run.getSnapshot()), /stopping unconfirmed/);
  h.run.connect();
  await h.start(statuses(null, ["R", "cancelled", "key"]));
  assert.equal(
    h.run.getSnapshot().stopping,
    null,
    "native settlement, not the ACK",
  );
  assert.equal(codingStopTarget(h.run.getSnapshot()), null);
  assert.equal(h.cancellations.length, 1, "Stop is never replayed");
  h.run.detach();
});

test("a delayed fresh view keeps Stop on the known request until native names another", async () => {
  const h = harness(memorySubmissionStorage(), () => 60_000);
  await h.start(native("R"));
  h.failWatch(lost());
  await tick();
  h.run.connect(); // The new stream is admitted but delivers nothing yet.
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(codingStopTarget(h.run.getSnapshot()), "R");
  await h.start(
    statuses("S", ["R", "completed", "key"], ["S", "running", "next"]),
  );
  assert.equal(codingStopTarget(h.run.getSnapshot()), "S");
  await h.run.stop();
  assert.deepEqual(
    h.cancellations,
    [{ id: "conversation", request: "S" }],
    "never the settled predecessor",
  );
  h.run.detach();
});

test("an observed completion retires the Stop target even if the stream drops before newer state", async () => {
  const h = harness(memorySubmissionStorage(), () => 60_000);
  await h.start(native("R"));
  await h.event({
    type: "completed",
    request_id: "R",
    stop_reason: "stop",
    error: null,
  });
  h.failWatch(lost());
  await tick();
  assert.equal(h.run.getSnapshot().native?.active_request, "R");
  assert.equal(codingStopTarget(h.run.getSnapshot()), null);
  await h.run.stop();
  assert.deepEqual(h.cancellations, []);
  h.run.detach();
});

for (const loss of ["runtime generation changed", "cancel requires reopen"]) {
  test(`owner loss (${loss}) retires the known Stop target without retargeting or replay`, async () => {
    const h = harness(memorySubmissionStorage(), () => 60_000);
    await h.start(native("R"));
    h.failWatch(lost());
    await tick();
    assert.equal(codingStopTarget(h.run.getSnapshot()), "R");
    if (loss === "runtime generation changed") {
      // CodingSurface calls this when runtime status reports another generation.
      h.run.requireRuntimeReopen();
    } else {
      h.api.cancel = async (id, request) => {
        h.cancellations.push({ id, request });
        throw new CodingHttpError(
          409,
          "This conversation belongs to an earlier runtime incarnation.",
          true,
        );
      };
      await h.run.stop();
    }
    const state = h.run.getSnapshot();
    assert.equal(state.reopenRequired, true);
    assert.equal(codingStopTarget(state), null);
    const attempts = h.cancellations.length;
    await h.run.stop();
    assert.equal(
      h.cancellations.length,
      attempts,
      "no cancel into another incarnation",
    );
    assert.equal(attempts, loss === "runtime generation changed" ? 0 : 1);
    h.run.detach();
  });
}

test("a view replaced by a pending same-owner reopen keeps Stop; a detached late reply changes nothing", async () => {
  const h = harness(memorySubmissionStorage(), () => 60_000);
  await h.start(native("R"));
  h.failWatch(
    Object.assign(new Error("The native view was replaced."), {
      viewInvalidated: true,
    }),
  );
  await tick();
  assert.equal(h.run.getSnapshot().connection, "loading");
  assert.equal(h.run.getSnapshot().reopenRequired, false);
  assert.equal(codingStopTarget(h.run.getSnapshot()), "R");
  let reply!: (value: { cancel_requested: boolean }) => void;
  h.api.cancel = async (id, request) => {
    h.cancellations.push({ id, request });
    const { cancel_requested } = await new Promise<{
      cancel_requested: boolean;
    }>((resolve) => {
      reply = resolve;
    });
    return { conversation_id: id, request_id: request, cancel_requested };
  };
  const stopping = h.run.stop();
  const signal = h.signal();
  h.run.detach(); // The reopened owner is published to a new surface.
  const detached = h.run.getSnapshot();
  reply({ cancel_requested: false });
  await stopping;
  await tick();
  assert.deepEqual(h.cancellations, [{ id: "conversation", request: "R" }]);
  assert.equal(signal?.aborted, true);
  assert.equal(h.signal(), signal, "no reconciliation watcher after detach");
  assert.equal(h.run.getSnapshot(), detached);
});

test("durable submission recovery survives a lost stream and Stop without replaying the prompt", async () => {
  const storage = memorySubmissionStorage();
  storage.setItem(
    storageName,
    JSON.stringify({
      version: 2,
      conversation_id: "conversation",
      key: "durable-key",
      text: "Durable prompt",
    }),
  );
  const h = harness(storage, () => 60_000);
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "durable-key");
  await h.start(statuses("R", ["R", "running", "earlier-key"]));
  h.failWatch(lost());
  await tick();
  assert.equal(codingStopTarget(h.run.getSnapshot()), "R");
  await h.run.stop();
  assert.deepEqual(h.cancellations, [{ id: "conversation", request: "R" }]);
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "durable-key");
  assert.notEqual(storage.getItem(storageName), null);
  h.run.connect();
  await h.start(
    statuses(
      null,
      ["R", "cancelled", "earlier-key"],
      ["D", "completed", "durable-key"],
    ),
  );
  const recovered = h.run.getSnapshot();
  assert.equal(recovered.stopping, null);
  assert.equal(recovered.uncertainSubmission, null);
  assert.equal(recovered.acceptedSubmissionKey, "durable-key");
  assert.equal(storage.getItem(storageName), null);
  assert.deepEqual(h.submissions, [], "recovery never resubmits");
  h.run.detach();
});

test("a saved result keeps its saved call's command argument", async () => {
  const h = harness();
  const tool = {
    invocation_id: "invocation",
    call_id: "call",
    request_id: "request",
    name: "shell",
    title: "Run command",
    status: "saved",
    output: "",
    clipped: false,
    quiet: false,
    row_group: null,
    historical: true,
  };
  h.setRows([
    {
      id: "entry:1",
      entry_id: "entry",
      kind: "tool",
      historical: true,
      tool: { ...tool, argument: "cargo test -p mimir" },
    },
    {
      id: "result",
      entry_id: "result",
      kind: "tool",
      historical: true,
      tool: { ...tool, status: "completed", output: "ok", argument: null },
    },
  ]);
  await h.start();
  const rows = h.run.getSnapshot().rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool?.status, "completed");
  assert.equal(rows[0].tool?.output, "ok");
  assert.equal(rows[0].tool?.argument, "cargo test -p mimir");
  h.run.detach();
});

test("accepted input remains visible while loading without inventing a transcript row", async () => {
  const h = harness();
  await h.start();
  await h.run.send("Please inspect the project");
  assert.equal(
    h.run.getSnapshot().acceptedSubmission?.input.text,
    "Please inspect the project",
  );
  assert.equal(h.run.getSnapshot().acceptedSubmission?.requestId, "request");
  assert.equal(h.run.getSnapshot().rows.length, 0);
  await h.event({
    type: "activity",
    rows: [
      {
        id: "native-user",
        kind: "user",
        text: "Please inspect the project",
        request_id: "request",
      },
    ],
  });
  assert.equal(h.run.getSnapshot().acceptedSubmission, null);
  assert.equal(h.run.getSnapshot().rows.length, 1);
  h.run.detach();
});

test("the permission notice stays in its chat until dismissed, even after a refresh", async () => {
  const notice = "This conversation's saved permissions could not be read.";
  let first = true;
  const h = harness(undefined, undefined, undefined, async (id) => {
    const show = first;
    first = false;
    return {
      conversation_id: id, terminal: "auto", edits: "ask", allow_edits_until_goal_ends: false,
      ...(show && { notice }),
    };
  });
  await h.start();
  await h.run.refreshTerminalPermissions();
  await h.run.refreshTerminalPermissions();
  assert.equal(h.run.getSnapshot().permissionNotice, notice);
  h.run.setPermissionNotice(null);
  await h.run.refreshTerminalPermissions();
  assert.equal(h.run.getSnapshot().permissionNotice, null);
});

function guardedRun() {
  const policy = { edits: "ask" as "ask" | "allow", allow_edits_until_goal_ends: false };
  const h = harness(undefined, undefined, undefined, async (id) => ({
    conversation_id: id, terminal: "auto", ...policy,
  }));
  return { ...h, policy };
}

test("edit preflight keeps unsent input on a permission change, including after overlap confirmation", async () => {
  for (const confirm of [false, true]) {
    const h = guardedRun();
    await h.start();
    await h.run.refreshTerminalPermissions();
    if (confirm) {
      h.api.checkOverlap = async () => overlap;
      await h.run.send("Review this diff");
      assert.ok(h.run.getSnapshot().overlapWarning);
    }
    h.policy.edits = "allow";
    assert.equal(await (confirm ? h.run.continueOverlap() : h.run.send("Review this diff")), false);
    assert.deepEqual(h.submissions, []);
    assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "Review this diff");
    assert.match(h.run.getSnapshot().error ?? "", /edit permissions changed/i);
    assert.equal(h.storage.getItem(storageName), null);
    h.run.detach();
  }
});

test("implementing a plan checks permissions without admitting a stale decision", async () => {
  const h = guardedRun();
  const plan = {
    id: "p", name: "Parser", revision: "v1", path: "plan.md",
    markdown: "Add a parser", status: "review_pending" as const,
  };
  let decisions = 0;
  h.api.decidePlan = async (id, current, decision) => {
    decisions++;
    return { conversation_id: id, plan_id: current.id, decision, request_id: null };
  };
  await h.start({ ...native(), plan });
  await h.run.refreshTerminalPermissions();
  h.policy.edits = "allow";
  await h.run.decidePlan(plan, "implement");
  assert.equal(decisions, 0);
  assert.match(h.run.getSnapshot().planControlError ?? "", /edit permissions changed/i);
  assert.equal(h.run.getSnapshot().planControl, null);
  await h.run.decidePlan(plan, "implement");
  assert.equal(decisions, 1);
  h.run.detach();
});

test("starting or resuming a goal checks edit grants, but pausing needs no grant", async () => {
  for (const action of ["start", "resume", "pause"] as const) {
    const h = guardedRun();
    const actions: string[] = [];
    h.api.changeGoal = async (id, change) => {
      actions.push(change.action);
      return { conversation_id: id, request_id: null };
    };
    await h.start({
      ...native(),
      goal_controls: { revision: "r", actions: [{ action, admitted: true, reason: null }] },
    });
    await h.run.refreshTerminalPermissions();
    h.policy.allow_edits_until_goal_ends = true;
    const result = await h.run.changeGoal({ action, revision: "r" });
    assert.equal(result, action === "pause");
    assert.deepEqual(actions, action === "pause" ? ["pause"] : []);
    if (!result) {
      assert.match(h.run.getSnapshot().goalNotice ?? "", /edit permissions changed/i);
      assert.equal(h.run.getSnapshot().goalChanging, null);
    }
    h.run.detach();
  }
});

test("another tab switching the model during permission checks cannot redirect plan or goal work", async () => {
  const plan = {
    id: "p", name: "Parser", revision: "v1", path: "plan.md",
    markdown: "Add a parser", status: "review_pending" as const,
  };
  for (const action of ["implement", "implement_fresh", "start", "resume"] as const) {
    for (const change of ["provider", "model", "disabled", "unchanged"] as const) {
      const expected = { provider: change === "disabled" ? "studio-connection-p" : "studio-local", model: "Q4" };
      const disabled: { id: string }[] = [];
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const calls: unknown[] = [];
      let checking = false;
      const h = harness(undefined, undefined, () => disabled, async (id) => {
        checking = true;
        await waiting;
        return { conversation_id: id, terminal: "auto", edits: "ask", allow_edits_until_goal_ends: false };
      });
      h.api.decidePlan = async (id, current, decision, route) => {
        calls.push(route);
        return { conversation_id: id, plan_id: current.id, decision, request_id: null };
      };
      h.api.changeGoal = async (id, _change, route) => {
        calls.push(route);
        return { conversation_id: id, request_id: null };
      };
      const snapshot = native();
      Object.assign(snapshot.configuration, expected);
      if (action === "start" || action === "resume")
        snapshot.goal_controls = { revision: "r", actions: [{ action, admitted: true, reason: null }] };
      else snapshot.plan = plan;
      await h.start(snapshot);
      const pending = action === "start" || action === "resume"
        ? h.run.changeGoal({ action, revision: "r", ...(action === "start" && { objective: "work" }) })
        : h.run.decidePlan(plan, action);
      assert.equal(checking, true);
      assert.deepEqual(calls, []);
      if (change === "disabled") disabled.push({ id: "p" });
      else if (change !== "unchanged") await h.event({
        type: "state",
        state: { ...snapshot, configuration: { ...snapshot.configuration, [change]: "cloud" } },
      });
      release();
      await pending;
      assert.deepEqual(calls, change === "unchanged" ? [expected] : [], action);
      if (change !== "unchanged") {
        const state = h.run.getSnapshot();
        assert.match(state.planControlError || state.goalNotice || "", /model changed|disabled/i);
        assert.equal(state.planControl, null);
        assert.equal(state.goalChanging, null);
      }
      h.run.detach();
    }
  }
});

test("a goal carried from the landing cannot start on a replacement model", async () => {
  const h = harness();
  let called = false;
  h.api.changeGoal = async () => { called = true; throw new Error("unexpected goal"); };
  await h.start({
    ...native(),
    goal_controls: { revision: "r", actions: [{ action: "start", admitted: true, reason: null }] },
  });
  const result = await h.run.changeGoal(
    { action: "start", revision: "r", objective: "work" },
    { provider: "studio-local", model: "model" },
  );
  assert.equal(result, false);
  assert.equal(called, false);
  assert.match(h.run.getSnapshot().goalNotice ?? "", /model changed/i);
  h.run.detach();
});

test("a reconnect while checking a plan cannot implement or leave its controls stuck", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const h = harness(undefined, undefined, undefined, async (id) => {
    await waiting;
    return { conversation_id: id, terminal: "auto", edits: "ask", allow_edits_until_goal_ends: false };
  });
  const plan = {
    id: "p", name: "Parser", revision: "v1", path: "plan.md",
    markdown: "Add a parser", status: "review_pending" as const,
  };
  let admitted = false;
  h.api.decidePlan = async () => { admitted = true; throw new Error("Unexpected admission"); };
  await h.start({ ...native(), plan });
  const decision = h.run.decidePlan(plan, "implement");
  h.run.connect();
  await h.start({ ...native(), plan });
  release();
  await decision;
  assert.equal(admitted, false);
  assert.equal(h.run.getSnapshot().planControl, null);
  assert.match(h.run.getSnapshot().planControlError ?? "", /reconnected/);
  h.run.detach();
});

test("a previously unseen grant stays unconfirmed if it arrives during the overlap check", async () => {
  const h = guardedRun();
  await h.start();
  h.api.checkOverlap = async () => {
    h.policy.allow_edits_until_goal_ends = true;
    await h.run.refreshTerminalPermissions();
    return { cwd: "/project", conversations: [] };
  };
  assert.equal(await h.run.send("Review this diff"), false);
  assert.deepEqual(h.submissions, []);
  assert.match(h.run.getSnapshot().error ?? "", /edit permissions changed/i);
  h.run.detach();
});

test("a route switch during overlap preflight keeps the local message unsent", async () => {
  const h = harness();
  const local = native();
  local.configuration.provider = "studio-local";
  await h.start(local);
  const sending = h.run.send("private draft");
  const change = h.run.configure({ provider: "external", model: "model" });
  await h.event({ type: "state", state: native() });
  await assert.rejects(change, /Wait for/);
  assert.equal(await sending, false);
  assert.deepEqual(h.submissions, []);
  assert.equal(h.storage.getItem(storageName), null);
  assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "private draft");
  h.run.detach();
});

test("recheck connection availability before delivery, including native unavailability", async () => {
  const disabled: { id: string }[] = [];
  const h = harness(undefined, undefined, () => disabled);
  const state = native();
  state.configuration.provider = "studio-connection-example";
  await h.start(state);
  const sending = h.run.send("draft");
  disabled.push({ id: "example" });
  assert.equal(await sending, false);
  disabled.pop();
  await h.event({ type: "state", state: { ...state, selection_unavailable: "Model unavailable" } });
  assert.equal(await h.run.send("draft"), false);
  assert.deepEqual(h.submissions, []);
  h.run.detach();
});

test("a local image stays unsent when the route changes during its durable write", async () => {
  const h = harness();
  const local = native();
  local.configuration.provider = "studio-local";
  await h.start(local);
  const put = h.images.put;
  h.images.put = async (...args) => {
    await put(...args);
    await h.event({ type: "state", state: native() });
  };
  const input = {
    text: "private image",
    images: [{ mime_type: "image/png", data: btoa("private") }],
  };
  assert.equal(await h.run.send(input.text, { images: input.images }), false);
  assert.deepEqual(h.submissions, []);
  assert.equal(h.storage.getItem(storageName), null);
  assert.deepEqual(h.run.getSnapshot().rejectedSubmission, input);
  h.run.detach();
});

test("a lost acknowledgement keeps its expected local route across reload and explicit retry", async () => {
  const local = native();
  local.configuration.provider = "studio-local";
  const first = harness();
  await first.start(local);
  let submittedRoute: Parameters<RunApi["submit"]>[5];
  first.api.submit = async (_id, _key, _text, _extras, _confirmed, route) => {
    submittedRoute = route;
    throw new Error("lost reply");
  };
  await first.run.send("private draft");
  assert.deepEqual(submittedRoute, { provider: "studio-local", model: "model" });
  first.run.detach();

  const reopened = harness(first.storage);
  await reopened.start(native());
  assert.equal(await reopened.run.retrySubmission(), false);
  assert.deepEqual(reopened.submissions, []);
  assert.equal(reopened.run.getSnapshot().uncertainSubmission?.expected_route?.provider, "studio-local");
  await reopened.event({ type: "state", state: local });
  assert.equal(await reopened.run.retrySubmission(), true);
  assert.deepEqual(reopened.submissions, [{ id: "conversation", key: "key", text: "private draft" }]);
  reopened.run.detach();
});
