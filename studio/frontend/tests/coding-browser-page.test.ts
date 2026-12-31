// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { codingSurface } from "../src/features/coding/panel-address.ts";
import { panelTabId } from "../src/features/coding/workspace-model.ts";

register("./helpers/browser-executor-resolver.mjs", import.meta.url);
const { connectCodingBrowser } = await import("../src/features/coding/browser-actions.ts");
const { agentChat, answerQuestion, stopBrowserAgent } = await import("../src/features/browser/agent/agent-store.ts");
const { chatTabs, currentEntry, useBrowserStore } = await import(
  "../src/features/browser/store.ts"
);
const { serializeTabSession, parseTabSession } = await import(
  "../src/features/browser/tab-session.ts"
);
const state = useBrowserStore.getState;

test("Coding shares browser tabs, selection, ordering, reopening and session restore, scoped by conversation", () => {
  const chat = "coding:one";
  state().showChat(chat);
  state().newTab();
  const first = state().activeTabId!;
  const file = { kind: "file", path: "src/α:β.ts", line: null } as const;
  const agent = {
    kind: "agent",
    child: { handle: "worker:α", attempt: 2 },
  } as const;
  const open = (key: string, tab?: string) =>
    state().openSurface({ surface: "workspace", key }, tab);
  open(panelTabId(file), first);
  assert.equal(state().activeTabId, first);
  open(panelTabId(agent));
  const child = state().activeTabId!;
  open(panelTabId(agent));
  assert.equal(chatTabs(state()).length, 2);
  state().moveTab(child, 0);
  state().closeTab(child);
  assert.equal(state().activeTabId, first);
  state().reopenTab();
  const reopened = state().activeTabId;
  assert.equal(chatTabs(state())[0].id, reopened);
  const popup = state().openTabIn(chat, "https://example.org/", {
    background: true,
  });
  assert.equal(state().activeTabId, reopened);
  assert.equal(chatTabs(state())[2].id, popup);
  state().showChat("single:one");
  assert.ok(
    chatTabs(state()).every((tab) => currentEntry(tab).kind === "newtab"),
  );
  state().showChat(chat);
  assert.equal(state().activeTabId, reopened);
  const session = parseTabSession(serializeTabSession(state()));
  assert.deepEqual(
    session.tabs
      .filter((tab) => tab.chat === chat)
      .map((tab) => {
        const entry = currentEntry(tab);
        return entry.kind === "surface" && entry.surface === "workspace"
          ? codingSurface(entry.key)
          : entry.kind;
      }),
    [agent, file, "web"],
  );
  assert.equal(session.chats[chat].activeTabId, reopened);
});

test("unknown or malformed Coding surfaces never select an agent", () => {
  for (const key of [
    "agent:",
    "agent:null",
    'agent:["",-1]',
    'agent:["id","1"]',
    "future",
  ])
    assert.equal(codingSurface(key), null);
});

function browser(chat: string, open = true) {
  state().showChat(chat);
  if (open) state().openPanel();
  else state().closePanel();
  const link = new AbortController();
  const results: { session_id: string; result: { ok: boolean; text?: string } }[] = [];
  const globals = globalThis as Record<string, unknown>;
  globals.__panel = false;
  globals.__authFetch = async (_path: string, init: { body: string }) => {
    results.push(JSON.parse(init.body));
    return new Response();
  };
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const done = connectCodingBrowser(chat, async () => new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  }), link, () => {});
  const write = (data: string) => stream.enqueue(new TextEncoder().encode(data));
  write(': ping\r\n\r\ndata: {"rea');
  write('dy":true}\n\n');
  function send(event: unknown) {
    write(`data: ${JSON.stringify(event)}\n\n`);
    return new Promise<void>((resolve) => setImmediate(resolve));
  }
  const action = (id: string, op: string, fields = {}) =>
    send({ browser_action: { id, op, session_id: chat, ...fields } });
  return { link, done, send, action, results, stream };
}

test("Code opens a closed panel on demand and keeps the link between uses", async () => {
  const chat = "coding:panel";
  const { action, done, results, link } = browser(chat, false);
  try {
    assert.equal(state().open, false);
    await action("list-after-close", "tabs");
    assert.equal(state().open, true);
    assert.equal(results[0].result.ok, true);
    const tab = state().openTabIn(chat, "https://guide.example/")!;
    state().updateTab(tab, { loading: false });
    state().closePanel();
    assert.equal(link.signal.aborted, false);
    await action("snapshot-after-close", "snapshot");
    const question = agentChat(chat).question;
    assert.equal(question?.host, "guide.example");
    const globals = globalThis as Record<string, unknown>;
    let attempts = 0;
    globals.__frameAgent = async (_tab: string, op: { op: string }, _code: string, timeout: number) => {
      if (!attempts++) return new Promise((resolve) => setTimeout(() => resolve(null), timeout));
      return { installed: true, result: op.op === "status"
        ? { ok: true, quietMs: 1000 }
        : { ok: true, text: "Guide content", links: [] } };
    };
    answerQuestion(question.id, true);
    for (let i = 0; i < 280 && results.length < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(results[1]?.result.text ?? "", /Guide content/);
  } finally {
    Reflect.deleteProperty(globalThis, "__frameAgent");
    link.abort();
    await done;
  }
});

test("Code browser targets only this chat’s web tabs even with a file in front", async () => {
  const chat = "coding:tabs";
  const { link, done, results, action } = browser(chat);
  try {
    state().openSurface({ surface: "workspace", key: "plan" });
    state().openTabIn("single:other", "https://other.example/");
    state().openTabIn(chat, "https://first.example/");
    state().openTabIn(chat, "http://localhost:8080/");
    const second = state().openTabIn(chat, "https://second.example/");
    state().openFile({ blob: new Blob(["private"]), name: "private.txt", contentType: "text/plain" });
    await action("file", "snapshot");
    assert.equal(agentChat(chat).tabId, null);
    await action("list", "tabs");
    await action("select", "tabs", { tab: 2 });
    assert.equal(state().activeTabId, second);
    await action("invalid", "tabs", { tab: 3 });
    assert.equal(state().activeTabId, second);
    assert.deepEqual(results.map(({ session_id, result }) => [session_id, result.ok]),
      [[chat, false], [chat, true], [chat, true], [chat, false]]);
    assert.equal(results[1].result.text, "1. Web page on first.example\n2. Web page on second.example");
    state().closeTab(second!);
    assert.equal(agentChat(chat).tabId, null);
    assert.equal(link.signal.aborted, false);
  } finally {
    link.abort();
    await done;
  }
});

test("Code browser consent expires on matching cancellation and stream loss", async () => {
  const chat = "coding:ask";
  const { done, send, action, stream } = browser(chat);
  const url = "https://ask.example/";
  await action("ask", "navigate", { url });
  const first = agentChat(chat).question;
  assert.equal(first?.host, "ask.example");
  await send({ cancelled: "older" });
  assert.equal(agentChat(chat).question, first);
  await send({ cancelled: "ask" });
  assert.equal(agentChat(chat).question, null);
  await action("again", "navigate", { url });
  assert.ok(agentChat(chat).question);
  stream.close();
  await assert.rejects(done, /Browser access ended/);
  assert.equal(agentChat(chat).question, null);
});

test("Code browser reload invalidates only the target page’s pending approval", async () => {
  for (const native of [false, true]) {
    const chat = `coding:reload-${native}`;
    const { link, done, action } = browser(chat);
    try {
      const other = state().openTabIn(chat, "https://other.example/")!;
      const target = state().openTabIn(chat, "https://reload.example/")!;
      state().updateTab(target, { loading: false });
      await action(`reload-${native}`, "snapshot");
      const prompt = agentChat(chat).question;
      assert.ok(prompt);
      state().reload(other);
      state().updateTab(target, { title: "Updated title" });
      assert.equal(agentChat(chat).question, prompt);
      if (native) state().updateTab(target, { loading: true });
      else state().reload(target);
      assert.equal(agentChat(chat).question, null);
      assert.equal(link.signal.aborted, true);
    } finally {
      link.abort();
      await done;
    }
  }
});

test("Code browser protocol rejects unsupported actions and mismatched sessions", async () => {
  for (const [id, op, fields] of [
    ["script", "evaluate", {}], ["foreign", "tabs", { session_id: "coding:other" }],
    ["point", "click", { x: 1, y: 2 }],
  ] as const) {
    const { done, action, stream, results } = browser(`coding:${id}`);
    const rejected = assert.rejects(done, /Browser access ended/);
    await action(id, op, fields);
    if (stream.desiredSize) stream.close();
    await rejected;
    assert.deepEqual(results, []);
  }
});

test("Code browser Stop, closing the panel and switching chats revoke the grant", async () => {
  const chat = "coding:stop";
  for (const [id, leave] of [
    ["stop", () => stopBrowserAgent(chat)], ["close", () => state().closePanel()], ["switch", () => state().showChat("single:next")],
  ] as const) {
    const { action, link, done } = browser(chat);
    await action(id, "navigate", { url: "https://ask.example/" });
    assert.ok(agentChat(chat).question, id);
    leave();
    assert.equal(link.signal.aborted, true);
    await done;
    assert.equal(agentChat(chat).question, null);
  }
});
