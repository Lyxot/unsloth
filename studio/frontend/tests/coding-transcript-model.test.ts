// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import { codingRunAdapter } from "../src/features/coding/run-runtime.ts";
import type { CodingRunState } from "../src/features/coding/run-session.ts";
import type { CodingRow, ToolOutcome } from "../src/features/coding/run-types.ts";
import {
  createTranscriptProjection,
  declinedWords,
  type ToolEnd,
  toolEnd,
  toolLabel,
  noticeText,
  projectTranscript,
  summarizeActivity,
  latestWindow,
} from "../src/features/coding/transcript-model.ts";

function tool(
  id: string,
  options: {
    request?: string;
    kind?: string | null;
    status?: string;
    invocation?: string;
    entry?: string;
  } = {},
): CodingRow {
  const request = options.request ?? "request";
  return {
    id: options.entry ?? id,
    kind: "tool",
    request_id: request,
    tool: {
      invocation_id: options.invocation ?? id,
      call_id: `call-${id}`,
      request_id: request,
      name: "native_tool",
      title: `Tool ${id}`,
      status: options.status ?? "completed",
      output: "Public",
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: options.kind ?? null,
    },
  };
}
const text = (id: string, value: string, request = "request"): CodingRow => ({
  id,
  kind: "assistant",
  text: value,
  request_id: request,
});
const thought = (
  id: string,
  value: string,
  request = "request",
): CodingRow => ({
  id,
  kind: "reasoning",
  text: value,
  request_id: request,
});
const user = (id: string, request: string): CodingRow => ({
  id,
  kind: "user",
  text: "Prompt",
  request_id: request,
});

test("consecutive reasoning and tools form one chronological activity tree; text and requests split it", () => {
  const rows = [
    user("u", "request"),
    thought("r1", "Look first"),
    tool("one", { kind: "mcp" }),
    thought("r2", "Then run"),
    tool("two", { kind: "shell" }),
    text("t", "Reply"),
    tool("three", { kind: "shell" }),
    tool("four", { kind: "shell", request: "other" }),
  ];
  const before = structuredClone(rows);
  const blocks = projectTranscript(rows, latestWindow());
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["user", "activity", "prose", "activity", "activity"],
  );
  const first = blocks[1];
  assert.equal(first.kind, "activity");
  if (first.kind !== "activity") return;
  assert.deepEqual(
    first.items.map((item) => [item.kind, item.row.id]),
    [
      ["reasoning", "r1"],
      ["tool", "one"],
      ["reasoning", "r2"],
      ["tool", "two"],
    ],
  );
  assert.equal(
    first.summary.text,
    "Ran 1 command · called 1 tool",
  );
  assert.deepEqual(rows, before, "presentation never mutates native rows");
  assert.equal(
    first.items[1].row,
    rows[2],
    "items carry the native row itself",
  );
});

test("the active group survives checkpoints with untagged saved rows, then folds once", () => {
  const projection = createTranscriptProjection();
  const prompt = { ...user("p", "request"), request_id: null };
  const saved = (row: CodingRow) => ({ ...row, request_id: null, entry_id: row.id });
  const first = saved(thought("entry-1", "Checking"));
  const read = tool("read", { kind: "file_read" });
  const live = (rows: CodingRow[], request: string | null = "request") => {
    const blocks = projection.project([prompt, ...rows], latestWindow(request));
    assert.equal(blocks.length, 2);
    const group = blocks[1];
    assert.ok(group.kind === "activity");
    return group;
  };
  const opening = live([thought("draft", "Checking")]);
  assert.equal(opening.summary.text, "Thinking");
  for (const rows of [
    [first],
    [first, read],
    [first, saved(read)],
    [first, saved(read), thought("next", "Next")],
    [first, saved(read), saved(thought("entry-3", "Next"))],
  ]) {
    const group = live(rows);
    assert.equal(group.live, true);
    assert.equal(group.key, opening.key, "one disclosure throughout the same step");
    assert.deepEqual(group.items.map((item) => item.row), rows);
  }
  const finished = live([first, saved(read)], null);
  assert.equal(finished.live, false);
  assert.equal(finished.summary.text, "Read 1 file");
  assert.equal(live([first, saved(read)], "next").live, false);
});

test("saving a tool doesn't close its group or join two known requests", () => {
  const projection = createTranscriptProjection();
  const first = tool("first", { request: "one", status: "running" });
  const saved = { ...tool("first"), request_id: null, entry_id: "a" };
  const prior = projection.project([first], latestWindow("one"))[0];
  const tail = projection.project([saved], latestWindow("one"))[0];
  assert.equal(tail.key, prior.key);
  assert.ok(tail.kind === "activity" && tail.live);
  const later = projection.project([saved], latestWindow("two"))[0];
  assert.ok(later.kind === "activity" && !later.live);
  const other = tool("new", { request: "two" });
  const split = projectTranscript([first, { ...thought("m", "Step"), request_id: null }, other], latestWindow("two"));
  assert.equal(split.length, 2);
  assert.equal(split[1].key, "activity:invocation:new");
  const frozen = projection.project([saved], { kind: "historical", trimmed: true })[0];
  assert.ok(frozen.kind === "activity" && !frozen.live);
});

test("a batched read counts its targets in the live and saved summary", () => {
  const batch = tool("batch", { kind: "file_read", status: "running" });
  batch.tool!.location_count = 2;
  batch.tool!.title = "Read: 2 files";
  const later = tool("single", { kind: "file_read" });
  later.tool!.argument = "50 files"; // A filename, not a count.
  const search = tool("match", { kind: "file_content_search" });
  search.tool!.location_count = 4;
  const group = (rows: CodingRow[]) => {
    const [block] = projectTranscript(rows, latestWindow());
    assert.ok(block.kind === "activity");
    return block.summary.text;
  };
  assert.equal(group([batch]), "Read 2 files");
  const saved = { ...batch, entry_id: "saved", tool: { ...batch.tool!, status: "completed" } };
  assert.deepEqual(toolLabel(saved.tool, group([saved])), { verb: "File contents", subject: "" });
  assert.deepEqual(toolLabel(saved.tool), { verb: "Read", subject: "2 files" });
  assert.equal(toolLabel(saved.tool, group([saved, later])).subject, "2 files");
  assert.equal(group([saved, later, search]), "Read 3 files · searched 1 time");
});

test("summaries come from native display kinds and report failures; nothing is invented", () => {
  const edit = (id: string, path: string) => {
    const row = tool(id, { kind: "file_change" });
    if (row.tool)
      row.tool.output_profile = {
        kind: "file_change",
        truncated: false,
        files: [
          {
            path,
            status: "modified",
            additions: 1,
            deletions: 0,
            hunks: [],
            binary: false,
            partial: false,
            truncated: false,
          },
        ],
      };
    return row;
  };
  const items = [
    tool("a", { kind: "shell", status: "failed" }),
    tool("b", { kind: "file_read" }),
    tool("c", { kind: "file_content_search" }),
    tool("d", { kind: "file_path_search" }),
    edit("e", "src/a.ts"),
    edit("f", "src/a.ts"),
    edit("g", "src/b.ts"),
    tool("h", { kind: "status" }),
    tool("i", { kind: "a_future_kind" }),
  ].map((row) => ({ kind: "tool" as const, key: row.id, row, child: null }));
  const summary = summarizeActivity(items);
  assert.equal(
    summary.text,
    "Ran 1 command · edited 2 files · read 1 file · searched 2 times · updated status · called 1 tool · 1 failed",
  );
  assert.equal(summary.failed, 1);
  // Tool names never drive labels, and empty public reasoning is not a thought.
  const [block] = projectTranscript(
    [thought("empty", "   "), tool("named-shell")],
    latestWindow(),
  );
  assert.equal(block.kind, "activity");
  if (block.kind === "activity") {
    assert.equal(block.items.length, 1);
    assert.equal(block.summary.text, "Called 1 tool");
  }
});

test("a write plan mode refused reads as held back, not as an edit or a failure", () => {
  const failed = tool("w", { kind: "file_change", status: "failed" });
  const refused: CodingRow = {
    ...failed,
    tool: {
      ...(failed.tool as NonNullable<CodingRow["tool"]>),
      output:
        "Plan mode is read-only: 'write_file' cannot change files until the user approves the plan.",
      outcome: { kind: "failed", reason: null },
    },
  };
  const items = [tool("r1", { kind: "file_read" }), tool("r2", { kind: "file_read" }), refused]
    .map((row) => ({ kind: "tool" as const, key: row.id, row, child: null }));
  const summary = summarizeActivity(items);
  assert.equal(summary.text, "Read 2 files");
  assert.equal(summary.heldBack, "1 write held back, plan mode is read-only");
  assert.equal(summary.failed, 0);
  // Any other failed edit is still a failure.
  const broken = tool("x", { kind: "file_change", status: "failed" });
  assert.match(
    summarizeActivity([{ kind: "tool", key: "x", row: broken, child: null }]).text,
    /1 failed/,
  );
});

test("how a call ended comes from its outcome: denied, refused and stopped are not failures", () => {
  const ended = (id: string, outcome: ToolOutcome | null, output = "Public") => {
    const row = tool(id, { kind: "shell", status: outcome?.kind === "completed" ? "completed" : "failed" });
    Object.assign(row.tool as NonNullable<CodingRow["tool"]>, { output, outcome });
    return row;
  };
  const plain = ended("a", { kind: "denied", reason: null });
  const said = ended("b", { kind: "denied", reason: "use the test fixture instead" });
  const blocked = ended("c", { kind: "refused", reason: "Writes outside the project are off." });
  const stopped = ended("s", { kind: "cancelled", reason: null }, "partial output");
  const broken = ended("d", { kind: "failed", reason: null }, "exit status 2");
  const done = ended("e", { kind: "completed", reason: null });
  const items = [plain, said, blocked, stopped, broken, done].map((row) => ({
    kind: "tool" as const,
    key: row.id,
    row,
    child: null,
  }));
  const summary = summarizeActivity(items);
  assert.equal(summary.text, "Ran 3 commands · 2 denied · 1 refused · 1 stopped · 1 failed");
  assert.equal(summary.failed, 1);
  const words = (row: CodingRow) => {
    const end = toolEnd(row.tool as NonNullable<CodingRow["tool"]>);
    return end && declinedWords(end);
  };
  assert.deepEqual(words(plain), { label: "You denied this", sentence: "You denied this." });
  assert.deepEqual(words(said), {
    label: "You denied this",
    sentence: "You denied this and said: use the test fixture instead",
  });
  assert.deepEqual(words(blocked), {
    label: "Refused",
    sentence: "Refused without asking: Writes outside the project are off.",
  });
  for (const row of [stopped, broken, done]) assert.equal(words(row), null);
  // A lone denied command is named by what happened to it.
  (said.tool as NonNullable<CodingRow["tool"]>).argument = "rm -rf build";
  assert.deepEqual(
    (({ text, command, failed }) => ({ text, command, failed }))(
      summarizeActivity([items[1]]),
    ),
    { text: "You denied", command: "rm -rf build", failed: 0 },
  );
  (stopped.tool as NonNullable<CodingRow["tool"]>).argument = "npm run dev";
  assert.equal(summarizeActivity([items[3]]).text, "Stopped");
});

test("a result saved before outcomes existed ended as its status says, whatever its text", () => {
  const old = (id: string, status: string, output: string) => {
    const row = tool(id, { kind: "shell", status });
    (row.tool as NonNullable<CodingRow["tool"]>).output = output;
    return { kind: "tool" as const, key: id, row, child: null };
  };
  const items = [
    old("a", "failed", "The user denied this tool call."),
    old("b", "failed", "Shell launch refused: Studio's terminal runner is unavailable."),
    old("c", "failed", "Plan mode is read-only: 'write_file' cannot change files until the user approves the plan."),
    old("d", "completed", "ok"),
  ];
  for (const { row } of items)
    assert.equal(declinedWords(toolEnd(row.tool as NonNullable<CodingRow["tool"]>) as ToolEnd), null);
  const summary = summarizeActivity(items);
  assert.equal(summary.text, "Ran 4 commands · 3 failed");
  assert.equal(summary.heldBack, null);
});

test("semantic public answers and delegated attempts stay visible in their chronological slot", () => {
  const answer = tool("answer");
  if (answer.tool) answer.tool.semantic_content = "answer_markdown";
  const spawn = tool("spawn", { kind: "agent" });
  if (spawn.tool) {
    spawn.tool.name = "agent";
    spawn.tool.subagent = {
      agent_id: "child-handle",
      attempt: 1,
      agent: "explorer",
      description: "Scan repo",
      status: "running",
    };
  }
  const unnamed = tool("agent-like", { kind: "agent" });
  if (unnamed.tool) {
    unnamed.tool.name = "agent";
    unnamed.tool.subagent = {
      agent_id: "x",
      attempt: null,
      agent: "explorer",
      description: "No attempt identity",
      status: "running",
    };
  }
  const message = tool("message", { kind: "agent" });
  if (message.tool) {
    message.tool.name = "send_subagent_message";
    message.tool.subagent = spawn.tool?.subagent;
  }
  // A record of an attempt with no launch card here (e.g. a continuation).
  const saved: CodingRow = {
    id: "child-row",
    kind: "child",
    child: {
      handle: "child-handle",
      attempt: 2,
      status: "completed",
      completion_pending: false,
      cut: null,
    },
  };
  const blocks = projectTranscript(
    [tool("one"), answer, tool("two"), spawn, unnamed, message, saved],
    latestWindow(),
  );
  // Launches never share a fold with ordinary tools; calls about an agent do,
  // and so does a launch with no exact attempt, which has no agent to open.
  assert.deepEqual(
    blocks.map((block) => [
      block.kind,
      block.kind === "activity" && block.agents,
      block.kind === "activity" ? block.items.length : 0,
    ]),
    [
      ["activity", false, 1],
      ["semantic", false, 0],
      ["activity", false, 1],
      ["activity", true, 1],
      ["activity", false, 2],
      ["child", false, 0],
    ],
  );
  const launched = blocks[3];
  assert.deepEqual(
    launched.kind === "activity" && launched.items[0].kind === "tool"
      ? launched.items[0].child
      : null,
    { handle: "child-handle", attempt: 1 },
  );
  assert.equal(
    blocks[5].kind === "child" && blocks[5].key,
    "child:child-handle:2",
  );
});

test("invocation and answer identities survive provisional -> saved; other rows keep their native identity", () => {
  // Shapes from the studio.frontend projection: live text/reasoning rows are
  // `{kind}:{run}:{turn}:{attempt}:{index}`, saved ones `{entry}:{index}`.
  const answer = (id: string): CodingRow => ({
    id,
    kind: "user",
    answer: { request_id: "request", user_request_id: "q", answers: [] },
  });
  const live = [
    { ...user("live:1", "request") },
    thought("reasoning:run:1:0:0", "Thinking"),
    tool("tool:inv", { invocation: "inv" }),
    answer("answer:live:3"),
    text("assistant:run:1:0:2", "Answer"),
  ];
  const saved = [
    { ...user("entry-u", "request") },
    thought("entry-a:0", "Thinking"),
    tool("entry-a:1", { invocation: "inv" }),
    answer("answer:entry-q"),
    text("entry-a:2", "Answer"),
  ];
  const keys = (rows: CodingRow[]) =>
    projectTranscript(rows, latestWindow()).flatMap((block) =>
      block.kind === "activity"
        ? block.items.map((item) => item.key)
        : [block.key],
    );
  const [liveKeys, savedKeys] = [keys(live), keys(saved)];
  assert.equal(liveKeys[2], savedKeys[2], "the invocation correlates");
  assert.equal(liveKeys[3], savedKeys[3], "the accepted answer correlates");
  assert.deepEqual(
    [liveKeys[0], liveKeys[1], liveKeys[4]],
    ["row:live:1", "row:reasoning:run:1:0:0", "row:assistant:run:1:0:2"],
  );
  assert.deepEqual(
    [savedKeys[0], savedKeys[1], savedKeys[4]],
    ["row:entry-u", "row:entry-a:0", "row:entry-a:2"],
  );
});

test("unchanged native rows reuse block identity; one changed row changes one block", () => {
  const projection = createTranscriptProjection();
  const rows = [
    user("u", "request"),
    tool("one"),
    tool("two"),
    text("t", "Reply"),
  ];
  const first = projection.project(rows, latestWindow());
  assert.equal(
    projection.project(rows, latestWindow()),
    first,
    "same input, same result",
  );
  const changed = [...rows];
  changed[3] = text("t", "Reply, revised");
  const second = projection.project(changed, latestWindow());
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1], "activity group reused by row identity");
  assert.notEqual(second[2], first[2]);
});

test("live state: the running tail opens, settled work does not; turn ends only when complete", () => {
  const rows = [
    user("u1", "one"),
    text("t1", "Done", "one"),
    user("u2", "two"),
    thought("r", "Working", "two"),
  ];
  const running = projectTranscript(rows, latestWindow("two"));
  const tail = running.at(-1);
  assert.equal(tail?.kind, "activity");
  if (tail?.kind === "activity") {
    assert.equal(tail.live, true);
    assert.equal(
      tail.items[0].kind === "reasoning" && tail.items[0].live,
      true,
    );
  }
  const prose = running.find((block) => block.kind === "prose");
  assert.equal(prose?.kind === "prose" && prose.turnEnd, true);
  const settled = projectTranscript(rows, latestWindow()).at(-1);
  assert.equal(settled?.kind === "activity" && settled.live, false);
  const finished = projectTranscript(
    [...rows, text("t2", "Answer", "two")],
    latestWindow("two"),
  ).at(-1);
  assert.equal(
    finished?.kind === "prose" && finished.turnEnd,
    false,
    "a still-running reply is not a finished turn",
  );
  const checkpointed = projectTranscript(
    [
      ...rows,
      { ...text("saved", "Answer"), request_id: null },
      { id: "notice", kind: "notice", text: "Still working", request_id: null },
    ],
    latestWindow("two"),
  );
  assert.deepEqual(
    checkpointed.filter((block) => block.kind === "prose").map((block) => block.turnEnd),
    [true, false],
    "an untagged tail must not reveal Copy during the active turn",
  );
  const runningTool = projectTranscript(
    [tool("x", { status: "running" })],
    latestWindow(),
  )[0];
  assert.equal(
    runningTool.kind === "activity" && runningTool.live,
    true,
    "a natively running invocation is live even without an active request flag",
  );
});

test("Copy follows only text that ends its turn, not text that tool work followed", () => {
  const worked = [
    user("u1", "one"),
    text("t1", "Confirmed. Now the walking sequence:", "one"),
    tool("a", { request: "one", kind: "shell" }),
    thought("r", "Next step", "one"),
  ];
  const ends = (rows: CodingRow[]) =>
    projectTranscript(rows, latestWindow())
      .filter((block) => block.kind === "prose")
      .map((block) => block.kind === "prose" && block.turnEnd);
  assert.deepEqual(ends(worked), [false], "a turn stopped after tools has no finished reply");
  assert.deepEqual(
    ends([...worked, text("t2", "All flows pass.", "one")]),
    [false, true],
  );
  assert.deepEqual(
    ends([...worked, user("u2", "two"), text("t3", "Done", "two")]),
    [false, true],
  );
  // A request whose prompt has no public text starts with no user block.
  const hiddenPrompt = [
    user("u3", "three"),
    text("t4", "Finished three.", "three"),
    { id: "u4", kind: "user", text: "", request_id: "four" } satisfies CodingRow,
    thought("r4", "Working on four", "four"),
  ];
  const later = projectTranscript(hiddenPrompt, latestWindow("four"));
  assert.equal(
    later.find((block) => block.kind === "prose")?.kind === "prose" &&
      later.find((block) => block.kind === "prose")?.turnEnd,
    true,
    "a later request's work leaves the finished reply's Copy",
  );
});

test("a trimmed historical page never finishes its last turn", () => {
  const rows = [user("u1", "one"), text("t1", "Partial answer so f", "one")];
  const lastProseEndsTurn = (trimmed: boolean) => {
    const last = projectTranscript(rows, { kind: "historical", trimmed }).at(-1);
    return last?.kind === "prose" ? last.turnEnd : undefined;
  };
  assert.equal(lastProseEndsTurn(true), false);
  assert.equal(lastProseEndsTurn(false), true);
  const earlier = projectTranscript(
    [user("u0", "zero"), text("t0", "Zero done", "zero"), ...rows],
    { kind: "historical", trimmed: true },
  ).filter((block) => block.kind === "prose");
  assert.deepEqual(
    earlier.map((block) => block.kind === "prose" && block.turnEnd),
    [true, false],
    "turns before the trimmed edge still finished",
  );
});

test("malformed duplicate identities never share a presentation key", () => {
  const blocks = projectTranscript(
    [
      { id: "same", kind: "notice", text: "One" },
      { id: "same", kind: "notice", text: "Two" },
    ],
    latestWindow(),
  );
  assert.equal(new Set(blocks.map((block) => block.key)).size, 2);
});

const savedRow = (
  entry: string,
  index: number | null,
  kind: CodingRow["kind"],
  text: string,
  request = "request",
): CodingRow => ({
  id: index === null ? entry : `${entry}:${index}`,
  entry_id: entry,
  kind,
  text,
  request_id: request,
  historical: true,
});
const savedTool = (entry: string, invocation: string): CodingRow => ({
  ...tool(`${entry}:0`, { invocation }),
  entry_id: entry,
  historical: true,
});
/** Presentation key -> the native row it renders (an activity group's anchor). */
function identities(rows: CodingRow[]) {
  const keys = new Map<string, string>();
  for (const block of projectTranscript(rows, latestWindow())) {
    if (block.kind === "activity") {
      keys.set(block.key, block.items[0].row.id);
      for (const item of block.items) keys.set(item.key, item.row.id);
    } else keys.set(block.key, block.row.id);
  }
  return keys;
}
function assertNoTransfer(
  before: Map<string, string>,
  after: Map<string, string>,
  label: string,
) {
  for (const [key, row] of after)
    if (before.has(key))
      assert.equal(
        row,
        before.get(key),
        `${label}: ${key} moved to other content`,
      );
  const rowKeys = (map: Map<string, string>) =>
    new Map(
      [...map]
        .filter(([key]) => !key.startsWith("activity:"))
        .map(([k, r]) => [r, k]),
    );
  const kept = rowKeys(after);
  for (const [row, key] of rowKeys(before))
    if (kept.has(row))
      assert.equal(kept.get(row), key, `${label}: ${row} changed key`);
}

test("prepending or evicting saved rows never moves a key to other native content", () => {
  const earlier = [
    savedRow("e1", null, "user", "Prompt"),
    savedRow("e2", 0, "reasoning", "First thought"),
    savedRow("e2", 1, "assistant", "First reply"),
    savedTool("e3", "inv-3"),
  ];
  const later = [
    savedRow("e5", 0, "reasoning", "Later thought"),
    savedRow("e5", 1, "assistant", "Later reply"),
    savedTool("e6", "inv-6"),
    savedRow("e7", 0, "assistant", "Final answer"),
  ];
  const window = identities(later);
  const prepended = identities([...earlier, ...later]);
  assertNoTransfer(window, prepended, "prepend");
  const evicted = identities([...earlier, ...later].slice(3));
  assertNoTransfer(prepended, evicted, "evict");
});

test("a completed group of another request is not live while a new request runs", () => {
  const rows = [
    savedRow("e1", null, "user", "Old prompt", "old"),
    savedRow("e2", 0, "reasoning", "Old thought", "old"),
    { ...tool("e3", { request: "old" }), historical: true },
  ];
  const tail = projectTranscript(rows, latestWindow("new")).at(-1);
  assert.equal(tail?.kind, "activity");
  if (tail?.kind === "activity") {
    assert.equal(tail.live, false);
    assert.equal(
      tail.items[0].kind === "reasoning" && tail.items[0].live,
      false,
    );
  }
  const own = projectTranscript(rows, latestWindow("old")).at(-1);
  assert.equal(
    own?.kind === "activity" && own.live,
    true,
    "its own active request is live",
  );
  const frozen = projectTranscript(rows, { kind: "historical", trimmed: false }).at(-1);
  assert.equal(
    frozen?.kind === "activity" && frozen.live,
    false,
    "the same rows frozen in a historical window are not live",
  );
});

test("every subagent tool invocation keeps its public result; lifecycle rows dedupe", () => {
  const subagent = {
    agent_id: "child-h",
    attempt: 1,
    agent: "explorer",
    description: "Survey the repo",
    status: "running" as const,
  };
  const launch = tool("launch", { kind: "agent", invocation: "inv-1" });
  const refused = tool("message", {
    kind: "agent",
    invocation: "inv-2",
    status: "failed",
  });
  if (launch.tool && refused.tool) {
    launch.tool.subagent = subagent;
    refused.tool.subagent = subagent;
    refused.tool.output = "Refused: the subagent is not accepting messages";
  }
  const lifecycle: CodingRow = {
    id: "entry-c:0",
    kind: "child",
    child: {
      handle: "child-h",
      attempt: 1,
      status: "running",
      completion_pending: false,
      cut: null,
    },
  };
  const blocks = projectTranscript(
    [
      user("u", "request"),
      launch,
      refused,
      lifecycle,
      { ...lifecycle, id: "entry-d:0" },
    ],
    latestWindow(),
  );
  const items = blocks.flatMap((block) =>
    block.kind === "activity" ? block.items : [],
  );
  assert.deepEqual(
    items.map((item) => item.key),
    ["invocation:inv-1", "invocation:inv-2"],
  );
  assert.equal(items[1].row.tool?.status, "failed");
  assert.match(items[1].row.tool?.output ?? "", /Refused/);
  for (const item of items)
    assert.deepEqual(item.kind === "tool" && item.child, {
      handle: "child-h",
      attempt: 1,
    });
  assert.equal(blocks.filter((block) => block.kind === "child").length, 1);
});

test("a frozen historical window of the still-active request infers nothing live", () => {
  // Saved rows of request R are its genuine tail in the latest window, but the
  // same rows in a frozen reading window must not spin or open themselves.
  const rows = [
    savedRow("e1", null, "user", "Prompt", "R"),
    savedRow("e2", 0, "reasoning", "Thinking", "R"),
    { ...tool("e3", { request: "R" }), historical: true },
  ];
  const state = (viewingEarlier: boolean) =>
    ({
      connection: "connected",
      stopping: null,
      storageError: null,
      viewingEarlier,
      rows,
      native: { active_request: "R" },
    }) as unknown as CodingRunState;
  const tail = (viewingEarlier: boolean) =>
    codingRunAdapter(state(viewingEarlier), null).messages?.at(-1);
  const frozen = tail(true);
  assert.equal(frozen?.kind, "activity");
  if (frozen?.kind === "activity") {
    assert.equal(frozen.live, false, "no inferred spinner or auto-open");
    assert.equal(
      frozen.items[0].kind === "reasoning" && frozen.items[0].live,
      false,
    );
    assert.equal(
      frozen.items[1].row.tool?.status,
      "completed",
      "supplied tool status is shown as supplied",
    );
  }
  const latest = tail(false);
  assert.equal(
    latest?.kind === "activity" && latest.live,
    true,
    "the latest window keeps its genuine live tail",
  );
});

test("only the active request's streaming tail prose is live", () => {
  const prose = (id: string, request = "request"): CodingRow => ({
    id,
    kind: "assistant",
    request_id: request,
    text: `text ${id}`,
  });
  const live = projectTranscript(
    [prose("a"), tool("t"), prose("b")],
    latestWindow("request"),
  );
  assert.deepEqual(
    live.map((block) => (block.kind === "prose" ? block.live : null)),
    [false, null, true],
  );
  for (const window of [latestWindow(), { kind: "historical", trimmed: false } as const])
    assert.ok(
      projectTranscript([prose("a"), prose("b")], window).every(
        (block) => block.kind !== "prose" || !block.live,
      ),
    );
});

test("a launched agent's later record and native-only inputs add no extra rows", () => {
  const launch = tool("launch", { kind: "agent" });
  if (launch.tool) {
    launch.tool.name = "agent";
    launch.tool.subagent = {
      agent_id: "child-handle",
      attempt: 1,
      agent: "explore",
      description: "test_subagent",
      status: "completed",
    };
  }
  const delivered: CodingRow = { id: "delivery", kind: "user", text: "" };
  const record: CodingRow = {
    id: "record",
    kind: "child",
    child: {
      handle: "child-handle",
      attempt: 1,
      status: "completed",
      completion_pending: false,
      cut: null,
    },
  };
  const other: CodingRow = {
    ...record,
    id: "other",
    child: { ...record.child!, attempt: 2 },
  };
  const image: CodingRow = { id: "image", kind: "user", text: "", image_count: 1 };
  const blocks = projectTranscript(
    [launch, delivered, record, other, image],
    latestWindow(),
  );
  assert.deepEqual(
    blocks.map((block) => block.key),
    ["activity:invocation:launch", "child:child-handle:2", "row:image"],
  );
});

test("accepted input is a transient user presentation until its native row arrives", async () => {
  const { pendingUserMessage } = await import("../src/features/coding/transcript-model.ts");
  const acceptedSubmission = {
    requestId: "request-pending",
    input: {
      key: "submission",
      text: "hi",
      image_manifest: [{ mime_type: "image/png", length: 12, sha256: "digest" }],
    },
  };
  const state = { acceptedSubmission, uncertainSubmission: null, native: null, rows: [], viewingEarlier: false };
  assert.deepEqual(pendingUserMessage(state), {
    key: "pending-user:submission", text: "hi", imageCount: 1,
  });
  assert.equal(pendingUserMessage({ ...state, viewingEarlier: true }), null);
  assert.equal(pendingUserMessage({ ...state, acceptedSubmission: null }), null);
  const native: CodingRow = { id: "native-user", kind: "user", request_id: "request-pending", text: "hi" };
  assert.equal(pendingUserMessage({ ...state, rows: [native] }), null);
  const saved = { ...native, request_id: null };
  assert.ok(pendingUserMessage({ ...state, rows: [saved, { ...native, kind: "notice" }] }));
  for (const kind of ["assistant", "reasoning", "tool"] as const) {
    const reply = { id: "active", kind, request_id: acceptedSubmission.requestId };
    assert.equal(pendingUserMessage({ ...state, rows: [saved, reply] }), null);
    assert.ok(pendingUserMessage({ ...state, rows: [saved, { ...reply, request_id: "earlier" }] }));
  }
  const sending = { ...state, acceptedSubmission: null, uncertainSubmission: acceptedSubmission.input };
  assert.deepEqual(pendingUserMessage(sending), pendingUserMessage(state));
  assert.equal(pendingUserMessage({ ...sending, uncertainSubmission: { ...acceptedSubmission.input, delivery: "queue" } }), null);
  assert.equal(state.rows.length, 0);
});

test("a saved proposal takes the place of its tagged reply and preserves the lead-in", () => {
  const markdown = "# Search\n## Delivery Plan\n### Filter\nMatch the title.";
  const tagged = `<proposed_plan>\n${markdown}\n</proposed_plan>`;
  const proposal: CodingRow = {
    id: "proposal",
    kind: "plan",
    plan: {
      id: "search", name: "Search", path: "search.md", revision: "rev",
      status: "review_pending", markdown,
    },
  };
  const project = (answer: string) =>
    projectTranscript([text("answer", answer), proposal], latestWindow(null));
  assert.deepEqual(project(tagged).map((block) => block.kind), ["plan"]);
  const lead = project("Here is the plan.\n\n" + tagged);
  assert.equal(lead[0]?.kind === "prose" && lead[0].text, "Here is the plan.");
  const different = tagged.replace("Match the title.", "Match only tags.");
  const kept = project(different);
  assert.equal(kept[0]?.kind === "prose" && kept[0].text, different);
});

const planRow = (
  id: string,
  status: NonNullable<CodingRow["plan"]>["status"],
  markdown: string,
  revision = `rev-${id}`,
  request = "plan-request",
): CodingRow => ({
  id,
  kind: "plan",
  request_id: request,
  plan: { id: "calc", name: "Calculator", path: "calc.md", revision, status, markdown },
});

test("lifecycle records of one plan collapse into its proposal slot", () => {
  const markdown = "# Calculator\n\nAdd add and subtract.";
  const user = (id: string, value: string, request: string): CodingRow => ({
    id, kind: "user", text: value, request_id: request,
  });
  const rows = [
    user("ask", "Plan it", "plan-request"),
    text("lead", "Here is the plan:", "plan-request"),
    planRow("proposed", "review_pending", markdown),
    planRow("saved", "saved_stopped", markdown),
    planRow("accepted", "accepted", markdown.replace("\n", "\r\n") + "\n"),
    user("go", "Implement the suggested plan", "build"),
    planRow("implementing", "implementing", "", "rev-later", "build"),
    text("done", "Done.", "build"),
    planRow("completed", "completed", markdown, "rev-final", "build"),
  ];
  const blocks = projectTranscript(rows, latestWindow(null));
  const lead = blocks[1];
  assert.equal(lead?.kind === "prose" && lead.turnEnd, false, "the plan, not its lead-in, answers");
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["user", "prose", "plan", "user", "prose"],
  );
  const plan = blocks[2];
  assert.ok(plan.kind === "plan");
  // One stable slot at the proposal, carrying the latest lifecycle status and
  // the proposal's text even when a lifecycle record omitted it.
  assert.equal(plan.key, "plan:calc");
  assert.equal(plan.row.id, "completed");
  assert.equal(plan.plan.status, "completed");
  assert.equal(plan.plan.markdown, markdown);
  assert.equal(plan.superseded, false);
  // The finished reply, not the plan, ends the conversation's last turn.
  const last = blocks.at(-1);
  assert.ok(last?.kind === "prose" && last.turnEnd);

  // An earlier slot keeps its identity while later records arrive.
  const projection = createTranscriptProjection();
  const early = projection.project(rows.slice(0, 3), latestWindow(null));
  const late = projection.project(rows, latestWindow(null));
  assert.equal(
    early.find((block) => block.kind === "plan")?.key,
    late.find((block) => block.kind === "plan")?.key,
  );
});

test("the message that asked for a plan reads as a plan request", () => {
  const ask: CodingRow = { id: "ask", kind: "user", text: "Plan it", request_id: "plan-request" };
  const feedback: CodingRow = { id: "more", kind: "user", text: "Also subtract", request_id: "again" };
  const rows = [
    ask,
    planRow("one", "review_pending", "# Calculator\n\nAdd."),
    feedback,
    planRow("two", "review_pending", "# Calculator\n\nAdd and subtract."),
  ];
  const projection = createTranscriptProjection();
  // The request reads as a plain message until its plan arrives.
  const before = projection.project(rows.slice(0, 1), latestWindow(null));
  assert.equal(before[0].kind === "user" && before[0].tag, undefined);
  const blocks = projection.project(rows, latestWindow(null));
  assert.deepEqual(
    blocks.map((block) => (block.kind === "user" ? block.tag ?? "message" : block.kind)),
    ["plan", "plan", "message", "plan"],
  );
});

test("a plan record with different text is a real revision in its own place", () => {
  const first = "# Calculator\n\nAdd add.";
  const second = "# Calculator\n\nAdd add and subtract.";
  const blocks = projectTranscript(
    [
      planRow("one", "review_pending", first),
      text("feedback", "Also subtract, please."),
      planRow("two", "review_pending", second),
      planRow("two-accepted", "accepted", second),
    ],
    latestWindow(null),
  );
  const plans = blocks.filter((block) => block.kind === "plan");
  assert.equal(plans.length, 2);
  assert.deepEqual(plans.map((block) => block.key), ["plan:calc", "plan:calc:1"]);
  assert.deepEqual(plans.map((block) => block.superseded), [true, false]);
  assert.deepEqual(plans.map((block) => block.plan.status), ["review_pending", "accepted"]);
  // A clipped record that starts the same text is not a revision.
  const clipped = projectTranscript(
    [
      planRow("full", "review_pending", second),
      { ...planRow("cut", "accepted", second.slice(0, 14)), plan: {
        ...planRow("cut", "accepted", second.slice(0, 14)).plan!, clipped: true } },
    ],
    latestWindow(null),
  );
  const only = clipped.filter((block) => block.kind === "plan");
  assert.equal(only.length, 1);
  assert.ok(only[0].kind === "plan");
  assert.equal(only[0].plan.markdown, second, "the complete text is kept over a clipped record");
  assert.equal(only[0].plan.status, "accepted");
});

test("a run that ended early reads as the person's stop only when its status says so", () => {
  // The plugin's one line for every run that ends in an error, a Stop included.
  const ended = (request_id: string | null): CodingRow => ({
    id: "live:42",
    kind: "notice",
    text: "Mimir reported a runtime interruption. Awaiting terminal cleanup.",
    entry_id: null,
    request_id,
  });
  const turn = (
    requests: { id: string; status: string }[],
    extra: Partial<Pick<CodingRunState, "completion" | "stopping">> = {},
  ) => ({
    native: { requests } as unknown as CodingRunState["native"],
    completion: null,
    stopping: null,
    ...extra,
  });
  const stopped = "You stopped this turn.";
  const fault = "This turn stopped because of an error.";
  const cancelled = [{ id: "r1", status: "cancelled" }];
  const running = [{ id: "r1", status: "running" }];
  const completion = { request_id: "r1", stop_reason: "cancelled", error: null };
  assert.equal(noticeText(ended("r1"), turn(cancelled)), stopped);
  assert.equal(noticeText(ended("r1"), turn(running, { completion })), stopped);
  assert.equal(noticeText(ended("r1"), turn(running, { stopping: "r1" })), stopped);
  assert.equal(noticeText(ended("r1"), turn([{ id: "r1", status: "failed" }])), fault);
  assert.equal(noticeText(ended("r2"), turn(cancelled)), fault);
  assert.equal(noticeText(ended(null), turn(cancelled, { stopping: "r1" })), fault);
  assert.equal(noticeText(ended("r1"), null), fault);

  const display: CodingRow = { ...ended(null), id: "display:7", text: "Compacted 12 messages." };
  assert.equal(noticeText(display, turn(cancelled, { stopping: "r1" })), display.text);
  assert.equal(noticeText({ ...display, text: "" }, null), "Activity");
});
