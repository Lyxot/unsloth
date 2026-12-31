// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useState, useSyncExternalStore } from "react";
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
  const queue = current.unsent ?? [];
  const [page, setPage] = useState<{ queue: CodingInput[]; index: number } | null>(null);
  if (page && page.queue !== queue) setPage(null);
  const index = page?.queue === queue ? page.index : queue.length - 1;
  const input = queue[index] ?? rejected;
  if (!input) return null;
  const images = input.images?.length ?? 0;
  const occupied = Boolean(current.text || current.images.length || current.reading.length);
  return (
    <div className="ml-auto w-fit max-w-[85%] text-right" data-testid="coding-input-recovery">
      <textarea
        key={`${queue.length}:${index}`}
        readOnly
        aria-label="Unsent message"
        className="block field-sizing-content max-h-52 w-full min-w-32 resize-none bg-transparent text-left"
        rows={1}
        data-testid="coding-unsent-draft"
        value={input.text}
      />
      <span className="text-muted-foreground">
        Not sent{images ? ` · ${images} ${images === 1 ? "image" : "images"}` : ""}
      </span>
      {queue.length > 1 && (
        <span className="ml-2 inline-flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Older unsent message"
            className="py-1 hover:underline disabled:opacity-50"
            disabled={index === 0}
            onClick={() => setPage({ queue, index: index - 1 })}
          >Older</button>
          <span aria-live="polite" className="tabular-nums">{index + 1} of {queue.length}</span>
          <button
            type="button"
            aria-label="Newer unsent message"
            className="py-1 hover:underline disabled:opacity-50"
            disabled={index === queue.length - 1}
            onClick={() => setPage({ queue, index: index + 1 })}
          >Newer</button>
        </span>
      )}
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
