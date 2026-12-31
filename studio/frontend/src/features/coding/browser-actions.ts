// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { takeSseFrame } from "../../lib/sse-framing.ts";
import { agentChat, patchAgentChat, useBrowserAgentStore } from "../browser/agent/agent-store.ts";
import { parseBrowserAction, runBrowserAction, webTarget } from "../browser/agent/executor.ts";
import { currentEntry, useBrowserStore } from "../browser/store.ts";

const WEB_ACTIONS = new Set(["navigate", "reload", "snapshot", "find", "click", "type", "select", "scroll", "press", "tabs"]);
const DISCONNECTED = "Browser access ended.";
const STALL_MS = 15_000;

export async function connectCodingBrowser(
  chat: string,
  open: (signal: AbortSignal) => Promise<Response>,
  link: AbortController,
  onReady: () => void,
) {
  const { signal } = link;
  const pending = new Map<string, AbortController>();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ready = false;
  const stop = () => {
    for (const action of pending.values()) action.abort();
    void reader?.cancel().catch(() => undefined);
  };
  const unwatchPanel = useBrowserStore.subscribe((store, previous) => {
    if (store.chat !== chat || (!store.open && pending.size)) return link.abort();
    const { tabId, working, question } = agentChat(chat);
    if (!tabId || store.tabs === previous.tabs) return;
    const tab = store.tabs.find((item) => item.id === tabId);
    if (!tab || !webTarget(tab, chat)) {
      if (working) link.abort();
      else patchAgentChat(chat, { tabId: null });
      return;
    }
    if (!question) return;
    const before = previous.tabs.find((item) => item.id === tabId);
    if (
      before && (
        currentEntry(tab) !== currentEntry(before) ||
        tab.displayUrl !== before.displayUrl ||
        tab.reloadKey !== before.reloadKey ||
        (!before.loading && tab.loading)
      )
    ) link.abort();
  });
  const unwatchStop = useBrowserAgentStore.subscribe(({ chats }) => {
    const key = chats[chat]?.stoppedRun;
    if (key && pending.has(key)) link.abort();
  });
  const timeout = () => link.abort(new DOMException(DISCONNECTED, "TimeoutError"));
  let timer = setTimeout(timeout, STALL_MS);
  signal.addEventListener("abort", stop, { once: true });

  function accept(data: string) {
    const event = JSON.parse(data);
    if (!ready) {
      if (event?.ready !== true) throw new Error(DISCONNECTED);
      const { activeTabId, tabs } = useBrowserStore.getState();
      const front = tabs.find((tab) => tab.id === activeTabId);
      patchAgentChat(chat, { tabId: front && webTarget(front, chat) ? front.id : null });
      ready = true;
      return onReady();
    }
    if (typeof event?.cancelled === "string") return pending.get(event.cancelled)?.abort();
    const action = parseBrowserAction(event?.browser_action);
    if (
      !action || action.sessionId !== chat || !WEB_ACTIONS.has(action.op) ||
      action.x !== undefined || action.y !== undefined
    ) throw new Error(DISCONNECTED);
    if (pending.has(action.id)) return;
    const store = useBrowserStore.getState();
    if (!store.open) store.openPanel();
    if (!agentChat(chat).tabId) {
      const front = store.tabs.find((tab) => tab.id === store.activeTabId);
      if (front && webTarget(front, chat)) patchAgentChat(chat, { tabId: front.id });
    }
    const controller = new AbortController();
    pending.set(action.id, controller);
    // Keep reading cancellation frames while the executor waits for an answer.
    void runBrowserAction(action, {
      chat, runKey: action.id, signal: controller.signal,
      webOnly: true, fullAccess: false, userText: "",
    }).catch(() => link.abort()).finally(() => pending.delete(action.id));
  }

  try {
    const store = useBrowserStore.getState();
    if (signal.aborted || store.chat !== chat) return;
    const response = await open(signal);
    if (!response.body || !response.headers.get("Content-Type")?.startsWith("text/event-stream"))
      throw new Error(DISCONNECTED);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (signal.aborted) return;
      if (chunk.done) throw new Error(DISCONNECTED);
      clearTimeout(timer);
      timer = setTimeout(timeout, STALL_MS);
      buffer += decoder.decode(chunk.value, { stream: true });
      let frame = takeSseFrame(buffer);
      while (frame && !signal.aborted) {
        const data = frame.event.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n");
        if (data) accept(data);
        buffer = frame.remainder;
        frame = takeSseFrame(buffer);
      }
    }
  } finally {
    clearTimeout(timer);
    unwatchPanel();
    unwatchStop();
    signal.removeEventListener("abort", stop);
    stop();
  }
}
