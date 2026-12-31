// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { toast } from "@/lib/toast";
import { useBrowserAgentStore } from "../browser/agent/agent-store.ts";
import { useBrowserStore } from "../browser/store.ts";
import { CodingHttpError } from "./errors.ts";
import type { CodingRun, CodingRunState } from "./run-session.ts";

type Run = {
  getSnapshot: () => Pick<CodingRunState, "connection" | "stopping" | "native">;
  subscribe: CodingRun["subscribe"];
};

// A native turn can outlive the view when the user switches conversations.
const stoppedRequests = new Map<string, string>();

export function createBrowserAccess() {
  let connecting = false;
  let release: ((interrupted: boolean) => void) | undefined;
  const settled = (interrupted = false) => {
    connecting = false;
    release?.(interrupted);
    release = undefined;
  };

  // A first prompt can arrive as soon as the run connects. Never hold it indefinitely.
  function beforeSend() {
    if (document.hidden && useBrowserAgentStore.getState().enabled)
      return Promise.reject(new Error("Return to this chat to connect browser tools before sending."));
    if (!connecting) return;
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        release = undefined;
        reject(new Error("Browser tools are still connecting. Try again or turn off Browser use in Settings."));
      }, 10_000);
      release = (interrupted) => {
        clearTimeout(timeout);
        if (interrupted) reject(new Error("Browser connection interrupted. Return to the chat and try again."));
        else resolve();
      };
    });
  }

  function watch(chat: string, open: NonNullable<CodingRun["openBrowser"]>, run: Run) {
    let link: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 200;
    let unsupported = false;
    function stop() {
      clearTimeout(retry);
      retry = undefined;
      const previous = link;
      link = undefined;
      previous?.abort();
      settled(useBrowserAgentStore.getState().enabled);
    }
    async function connect(controller: AbortController) {
      connecting = true;
      try {
        const { connectCodingBrowser } = await import("./browser-actions.ts");
        if (controller.signal.aborted) return;
        await connectCodingBrowser(chat, open, controller, () => {
          delay = 200;
          settled();
        });
      } catch (reason) {
        if (!controller.signal.aborted && reason instanceof CodingHttpError && [404, 501].includes(reason.status)) {
          unsupported = true;
          toast.error("Browser use is unavailable in this version of Code.");
        }
      } finally {
        controller.abort();
        if (link === controller) {
          link = undefined;
          if (unsupported) settled();
          else {
            connecting = true;
            retry = setTimeout(() => {
              retry = undefined;
              reconcile();
            }, delay);
            delay = Math.min(delay * 2, 8000);
          }
        }
      }
    }
    function reconcile() {
      const { connection, stopping, native } = run.getSnapshot();
      if (native && native.active_request !== stoppedRequests.get(chat)) stoppedRequests.delete(chat);
      if (!useBrowserAgentStore.getState().enabled || document.hidden ||
          connection === "disconnected" || stopping || stoppedRequests.has(chat) || useBrowserStore.getState().chat !== chat) {
        stop();
      } else if (connection === "connected" && !link && !retry && !unsupported) {
        link = new AbortController();
        void connect(link);
      }
    }
    const unwatch = run.subscribe(reconcile);
    const settings = useBrowserAgentStore.subscribe((now, old) => {
      const stopped = now.chats[chat]?.stoppedRun;
      if (stopped && stopped !== old.chats[chat]?.stoppedRun) {
        const request = run.getSnapshot().native?.active_request;
        if (request) stoppedRequests.set(chat, request);
        reconcile();
      } else if (now.enabled !== old.enabled) reconcile();
    });
    const panel = useBrowserStore.subscribe((now, old) => {
      if (now.chat !== old.chat) reconcile();
    });
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    reconcile();
    return () => {
      unwatch();
      settings();
      panel();
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
      stop();
    };
  }
  function verify() {
    if (useBrowserAgentStore.getState().enabled && (document.hidden || connecting))
      throw new Error("Browser connection interrupted. Return to the chat and try again.");
  }
  return { watch, beforeSend, verify };
}
