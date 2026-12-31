// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { RewindPicker } from "@/components/assistant-ui/rewind-dialog";
import { rewindPickerEntries } from "@/features/chat/utils/rewind";
import { Button } from "@/components/ui/button";
import { useChatPreferencesStore } from "@/features/chat/stores/chat-preferences-store";
import { effectiveSendShortcut } from "@/features/chat/utils/composer-preferences";
import { Pencil } from "lucide-react";
import { ForkIcon } from "@/lib/fork-icon";
import { UndoIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { CodingInputDraft } from "./input";
import { messageActionButton } from "./message-actions";
import type { CodingRun } from "./run-session";
import type { CodingRow } from "./run-types";
import { codingSession } from "./shared-session";
import { HistoryActions, PromptEditor } from "./transcript";
import { IconButton } from "./ui";

type Target = {
  action: "fork" | "rewind" | "edit";
  row: CodingRow;
  leaf: string;
};

function occupied(draft: CodingInputDraft) {
  const { text, images, reading } = draft.getSnapshot();
  return Boolean(text || images.length || reading.length);
}

function InlineEdit({ row, busy, enabled, cancel, send }: {
  row: CodingRow;
  busy: boolean;
  enabled: boolean;
  cancel: () => void;
  send: (text: string) => void;
}) {
  const [text, setText] = useState(row.text ?? "");
  const shortcut = useChatPreferencesStore((s) => s.sendShortcut);
  const command = text.trimStart().startsWith("/");
  const blocked = busy || !enabled || command || !text.trim();
  return (
    <form
      className="my-4 flex w-full flex-col rounded-xl bg-muted"
      data-reading-key={row.id}
      data-native-entry={row.id}
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) send(text);
      }}
    >
      <textarea
        aria-label="Edit message"
        autoFocus
        dir="auto"
        disabled={busy}
        value={text}
        className="field-sizing-content max-h-64 min-h-20 w-full resize-none bg-transparent px-5 py-3.5 outline-none"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || busy) return;
          if (event.key === "Escape") cancel();
          if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
          if (effectiveSendShortcut(shortcut, text) === "mod-enter" && !event.metaKey && !event.ctrlKey) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }}
      />
      <div className="mx-4 mb-4 flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted-foreground">
          {command
            ? "Use the main composer for slash commands."
            : "Sending replaces this turn and later messages. Project files stay unchanged."}
          {Boolean(row.image_count) && " Only text will be sent."}
        </span>
        <Button variant="outline" type="button" disabled={busy} onClick={cancel}>Cancel</Button>
        <Button variant="dark" type="submit" disabled={blocked}>Send</Button>
      </div>
    </form>
  );
}

export function HistoryControls({
  run, draft, enabled, children,
}: {
  run: CodingRun | null | undefined;
  draft: CodingInputDraft;
  enabled: boolean;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<Target | null>(null);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<{ rows: CodingRow[]; leaf: string } | null>(null);
  useEffect(() => run?.onHistoryCommand((action) => {
    const leaf = run.branchPoint();
    if (!enabled || !leaf || target || busy || run.getSnapshot().viewingEarlier) {
      toast.info("Return to the latest messages in an idle chat to change history.");
      return;
    }
    const rows = run.getSnapshot().rows.filter((row) => row.entry_id && !row.clipped);
    if (action === "rewind") {
      if (occupied(draft)) {
        toast.info("Send or clear your draft before changing history.");
        return;
      }
      setPicker({ rows: rows.filter((r) => r.kind === "user" && !r.answer && !r.plan && !r.goal_event && r.text?.trim() && (!r.image_count || r.images_separate)), leaf });
      return;
    }
    const row = rows.reverse().find((r) => r.kind === "assistant" && r.text?.trim());
    if (row) setTarget({ action, row, leaf });
    else toast.info("Wait for a saved reply before forking.");
  }), [run, enabled, target, busy, draft]);
  const select = useCallback((row: CodingRow) => {
    if (!row.entry_id || row.clipped) return null;
    function choose(action: Target["action"]) {
      const leaf = run?.branchPoint();
      if (!leaf) return;
      if (action !== "fork" && occupied(draft)) {
        toast.info("Send or clear your draft before changing history.");
        return;
      }
      setTarget({ action, row, leaf });
    }
    return (
      <>
        {row.kind === "user" && (
          <IconButton label="Edit message" title="Edit message" className={messageActionButton} onClick={() => choose("edit")}>
            <Pencil aria-hidden />
          </IconButton>
        )}
        {row.kind === "user" && (
          <IconButton label="Rewind to this message" title="Rewind to this message" className={messageActionButton} onClick={() => choose("rewind")}>
            <HugeiconsIcon icon={UndoIcon} strokeWidth={1.75} aria-hidden />
          </IconButton>
        )}
        <IconButton label="Fork conversation" title="Fork conversation" className={messageActionButton} onClick={() => choose("fork")}>
          <HugeiconsIcon icon={ForkIcon} strokeWidth={1.75} aria-hidden />
        </IconButton>
      </>
    );
  }, [draft, run]);
  const rewind = target?.action === "rewind";
  const editing = target?.action === "edit";
  async function confirm(revision?: string) {
    const before = codingSession.getSnapshot();
    if (!run || !target?.row.entry_id || busy || before.pending || before.draft !== draft) return;
    if ((rewind || editing) && occupied(draft)) {
      toast.info("Send or clear your draft before changing history.");
      return;
    }
    const route = run.getSnapshot().native?.configuration;
    if (editing && (!route?.provider || !route.model)) {
      toast.info("Choose a model before editing.");
      return;
    }
    const keepPrompt = codingSession.branchPromptSaver();
    setBusy(true);
    let applied = false;
    try {
      const result = await run.branch(target.action === "edit" ? "rewind" : target.action, target.row.entry_id, target.leaf);
      applied = true;
      const prompt = revision ?? result.editor_text;
      if (prompt && !keepPrompt(result.conversation_id, prompt)) {
        toast.info("Your existing draft was kept.");
        return;
      }
      const current = codingSession.getSnapshot();
      if (current.openingGeneration !== before.openingGeneration || current.pending || current.draft !== draft) {
        void codingSession.refreshConversations();
        return;
      }
      const opened = revision && route?.model && route.provider
        ? await codingSession.reopenEdit(result.conversation_id, revision, { provider: route.provider, model: route.model })
        : await codingSession.openConversation(result.conversation_id);
      const next = codingSession.getSnapshot();
      if (!opened || next.active?.id !== result.conversation_id || next.pending) return;
      if (!editing) toast.success(rewind ? "Conversation rewound" : "Opened a new fork");
    } catch (error) {
      void codingSession.refreshConversations();
      toast.error(error instanceof Error ? error.message : "Check the conversation before trying again.");
    } finally {
      setBusy(false);
      if (applied || !editing) setTarget(null);
    }
  }
  return (
    <HistoryActions.Provider value={enabled && !editing ? select : null}>
      <PromptEditor.Provider value={editing && target ? {
        id: target.row.id,
        content: <InlineEdit row={target.row} busy={busy} enabled={enabled}
          cancel={() => setTarget(null)} send={(text) => void confirm(text)} />,
      } : null}>
        {children}
      </PromptEditor.Provider>
      {busy && editing && (
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogTitle>Updating conversation…</AlertDialogTitle>
            <AlertDialogDescription>Restoring the selected turn before sending your edit.</AlertDialogDescription>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {picker && (
        <RewindPicker
          entries={rewindPickerEntries(picker.rows.map((row) => ({ id: row.id, role: "user", content: row.text })))}
          onPick={(id) => {
            const row = picker.rows.find((item) => item.id === id);
            if (row && run?.branchPoint() === picker.leaf) setTarget({ action: "edit", row, leaf: picker.leaf });
            else toast.info("The conversation changed. Choose a prompt again.");
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}
      <AlertDialog open={Boolean(target) && !editing} onOpenChange={(open) => { if (!open && !busy) setTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{rewind ? "Rewind to this message?" : "Fork this conversation?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {rewind
                ? "This message and later turns will leave the current conversation. The prompt text returns to your draft. Project files and commands won’t be undone."
                : "Open a new chat from this point. The original chat and project files stay unchanged. The fork asks before edits and commands."}
              {!rewind && target?.row.kind === "user" && " The selected prompt will be an unsent draft."}
              {Boolean(target?.row.image_count) && " Reattach any images before sending."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="line-clamp-3 break-words rounded-lg bg-muted p-3 text-sm">{target?.row.text}</p>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy || !enabled} onClick={(event) => { event.preventDefault(); void confirm(); }}>
              {busy ? "Working…" : rewind ? "Rewind" : "Fork"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </HistoryActions.Provider>
  );
}
