// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import * as lucide from "lucide-react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import * as answerFocus from "../src/features/coding/answer-focus.ts";
import * as boundedContent from "../src/features/coding/bounded-content.ts";
import * as childTypes from "../src/features/coding/child-types.ts";
import type * as MessageActions from "../src/features/coding/message-actions.tsx";
import * as replyProse from "../src/features/coding/reply-prose.ts";
import type * as Transcript from "../src/features/coding/transcript.tsx";
import type * as ToolReport from "../src/features/coding/tool-report.tsx";
import type { CodingRow } from "../src/features/coding/run-types.ts";
import * as transcriptModel from "../src/features/coding/transcript-model.ts";
import * as fileChanges from "../src/features/coding/file-changes.ts";
import * as format from "../src/features/coding/format.ts";
import type * as FileReport from "../src/features/coding/file-change-report.tsx";
import * as planTypes from "../src/features/coding/plan-types.ts";
import * as questionFlow from "../src/features/coding/question-flow.ts";
import * as subagent from "../src/features/coding/subagent.ts";
import * as workspaceModel from "../src/features/coding/workspace-model.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";

const { latestWindow, projectTranscript } = transcriptModel;

// Real React, rendered on the server: actual markup, not a stub tree.
const react = {
  ...React,
  // Server rendering needs a server snapshot; the client one is the same here.
  useSyncExternalStore: <T>(subscribe: () => () => void, snapshot: () => T) =>
    React.useSyncExternalStore(subscribe, snapshot, snapshot),
};
const stubs: Record<string, unknown> = {
  react,
  "@/lib/copy-to-clipboard": { copyToClipboard: async () => true },
  "@/components/assistant-ui/use-action-bar-focus-reveal": { focusMessageOnTouch: () => undefined },
  "@/components/assistant-ui/user-message-time": {
    UserMessageTimestamp: ({ createdAt }: { createdAt: number }) => React.createElement("time", null, createdAt),
  },
  "react/jsx-runtime": jsxRuntime,
  "lucide-react": lucide,
  "@/components/markdown/markdown-preview": {
    MarkdownPreview: ({ markdown }: { markdown: string }) =>
      React.createElement("div", { "data-markdown": true }, markdown),
  },
  "@/components/ui/button": {
    Button: (props: Record<string, unknown>) =>
      React.createElement("button", props),
  },
  "./answer-focus": answerFocus,
  "./bounded-content": boundedContent,
  "./child-types": childTypes,
  "./panel-controller": { useCodingPanel: () => ({ shown: null, open: () => {} }) },
  "./file-changes": fileChanges,
  "./plan-card": { PlanCard: () => null },
  "./goal-event-row": { GoalEventRow: () => null, GoalTag: () => null },
  "./plan-types": planTypes,
  "./question-flow": questionFlow,
  "./reply-prose": replyProse,
};
const fileReport = loadWithStubs<typeof FileReport>(
  new URL("../src/features/coding/file-change-report.tsx", import.meta.url),
  stubs,
);
stubs["./file-change-report"] = fileReport;
stubs["./transcript-model"] = transcriptModel;
const toolReport = loadWithStubs<typeof ToolReport>(
  new URL("../src/features/coding/tool-report.tsx", import.meta.url),
  stubs,
);
stubs["./tool-report"] = toolReport;
stubs["./entry-content-status"] = loadWithStubs(
  new URL("../src/features/coding/entry-content-status.tsx", import.meta.url),
  stubs,
);
stubs["./format"] = format;
stubs["./subagent"] = subagent;
stubs["./workspace-model"] = workspaceModel;
stubs["./ui"] = {
  IconButton: ({ label }: { label: string }) => React.createElement("button", { "aria-label": label }),
  StatusIcon: ({ kind }: { kind: string }) =>
    React.createElement("i", { "data-icon": kind }),
};
const actions = loadWithStubs<typeof MessageActions>(
  new URL("../src/features/coding/message-actions.tsx", import.meta.url),
  {
    ...stubs,
    "@/components/assistant-ui/message-timing": {
      TimingBadge: ({ badgeText }: { badgeText: string }) => badgeText,
      TimingRow: "span",
      formatTimingMs: String,
    },
    "@/features/chat/adapters/studio-speech-synthesis-adapter": {
      StudioSpeechSynthesisAdapter: class { static isSupported() { return true; } },
    },
    "@/features/chat/voice/active-speech": { trackedSpeechAdapter: () => ({}) },
    "@/features/settings/stores/voice-settings-store": { useVoiceSettingsStore: () => true },
    "@/i18n": { useT: () => (key: string) => key },
    sonner: { toast: { error: assert.fail } },
  },
);
stubs["./message-actions"] = actions;
stubs["./subagent-card"] = loadWithStubs(
  new URL("../src/features/coding/subagent-card.tsx", import.meta.url),
  stubs,
);
const transcript = loadWithStubs<typeof Transcript>(
  new URL("../src/features/coding/transcript.tsx", import.meta.url),
  stubs,
);
const opened: unknown[] = [];
const childView = {
  subscribe: () => () => {},
  getSnapshot: () => ({
    attempts: [],
    inspection: null,
    connected: true,
    omitted: false,
  }),
  open: async (identity: unknown) => {
    opened.push(identity);
  },
};

/** A run whose child view is `view` and whose pending requests are `requests`. */
const runWith = (view: unknown, requests: unknown[] = []) =>
  ({
    childView: view,
    subscribe: () => () => {},
    getSnapshot: () => ({ native: { user_requests: requests } }),
  }) as never;

test("multi-megabyte prose passes complete native text to the shared Markdown renderer", () => {
  const text =
    "EVAL_TRANSPORT_BEGIN " + "é中文😀z ".repeat(180000) + "EVAL_TRANSPORT_END";
  const row: CodingRow = {
    id: "large",
    entry_id: null,
    request_id: "r",
    kind: "assistant",
    text,
  };
  const markup = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks: projectTranscript([row], latestWindow("r")),
      run: null,
    }),
  );
  const markdown = markup.match(
    /<div data-markdown="true">([\s\S]*?)<\/div>/,
  )?.[1];
  assert.equal(markdown, text);
});

test("formatted prose continues through the Markdown renderer", () => {
  for (const text of [
    "**bold**",
    "_italic_",
    "a\\nb",
    "[link](https://example.com)",
    "x@example.com",
    "    indented code",
    "漢_🙂_字",
  ]) {
    const row: CodingRow = { id: "formatted", kind: "assistant", text };
    const markup = renderToStaticMarkup(
      React.createElement(transcript.TranscriptBlocks, {
        blocks: projectTranscript([row], latestWindow()),
        run: null,
      }),
    );
    assert.match(markup, /data-markdown/, text);
  }
});

test("unresolved saved entries render explicit content feedback and a retry without claiming clipped transcript content", () => {
  const row: CodingRow = {
    id: "entry",
    entry_id: "entry",
    request_id: null,
    kind: "content_ref",
    content_ref: {
      cut: { journal: "root", leaf: "entry" },
      entry_id: "entry",
    },
    content: { status: "error", error: "Read failed", retry: () => {} },
  };
  const markup = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks: projectTranscript([row], latestWindow()),
      run: null,
    }),
  );
  assert.match(markup, /Saved entry content is not loaded/);
  assert.match(markup, /Read failed/);
  assert.match(markup, /Retry loading entry/);
  assert.doesNotMatch(markup, /Content clipped|>Activity<|disabled/);
});

test("an answered question reads as the question and what was picked or typed", () => {
  const answer = (questions: CodingRow["answer"] extends infer A ? A extends { questions?: infer Q } ? Q : never : never): CodingRow => ({
    id: "answer:e1",
    entry_id: "e1",
    request_id: "r1",
    kind: "user",
    text: "q4_k_m",
    answer: {
      request_id: "r1",
      user_request_id: "u1",
      answers: [
        { question_id: "quant", selected_options: ["q4_k_m"], freeform_text: null },
        { question_id: "where", selected_options: [], freeform_text: "the export folder" },
      ],
      questions,
    },
  });
  const render = (row: CodingRow) =>
    renderToStaticMarkup(
      React.createElement(transcript.TranscriptBlocks, {
        blocks: projectTranscript([row], latestWindow()),
        run: null,
      }),
    );
  const markup = render(
    answer([
      { id: "quant", prompt: "Which quantization?", allow_multiple: false, options: [{ label: "q4_k_m", description: "Smaller" }] },
      { id: "where", prompt: "Where should it go?", allow_multiple: false, options: [] },
    ]),
  );
  assert.match(markup, />Which quantization\?<\/span>.*>q4_k_m<\/span>/);
  assert.match(markup, />Where should it go\?<\/span>.*>the export folder<\/span>/);
  assert.doesNotMatch(markup, /Answered/);
  assert.match(render(answer(null)), />Answered<\/span>.*>q4_k_m<\/span>/, "an answer saved without its questions reads alone");
});

test("an agent launch is its own inspectable card; calls about the agent stay rows with their output", () => {
  const subagent = {
    agent_id: "child-h",
    attempt: 1,
    agent: "explorer",
    description: "Survey the repo",
    model: "gpt-test",
    status: "running" as const,
  };
  const agentTool = (
    id: string,
    name: string,
    title: string,
    status: string,
    output: string,
  ): CodingRow => ({
    id,
    kind: "tool",
    request_id: "request",
    tool: {
      invocation_id: id,
      call_id: `call-${id}`,
      request_id: "request",
      name,
      title,
      status,
      output,
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: "agent",
      subagent,
    },
  });
  const blocks = projectTranscript(
    [
      agentTool(
        "inv-1",
        "agent",
        "Explorer: Survey the repo",
        "completed",
        "Launched child-h attempt 1",
      ),
      agentTool(
        "inv-2",
        "send_subagent_message",
        "Send agent guidance",
        "failed",
        "Refused: not accepting messages",
      ),
    ],
    latestWindow(),
  );
  assert.deepEqual(
    blocks.map((block) => [
      block.kind,
      block.kind === "activity" ? block.agents : null,
    ]),
    [
      ["activity", true],
      ["activity", false],
    ],
  );
  // Reader has expanded the refused call; its actual output must be there.
  const memory = new Map([
    [blocks[1].key, true],
    ["invocation:inv-2", true],
  ]);
  const markup = renderToStaticMarkup(
    React.createElement(
      toolReport.DisclosureMemory,
      { value: memory },
      React.createElement(transcript.TranscriptBlocks, {
        blocks,
        run: runWith(childView),
      }),
    ),
  );
  const cards = markup.match(
    /data-testid="coding-child-row"[^>]*data-child-handle="child-h"[^>]*data-child-attempt="1"/g,
  );
  assert.equal(cards?.length, 1, "only the launch is a card");
  assert.match(markup, /Survey the repo/);
  assert.doesNotMatch(markup, /data-invocation-id="inv-1"/);
  assert.match(markup, /data-invocation-id="inv-2"/);
  assert.match(markup, /data-tool-status="failed"/);
  assert.match(markup, /Refused: not accepting messages/);
});

test("tool rows show the verb with its argument, and a group of one command is named by it", () => {
  const shell: CodingRow = {
    id: "shell",
    kind: "tool",
    request_id: "request",
    tool: {
      invocation_id: "shell",
      call_id: "call-shell",
      request_id: "request",
      name: "shell",
      title: "Run command",
      argument: "rg --files -g '*.md' | head -100",
      status: "completed",
      output: "README.md\n",
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: "shell",
    },
  };
  const read: CodingRow = {
    id: "read",
    kind: "tool",
    request_id: "request",
    tool: {
      invocation_id: "read",
      call_id: "call-read",
      request_id: "request",
      name: "read_file",
      title: "Read: crates/mimir-cli/src/main.rs",
      status: "completed",
      output: "fn main() {}",
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: "file_read",
    },
  };
  assert.deepEqual(transcriptModel.toolLabel(shell.tool!), {
    verb: "Run",
    subject: "rg --files -g '*.md' | head -100",
  });
  assert.deepEqual(transcriptModel.toolLabel(read.tool!), {
    verb: "Read",
    subject: "crates/mimir-cli/src/main.rs",
  });
  assert.deepEqual(
    transcriptModel.toolLabel({ ...shell.tool!, argument: null }),
    { verb: "Run command", subject: "" },
  );
  const blocks = projectTranscript([shell], latestWindow());
  const settled = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks,
      run: null,
    }),
  );
  assert.match(settled, /Ran <span class="font-mono[^"]*">rg --files -g &#x27;\*\.md&#x27; \| head -100<\/span>/);
  assert.doesNotMatch(settled, /Ran 1 command/);
  assert.doesNotMatch(settled, /data-testid="coding-tool-row"/, "settled groups fold");
  const lone = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks: projectTranscript(
        [{ ...shell, tool: { ...shell.tool!, status: "running" } }],
        latestWindow("request"),
      ),
      run: null,
    }),
  );
  assert.match(lone, /aria-label="Tool output"[^>]*>README.md<\/pre>/, "it opens to the command's output");
  assert.doesNotMatch(lone, /data-reading-control="tool:/, "with no row of its own to open");
  const live = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks: projectTranscript(
        [{ ...shell, tool: { ...shell.tool!, status: "running" } }, read],
        latestWindow("request"),
      ),
      run: null,
    }),
  );
  assert.equal(live.match(/coding-shimmer/g)?.length, 1, "only the active row shimmers");
  // One verb whatever the status: completion never shifts the command.
  assert.match(live, /coding-shimmer">Run<\/span>/);
  assert.doesNotMatch(live, /Running<\/span>/);
  assert.match(live, /head -100/);
  assert.match(live, /title="crates\/mimir-cli\/src\/main.rs"[^>]*>main.rs</);
});

test("a call's row says how it ended from its outcome, never from its output", () => {
  const ended = (
    id: string,
    output: string,
    outcome: NonNullable<CodingRow["tool"]>["outcome"],
  ): CodingRow => ({
    id,
    kind: "tool",
    request_id: "request",
    tool: {
      invocation_id: id,
      call_id: `call-${id}`,
      request_id: "request",
      name: "shell",
      title: "Run command",
      argument: `step ${id}`,
      status: "failed",
      output,
      outcome,
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: "shell",
    },
  });
  const rows = [
    ended("denied", "The user denied this tool call and said: keep the build folder", {
      kind: "denied",
      reason: "keep the build folder",
    }),
    ended("refused", "Tool execution denied: Writes outside the project are off.", {
      kind: "refused",
      reason: "Writes outside the project are off.",
    }),
    ended("stopped", "partial output", { kind: "cancelled", reason: null }),
    ended("failed", "The user denied this tool call.", { kind: "failed", reason: null }),
    ended("old", "Shell launch refused: no runner", null),
  ];
  const blocks = projectTranscript(rows, latestWindow());
  const memory = new Map<string, boolean>([
    [blocks[0].key, true],
    ...rows.map((row): [string, boolean] => [`invocation:${row.id}`, true]),
  ]);
  const markup = renderToStaticMarkup(
    React.createElement(
      toolReport.DisclosureMemory,
      { value: memory },
      React.createElement(transcript.TranscriptBlocks, { blocks, run: null }),
    ),
  );
  assert.match(markup, /Ran 3 commands · 1 denied · 1 refused · 1 stopped · 2 failed/);
  assert.match(markup, />You denied this</);
  assert.match(markup, />You denied this and said: keep the build folder</);
  assert.match(markup, />Refused</);
  assert.match(markup, />Refused without asking: Writes outside the project are off\.</);
  assert.match(markup, />Stopped</);
  assert.match(markup, /aria-label="Tool output"[^>]*>partial output</);
  assert.match(markup, /aria-label="Tool output"[^>]*>The user denied this tool call\.</);
  assert.match(markup, /aria-label="Tool output"[^>]*>Shell launch refused: no runner</);
  assert.equal(markup.match(/>You denied this</g)?.length, 1);
  assert.equal(markup.match(/>Refused</g)?.length, 1);
});

test("accepted input uses the user bubble without a loading banner or native identity", () => {
  const message = { key: "pending-user:request", text: "hi", imageCount: 1 };
  const markup = renderToStaticMarkup(React.createElement(transcript.PendingUserBlock, { message }));
  assert.match(markup, /justify-end/);
  assert.match(markup, /whitespace-pre-wrap break-words/);
  assert.match(markup, />hi<\/p>/);
  assert.match(markup, /1 image/);
  assert.match(markup, /data-reading-key="pending-user:request"/);
  assert.doesNotMatch(markup, /data-native-entry|Message accepted|loading model/);
});

test("saved prompt actions exclude pending and empty rows and replies wait for the turn to end", () => {
  const prompt = { kind: "user" as const, id: "u", entry_id: "u", text: "Question" };
  const rows: CodingRow[] = [
    { ...prompt, id: "provisional", entry_id: null },
    { ...prompt, id: "image", entry_id: "image", text: "", image_count: 1, images_separate: true },
    { ...prompt, id: "legacy", entry_id: "legacy", text: "Question\n[Image: image/png]", image_count: 1 },
    { ...prompt, id: "clipped", entry_id: "clipped", clipped: true },
    { ...prompt, text: "Question [Image: image/png]", image_count: 1, images_separate: true },
    { kind: "assistant", id: "first", entry_id: "first", text: "Answer" },
    { ...prompt, id: "next", entry_id: "next", request_id: "running" },
    { kind: "assistant", id: "second", entry_id: "second", request_id: "running", text: "Partial" },
  ];
  const html = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks: projectTranscript(rows, latestWindow("running")),
      run: null,
    }),
  );
  const names = [...html.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(names, ["Copy prompt", "Copy prompt", "Copy reply", "messageActions.readAloud", "Copy prompt"]);
});

test("only the latest reply actions stay visible and invalid prompt times are omitted", () => {
  const rows: CodingRow[] = ["u1", "a1", "u2", "a2"].map((id) => ({
    id, entry_id: id, kind: id.startsWith("u") ? "user" : "assistant", text: id,
    at: id === "u1" ? "invalid" : "2026-01-01T00:00:00Z",
  }));
  rows.push({ id: "notice", kind: "notice", text: "Connection restored" });
  const render = (pendingPrompt: boolean) => renderToStaticMarkup(React.createElement(transcript.TranscriptBlocks, {
    blocks: projectTranscript(rows, latestWindow()), run: null, turnActions: "More", pendingPrompt,
  }));
  const html = render(false);
  assert.deepEqual(html.match(/<time>.*?<\/time>/g), [`<time>${Date.UTC(2026, 0, 1)}</time>`]);
  const entries = html.split("data-native-entry=").slice(1, 5);
  assert.ok(render(true).split("data-native-entry=")[4].includes("pointer-events-none opacity-0"));
  assert.deepEqual(entries.map((s) => s.includes("pointer-events-none opacity-0")), [true, true, true, false]);
  for (const mode of ["group-hover", "group-focus-within"]) {
    assert.ok(entries.slice(0, 3).every((entry) => entry.includes(`${mode}/message:opacity-100`)));
  }
});

test("multipart reply actions use all visible prose of the saved entry", () => {
  const seen: string[] = [];
  const capture = ({ text }: { text: string }) => { seen.push(text); return null; };
  const view = loadWithStubs<typeof Transcript>(
    new URL("../src/features/coding/transcript.tsx", import.meta.url),
    { ...stubs, "./message-actions": { CopyText: capture, ReadReply: capture } },
  );
  const rows: CodingRow[] = [
    { id: "other", kind: "assistant", entry_id: "other", text: "Earlier reply" },
    { id: "a:0", kind: "assistant", entry_id: "a", text: "**First**" },
    { id: "a:1", kind: "reasoning", entry_id: "a", text: "Private" },
    { id: "a:2", kind: "assistant", entry_id: "a", text: "  Second" },
    { id: "a:3", kind: "reasoning", entry_id: "a", text: "Trailing thought" },
  ];
  const prior = projectTranscript(rows.slice(2), latestWindow());
  const blocks = projectTranscript(rows, latestWindow(), new Map(prior.map((b) => [b.key, b])));
  renderToStaticMarkup(React.createElement(view.TranscriptBlocks, { blocks, run: null }));
  assert.deepEqual(seen, ["Earlier reply", "Earlier reply", "**First**\n\n  Second", "**First**\n\n  Second"]);
});

test("latest response timing stays off older, stale, mismatched or unfinished replies", () => {
  const row = { kind: "assistant" as const, id: "reply", entry_id: "reply", text: "Answer" };
  const render = (options: { stale?: boolean; active?: string; status?: string; request?: string;
      later?: boolean; ms?: number; tokens?: number; command?: boolean; thought?: string } = {}) => renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks: projectTranscript([
        { ...row, request_id: options.request, response_output_tokens: options.tokens ?? 123 },
        ...(options.thought ? [{ id: "r", kind: "reasoning" as const, entry_id: options.thought, text: "Thought" }] : []),
        ...(options.command ? [{ ...row, id: "status", entry_id: "status", text: "Context compressed" }] : []),
        ...(options.later ? [{ kind: "user" as const, id: "next", entry_id: "next", text: "Next" }] : []),
      ], latestWindow()),
      run: null,
      turnActions: "More",
      ending: { native: {
        requests: [{ id: "old", status: "failed" }, { id: "last", status: options.status ?? "completed" }],
        active_request: options.active ?? null,
        usage: { stale: options.stale, last_response: { output_tokens: 123, duration_ms: options.ms ?? 2000 } },
      } } as never,
    }),
  );
  assert.match(render(), /61\.5 tok\/s/);
  assert.match(render({ request: "last" }), /61\.5 tok\/s/);
  assert.match(render({ thought: "reply" }), /61\.5 tok\/s/);
  assert.doesNotMatch(render({ thought: "another" }), /Copy reply|tok\/s/);
  assert.equal(render({ command: true }).match(/aria-label="Copy reply"/g)?.length, 2);
  for (const options of [{ stale: true }, { request: "old" }, { active: "new" },
    { later: true }, { command: true }, { tokens: 42 }, { status: "failed" }, { ms: 0 }, { ms: -1 }])
    assert.doesNotMatch(render(options), /tok\/s/);
});

test("file reports distinguish a reported zero from an unknown count", () => {
  const file = {
    path: "calc.py", status: "updated" as const, binary: false,
    partial: false, truncated: false, hunks: [],
  };
  const render = (additions: number | null, deletions: number | null) =>
    renderToStaticMarkup(React.createElement(fileReport.FileChangeReport, {
      profile: { kind: "file_change", truncated: false, files: [{ ...file, additions, deletions }] },
    }));
  assert.match(render(0, null), />\+0</);
  assert.doesNotMatch(render(0, null), />−0</);
  assert.match(render(null, 0), />−0</);
  assert.doesNotMatch(render(null, 0), />\+0</);
});

test("the agents card counts what a request started and shows each agent's activity before its task", () => {
  const row = (id: string, status: "running" | "failed"): CodingRow => ({
    id,
    kind: "tool",
    request_id: "request",
    tool: {
      invocation_id: id,
      call_id: `call-${id}`,
      request_id: "request",
      name: "agent",
      title: `Explorer: ${id}`,
      status: "completed",
      output: "",
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: "agent",
      subagent: {
        agent_id: `h-${id}`,
        attempt: 1,
        agent: "explorer",
        description: `Task ${id}`,
        model: null,
        status,
      },
    },
  });
  const blocks = projectTranscript(
    [row("a", "running"), row("b", "failed"), row("c", "running")],
    latestWindow(),
  );
  assert.equal(blocks.length, 1);
  const live = {
    ...childView,
    conversationId: "chat",
    getSnapshot: () => ({
      ...childView.getSnapshot(),
      attempts: [
        {
          handle: "h-a",
          attempt: 1,
          status: "running",
          completion_pending: false,
          cut: null,
          activity: "reading the fixture",
          presentation: { agent: "explorer", status: "running", elapsed_ms: 72_000 },
        },
      ],
    }),
  };
  const markup = renderToStaticMarkup(
    React.createElement(transcript.TranscriptBlocks, {
      blocks,
      run: runWith(live),
    }),
  );
  assert.match(markup, /data-testid="coding-agent-group"/);
  assert.match(markup, /Started 3 agents/);
  const rows = markup.match(/<button[^>]*data-testid="coding-child-row"[^>]*>/g) ?? [];
  assert.equal(rows.length, 3);
  assert.match(rows[0], /data-child-handle="h-a"/);
  assert.match(markup, /Open Explorer in the side panel: Reading the fixture/);
  assert.match(markup, /1m 12s/);
  assert.match(markup, /Open Explorer in the side panel: Failed · Task b/);
  assert.match(markup, /Open Explorer in the side panel: Task c/);
});

test("a subagent waiting on an approval reads as waiting in the transcript's agents card", () => {
  const launch: CodingRow = {
    id: "launch",
    kind: "tool",
    request_id: "request",
    tool: {
      invocation_id: "launch",
      call_id: "call-launch",
      request_id: "request",
      name: "agent",
      title: "Explorer: Run the tests",
      status: "completed",
      output: "",
      clipped: false,
      quiet: false,
      row_group: null,
      display_kind: "agent",
      subagent: {
        agent_id: "h-tests",
        attempt: 1,
        agent: "explorer",
        description: "Run the tests",
        model: null,
        status: "running",
      },
    },
  };
  const approval = {
    id: "ur-1",
    questions: [],
    source: { kind: "child", handle: "h-tests", attempt: 1 },
  };
  const render = (requests: unknown[]) =>
    renderToStaticMarkup(
      React.createElement(transcript.TranscriptBlocks, {
        blocks: projectTranscript([launch], latestWindow()),
        run: runWith(childView, requests),
      }),
    );
  assert.match(render([]), /data-child-status="running"/);
  const waiting = render([approval]);
  assert.match(waiting, /data-child-status="waiting"/);
  assert.match(waiting, /data-icon="waiting"/);
});

const shellRow = (id: string, status: string, output: string): CodingRow => ({
  id,
  kind: "tool",
  request_id: "request",
  tool: {
    invocation_id: id,
    call_id: `call-${id}`,
    request_id: "request",
    name: "shell",
    title: "Run command",
    argument: `echo ${id}`,
    status,
    output,
    clipped: false,
    quiet: false,
    row_group: null,
    display_kind: "shell",
  },
});
const renderGroup = (
  blocks: ReturnType<typeof projectTranscript>,
  memory: Map<string, boolean>,
) =>
  renderToStaticMarkup(
    React.createElement(
      toolReport.DisclosureMemory,
      { value: memory },
      React.createElement(transcript.TranscriptBlocks, {
        blocks,
        run: null,
      }),
    ),
  );
test("thinking has a single control, and mixed activity summarizes the tools once", () => {
  const thought: CodingRow = { id: "r", kind: "reasoning", request_id: "request", text: "Fixture detail" };
  const blocks = projectTranscript([thought], latestWindow("request"));
  const open = renderGroup(blocks, new Map());
  assert.equal(open.match(/aria-expanded=/g)?.length, 1);
  assert.equal(open.match(/coding-shimmer/g)?.length, 1);
  assert.match(open, />Thinking</);
  assert.doesNotMatch(open, /Thought process/);
  assert.match(open, /Fixture detail/);
  const done = projectTranscript([thought], latestWindow());
  const folded = renderGroup(done, new Map());
  assert.match(folded, />Thought process</);
  assert.doesNotMatch(folded, /Fixture detail|coding-shimmer/);
  const reopened = renderGroup(done, new Map([[done[0].key, true]]));
  assert.equal(reopened.match(/aria-expanded=/g)?.length, 1);
  assert.match(reopened, /Fixture detail/);
  const mixed = projectTranscript([shellRow("s", "completed", ""), thought], latestWindow("request"));
  const tools = renderGroup(mixed, new Map());
  assert.match(tools, /Ran 1 command/);
  assert.equal(tools.match(/>Thinking</g)?.length, 1);
  assert.equal(tools.match(/coding-shimmer/g)?.length, 1);
  assert.doesNotMatch(tools, /Thought process/);
});

test("one thinking control shows the original detail at each step of a tool sequence", () => {
  const rows: CodingRow[] = [
    { id: "r1", kind: "reasoning", text: "First detail" },
    shellRow("one", "completed", ""),
    { id: "r2", kind: "reasoning", request_id: "request", text: "Second detail" },
  ];
  const live = projectTranscript(rows, latestWindow("request"));
  const current = renderGroup(live, new Map());
  assert.equal(current.match(/>(?:Thinking|Thought process)</g)?.length, 1);
  assert.match(current, /Second detail/);
  assert.doesNotMatch(current, /First detail/);
  const saved = projectTranscript(rows, latestWindow());
  const key = saved[0].key;
  const memory = new Map([[key, true]]);
  const tools = renderGroup(saved, memory);
  assert.equal(tools.match(/>Thought process</g)?.length, 1);
  assert.doesNotMatch(tools, /First detail|Second detail/);
  memory.set(`${key}:thinking`, true);
  assert.match(renderGroup(saved, memory), /First detail[\s\S]*echo one[\s\S]*Second detail/);
  memory.set(`${key}:thinking`, false);
  assert.doesNotMatch(renderGroup(live, memory), /First detail|Second detail/);
});

const rowsOf = (markup: string): [string, string, ...string[]] => {
  const rows = markup.match(/data-reading-key="invocation:[\s\S]*?(?=data-reading-key="invocation:|$)/g) ?? [];
  assert.ok(rows.length >= 2, "two rows rendered");
  return rows as [string, string, ...string[]];
};

test("tool rows branch off the trunk with elbows; output stays in the text column", () => {
  const blocks = projectTranscript(
    [shellRow("one", "completed", "one\n"), shellRow("two", "failed", "boom\n")],
    latestWindow(),
  );
  assert.equal(blocks.length, 1);
  // The reader opened the settled group and its last (failed) call.
  const markup = renderGroup(
    blocks,
    new Map([
      [blocks[0].key, true],
      ["invocation:two", true],
    ]),
  );
  assert.match(markup, /Ran 2 commands · 1 failed/);
  // The header chevron is centered on the trunk (x 12.5).
  assert.match(markup, /<span class="flex w-6\.25 shrink-0 justify-center"><svg[^>]*lucide-chevron-down/);
  const rows = rowsOf(markup);
  assert.equal(rows.length, 2);
  const elbow = 'd="M12.5 0V10.5Q12.5 16.5 18.5 16.5H28"';
  for (const row of rows) {
    assert.ok(row.includes(elbow), "every row bends into its own branch");
    assert.match(row, /class="relative min-w-0 pl-14"/);
    assert.match(row, /lucide-square-terminal absolute -left-6 top-2 size-4/);
  }
  // The trunk continues past the first row and ends in the last row's elbow.
  assert.match(rows[0], /data-rail="trunk"[\s\S]*data-rail-continue=""/);
  assert.match(rows[1], /data-rail="end"/);
  assert.doesNotMatch(rows[1], /data-rail-continue/);
  // Only the opened call is expanded, inside the padded text column.
  assert.match(rows[0], /aria-expanded="false"/);
  assert.match(rows[1], /aria-expanded="true" aria-controls="([^"]+)"[\s\S]*id="\1" class="min-w-0 pb-2"/);
  assert.match(rows[1], /boom/);
  assert.doesNotMatch(rows[0], /aria-label="Tool output"/);
  assert.match(rows[1], /text-destructive/);
  // Settled history never animates.
  assert.doesNotMatch(markup, /coding-arrive|data-arriving/);
});

test("rows arriving in a live group reveal once, staggered; seen, baseline and settled rows never replay", () => {
  const rows = [shellRow("a", "completed", ""), shellRow("b", "running", "")];
  const live = projectTranscript(rows, latestWindow("request"));
  assert.equal(live.length, 1);
  assert.equal((live[0] as { live: boolean }).live, true);

  // Before the transcript's first populated frame: the baseline, no motion.
  assert.doesNotMatch(renderGroup(live, new Map()), /coding-arrive/);

  // A wholly new group after attach: title first, then rows 40ms + 32ms apart.
  const fresh = renderGroup(live, new Map([["arrival:attached", true]]));
  assert.match(fresh, /<div class="[^"]*coding-arrive" style="--arrive-delay:0ms"><button[^>]*data-reading-control="activity:/);
  const [first, second] = rowsOf(fresh);
  assert.match(first, /^data-reading-key="invocation:a" class="coding-arrive" style="--arrive-delay:40ms"/);
  assert.match(second, /^data-reading-key="invocation:b" class="coding-arrive" data-predecessor="" style="--arrive-delay:72ms"/);
  // The first row's trunk grows toward the arriving second row on its clock.
  assert.match(first, /data-rail-continue="" data-arriving="" style="--arrive-delay:72ms"/);

  const burst = renderGroup(
    projectTranscript(Array.from({ length: 25 }, (_, i) => shellRow(String(i), "running", "")), latestWindow("request")),
    new Map([["arrival:attached", true]]),
  );
  assert.equal(burst.match(/coding-shimmer/g)?.length, 1);
  const delays = [...burst.matchAll(/--arrive-delay:(\d+)ms/g)].map((hit) => Number(hit[1]));
  assert.ok(Math.max(...delays) <= 150, "a tool burst must not create a long animation queue");

  // One new call joining a known group: only it arrives, without the title delay.
  const joined = renderGroup(
    live,
    new Map([
      ["arrival:attached", true],
      ["arrival:invocation:a", true],
    ]),
  );
  assert.doesNotMatch(joined, /<div class="[^"]*coding-arrive"[^>]*><button[^>]*activity:/);
  const [kept, arriving] = rowsOf(joined);
  assert.doesNotMatch(kept, /^data-reading-key="invocation:a" class="coding-arrive"/);
  assert.match(arriving, /^data-reading-key="invocation:b" class="coding-arrive" data-predecessor="" style="--arrive-delay:0ms"/);

  // Remounts (history paging, reopen, live-to-saved) of seen rows stay still.
  const seen = new Map([
    ["arrival:attached", true],
    ["arrival:invocation:a", true],
    ["arrival:invocation:b", true],
  ]);
  assert.doesNotMatch(renderGroup(live, seen), /coding-arrive|data-arriving/);
  // A settled group never arrives, even if unseen.
  const settled = projectTranscript(
    [shellRow("a", "completed", ""), shellRow("b", "completed", "")],
    latestWindow(),
  );
  assert.equal((settled[0] as { live: boolean }).live, false);
  assert.doesNotMatch(
    renderGroup(settled, new Map([["arrival:attached", true], [settled[0].key, true]])),
    /coding-arrive|data-arriving/,
  );
});

test("thinking never arrives, so a thinking row re-keyed at its checkpoint cannot replay the group", () => {
  const thinking = (id: string): CodingRow => ({
    id,
    kind: "reasoning",
    request_id: "request",
    text: "Checking the tree",
  });
  const tool = shellRow("t", "running", "");
  // Live: provisional thinking identity; saved: the entry identity.
  const saved = projectTranscript([thinking("entry-1"), tool], latestWindow("request"));
  const memory = new Map([
    ["arrival:attached", true],
    ["arrival:row:live:request:0", true],
    ["arrival:invocation:t", true],
  ]);
  const markup = renderGroup(saved, memory);
  assert.match(markup, /data-testid="coding-reasoning"/);
  assert.doesNotMatch(markup, /coding-arrive|data-arriving/);
  // A brand-new group led by thinking still reveals its title and the call.
  const fresh = renderGroup(
    projectTranscript([thinking("entry-2"), shellRow("u", "running", "")], latestWindow("request")),
    new Map([["arrival:attached", true]]),
  );
  assert.match(fresh, /<div class="[^"]*coding-arrive" style="--arrive-delay:0ms"><button/);
  assert.doesNotMatch(fresh, /data-reading-key="row:entry-2" class="coding-arrive"/);
  assert.match(fresh, /data-reading-key="invocation:u" class="coding-arrive" style="--arrive-delay:40ms"/);
});

test("arrival motion is disabled under both reduced-motion settings", async () => {
  const css = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/index.css", import.meta.url), "utf8"),
  );
  for (const block of [
    // Settings > Reduce motion: Off (html.force-motion) opts out of the OS rule.
    css.slice(css.indexOf("@media (prefers-reduced-motion: reduce) {\n\thtml:not(.force-motion)\n\t\t:is(\n\t\t\t.coding-shimmer")),
    css.slice(css.indexOf("html.force-reduced-motion\n\t:is(\n\t\t.coding-shimmer")),
  ]) {
    const rule = block.slice(0, block.indexOf("}"));
    for (const selector of [
      ".coding-arrive,",
      ".coding-arrive [data-rail-in]",
      ".coding-arrive [data-row-content]",
      "[data-rail-continue][data-arriving]",
      ".coding-fold",
    ])
      assert.ok(rule.includes(selector), `${selector} in ${rule}`);
    assert.match(block, /animation: none/);
  }
});
