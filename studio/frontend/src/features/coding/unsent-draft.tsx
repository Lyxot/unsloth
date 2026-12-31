// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useSyncExternalStore } from "react";
import type { CodingInput, CodingInputDraft } from "./input";

export function CodingUnsentDraft({
  input: rejected, draft, canEdit, onRestore,
}: {
  input?: CodingInput;
  draft: CodingInputDraft;
  canEdit: boolean;
  onRestore: () => void;
}) {
  const current = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const input = current.unsent?.[0] ?? rejected;
  if (!input) return null;
  const occupied = Boolean(current.text || current.images.length || current.reading.length);
  return (
    <div className="ml-auto w-fit max-w-[85%] text-right" data-testid="coding-input-recovery">
      <textarea
        readOnly
        aria-label="Unsent message"
        className="block field-sizing-content max-h-52 w-full min-w-32 resize-none bg-transparent text-left"
        rows={1}
        data-testid="coding-unsent-draft"
        value={input.text}
      />
      <span className="text-muted-foreground">Not sent</span>
      <button
        type="button"
        className="ml-2 text-muted-foreground underline-offset-2 hover:underline disabled:opacity-50"
        disabled={!canEdit || occupied}
        title={occupied ? "Clear the current draft to restore this input." : undefined}
        onClick={() => {
          draft.restore(input);
          onRestore();
        }}
      >
        Restore input
      </button>
    </div>
  );
}
