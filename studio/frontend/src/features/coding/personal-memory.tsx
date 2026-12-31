// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { DisclosureSummary } from "@/components/context-summary";
import { CHAT_MENU_TRIGGER } from "@/features/chat/components/chat-header-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Brain } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useIsAccountOwner } from "@/features/auth";
import { requestLearnedMemory, type LearnedMemory } from "@/features/settings/api/learned-memory";
import { useEffect, useState } from "react";
import type { CodingInputDraft } from "./input";

export function MemoryButton({ draft }: { draft: CodingInputDraft }) {
  const owner = useIsAccountOwner();
  if (!owner) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={CHAT_MENU_TRIGGER} aria-label="Personal memory" title="Personal memory">
          <Brain className="size-icon" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="Personal memory" className="max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-1rem)] overflow-y-auto">
        <h3 className="text-ui-13 font-medium">Personal memory</h3>
        <MemoryList draft={draft} />
      </PopoverContent>
    </Popover>
  );
}

export function PersonalMemory({ draft }: { draft: CodingInputDraft }) {
  const owner = useIsAccountOwner();
  const [open, setOpen] = useState(false);
  if (!owner) return null;
  return (
    <details
      className="border-t border-border/40 pt-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <DisclosureSummary className="text-ui-13">Personal memory</DisclosureSummary>
      {open && <MemoryList draft={draft} />}
    </details>
  );
}

function MemoryList({ draft }: { draft: CodingInputDraft }) {
  const [memory, setMemory] = useState<LearnedMemory | null>();
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let current = true;
    void requestLearnedMemory("").then(
      (result) => { if (current) setMemory(result); },
      () => { if (current) setMemory(null); },
    );
    return () => { current = false; };
  }, [attempt]);
  if (memory === null) {
    return (
      <div className="mt-2 flex items-center justify-between text-ui-12">
        Couldn’t load personal memory.
        <Button size="sm" variant="outline" onClick={() => {
          setMemory(undefined);
          setAttempt(attempt + 1);
        }}>Retry</Button>
      </div>
    );
  }
  if (!memory) return <p role="status" className="mt-2 text-ui-12">Loading memory…</p>;
  const entries = Object.entries(memory.entries);
  if (!memory.enabled || !entries.length) {
    return (
      <p className="mt-2 text-ui-12 text-muted-foreground">
        {memory.enabled ? "No saved memories yet." : "Memory is off."} Manage memory in Settings → Personalization.
      </p>
    );
  }
  return (
    <div className="mt-2 space-y-2 text-ui-12">
      <p className="text-muted-foreground">
        Add a saved detail to your draft. The model sees it when you send the message.
      </p>
      <ul className="max-h-44 divide-y divide-border/40 overflow-y-auto overscroll-contain">
        {entries.map(([key, { value }]) => (
          <li key={key} className="flex items-center gap-2 py-2">
            <div className="min-w-0 grow [overflow-wrap:anywhere]">
              <p className="font-medium">{key}</p>
              <p className="whitespace-pre-wrap text-muted-foreground">{value}</p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="rounded-full"
              aria-label={`Add ${key} to draft`}
              onClick={() => {
                if (draft.getSnapshot().text.trimStart().startsWith("/")) {
                  setNotice("Finish the slash command before adding a memory.");
                  return;
                }
                draft.appendText(`Personal memory · ${key}\n${value}`);
                setNotice("Added to draft.");
              }}
            >
              Add
            </Button>
          </li>
        ))}
      </ul>
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
