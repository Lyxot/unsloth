// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { DisclosureSummary } from "@/components/context-summary";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { ProjectOverlap } from "./run-types";

/** A per-submission warning, not an ownership or filesystem control. */
export function ProjectOverlapDialog({
  overlap,
  disabled,
  onContinue,
  onCancel,
  onCloseFocus,
}: {
  overlap: ProjectOverlap | null;
  disabled: boolean;
  onContinue: (remember: boolean) => void;
  onCancel: () => void;
  onCloseFocus: () => void;
}) {
  const [remember, setRemember] = useState(false);
  return (
    <AlertDialog
      open={Boolean(overlap)}
      onOpenChange={(open) => {
        if (!open) {
          setRemember(false);
          onCancel();
        }
      }}
    >
      <AlertDialogContent
        className="max-h-[90dvh] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onCloseFocus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            Other work is active in this project
          </AlertDialogTitle>
          <AlertDialogDescription>
            Another chat is working in this project folder. Your message hasn't
            been sent. Continue only if you want both chats working here.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="min-w-0 space-y-3 text-sm">
          <p
            className="break-all rounded-lg bg-muted p-3 font-mono text-xs"
            data-testid="coding-overlap-cwd"
          >
            {overlap?.cwd}
          </p>
          <details className="min-w-0 rounded-lg border border-border/60 p-3">
            <DisclosureSummary>
              {overlap?.conversations.length ?? 0} other active coding
              conversation(s)
            </DisclosureSummary>
            <ul className="mt-2 max-h-24 space-y-1 overflow-y-auto break-all font-mono text-xs">
              {overlap?.conversations.map(({ id }) => (
                <li key={id}>{id}</li>
              ))}
            </ul>
          </details>
          <p className="text-muted-foreground">
            Studio doesn't lock the folder, so both chats can change the same
            files.
          </p>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={remember} onCheckedChange={(value) => setRemember(value === true)} />
            Don’t warn again for this project in this browser
          </label>
          {disabled && (
            <output className="block">
              Wait for the chat to connect before continuing. You can cancel
              this message now.
            </output>
          )}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>
            Cancel prompt
          </AlertDialogCancel>
          <AlertDialogAction disabled={disabled} onClick={() => onContinue(remember)}>
            Continue anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
