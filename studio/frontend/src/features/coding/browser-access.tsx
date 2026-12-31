// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { Switch } from "@/components/ui/switch";
import { CursorInWindowIcon } from "@/lib/browser-use-icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { CodingHttpError } from "./errors";
import type { CodingRun } from "./run-session";

function connectionError(reason: unknown): string {
  if (reason instanceof CodingHttpError) {
    if ([404, 501].includes(reason.status)) return "Browser use is unavailable in this version of Code.";
    return reason.message;
  }
  return "Browser access ended. Turn it on again to reconnect.";
}

export function CodingBrowserAccess({ chat, run, web }: { chat: string; run: CodingRun; web: boolean }) {
  const id = useId();
  const link = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<"off" | "connecting" | "ready">("off");
  const [error, setError] = useState("");
  const connected = () => {
    const state = run.getSnapshot();
    return state.connection === "connected" && !state.stopping;
  };
  const available = useSyncExternalStore(run.subscribe, connected);
  useLayoutEffect(() => {
    const stop = () => link.current?.abort();
    const hidden = () => {
      if (document.hidden) stop();
    };
    const unsubscribe = run.subscribe(() => {
      if (!connected()) stop();
    });
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", hidden);
      stop();
    };
  }, [run, chat]);

  async function toggle(on: boolean) {
    if (!on) return link.current?.abort();
    if (link.current || !run.openBrowser || !connected() || document.hidden) return;
    const controller = new AbortController();
    link.current = controller;
    setError("");
    setStatus("connecting");
    try {
      const { connectCodingBrowser } = await import("./browser-actions");
      await connectCodingBrowser(chat, run.openBrowser, controller, () => setStatus("ready"));
    } catch (reason) {
      if (!controller.signal.aborted) setError(connectionError(reason));
    } finally {
      if (controller.signal.reason?.name === "TimeoutError") setError(connectionError(controller.signal.reason));
      controller.abort();
      link.current = null;
      setStatus("off");
    }
  }

  if (!web && status === "off") return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-border/70 px-3 py-2 text-ui-12">
      <HugeiconsIcon icon={CursorInWindowIcon} className="size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <label className="font-medium" htmlFor={id}>Let Code use web tabs in this chat</label>
        <p className="text-muted-foreground" role="status" id={`${id}-status`}>
          {error || (!available ? "Waiting for the chat to connect."
            : status === "connecting" ? "Connecting…"
            : status === "ready" ? "On until you leave this chat or close the panel."
            : "Site permissions and approvals still apply.")}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-status`}
        aria-busy={status === "connecting"}
        checked={status !== "off"}
        disabled={!available || !run.openBrowser}
        onCheckedChange={toggle}
      />
    </div>
  );
}
