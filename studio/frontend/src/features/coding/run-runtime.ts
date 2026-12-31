// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type {
  ExternalStoreAdapter,
  ThreadMessageLike,
} from "@assistant-ui/react";
import { LOCAL_COMMANDS, parseCodingCommand } from "./command-types.ts";
import type { CodingInputDraft, FollowUpDelivery } from "./input.ts";
import {
  type CodingRun,
  type CodingRunState,
  codingCanEdit,
} from "./run-session.ts";
import {
  type TranscriptBlock,
  type TranscriptProjection,
  createTranscriptProjection,
  transcriptWindow,
} from "./transcript-model.ts";

/** Consume only the submitted draft before yielding. Slash commands leave
 * images attached for the next prompt, including when sent from the busy toolbar. */
export async function submitCodingDraft(
  run: CodingRun, text: string, draft?: CodingInputDraft, delivery?: FollowUpDelivery,
) {
  const command = parseCodingCommand(text);
  const extras = command ? undefined : draft?.input(text);
  if (command) draft?.syncText("");
  else draft?.clear();
  try {
    if (command && (command.name === "rewind" || command.name === "fork") && !command.tail) {
      run.requestHistory(command.name);
      return;
    }
    if (command && LOCAL_COMMANDS.some((local) => local.name === command.name)) {
      if (!run.getSnapshot().commands && !(await run.discoverCommands())) {
        throw new Error("Could not confirm the available commands.");
      }
      const { commands, commandsClipped } = run.getSnapshot();
      if (commands && !commandsClipped && !commands.some(
        (native) => native.name === command.name || native.aliases.includes(command.name),
      )) {
        await run.setMode("build");
        return;
      }
    }
    await run.send(text, extras, delivery);
  } catch (reason) {
    run.retainUnsent({ text, ...extras }, reason);
  }
}

const blockText = (block: TranscriptBlock) =>
  block.kind === "activity"
    ? block.summary.text
    : block.row.text ||
      block.row.tool?.title ||
      block.row.tool?.name ||
      "Activity";

// Kept outside the adapter: assistant-ui converts every message again when this function changes.
const convertMessage = (block: TranscriptBlock): ThreadMessageLike => ({
  id: block.key,
  role: block.kind === "user" ? "user" : "assistant",
  content: blockText(block),
  ...(block.kind !== "user"
    ? {
        status: { type: "complete" as const, reason: "unknown" as const },
      }
    : {}),
});

/** assistant-ui owns the composer and run flags; Mimir owns rows and execution.
 * `isDisabled` means the text cannot be edited at all. Whether it can be sent
 * is `codingSendBlockedReason`, enforced by the composer and by `run.send`. */
export function codingRunAdapter(
  state: CodingRunState | null,
  run: CodingRun | null,
  draft?: CodingInputDraft,
  projection: TranscriptProjection = createTranscriptProjection(),
  canEdit = codingCanEdit(state, run),
): ExternalStoreAdapter<TranscriptBlock> {
  return {
    isDisabled: !canEdit,
    isLoading: state?.connection === "loading",
    isRunning: Boolean(state?.native?.active_request || state?.stopping),
    messages: projection.project(state?.rows ?? [], transcriptWindow(state)),
    convertMessage,
    onNew: async (message) => {
      if (!run) throw new Error("Choose a host project folder first.");
      if (
        message.content.some((part) => part.type !== "text") ||
        (message.attachments?.length ?? 0)
      )
        throw new Error(
          "Unsupported composer content. Use the coding image attachment control.",
        );
      const text = message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      await submitCodingDraft(run, text, draft);
    },
    onCancel: async () => {
      await run?.stop();
    },
    unstable_capabilities: { copy: false },
  };
}
