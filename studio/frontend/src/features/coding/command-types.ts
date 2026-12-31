// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

/** Effective native registry metadata, not a copied terminal menu. */
export interface CodingCommand {
  name: string;
  aliases: string[];
  description: string;
  argument: string | null;
  availability: "any" | "idle-only";
}
export interface CommandCatalog {
  conversation_id: string;
  commands: CodingCommand[];
  clipped?: boolean;
}
export type CommandOutcome = {
  conversation_id: string;
  operation_id: string;
} & (
  | { outcome: "handled" }
  | { outcome: "display"; text: string; clipped?: boolean }
  | { outcome: "submitted"; request_id: string }
);
export interface CommandReceipt {
  conversation_id: string;
  operation_id: string;
  status: "pending" | "completed" | "failed";
  result?: CommandOutcome;
  error?: { code: string; message: string };
}
export interface SessionUsage {
  stale?: boolean;
  context_window?: number | null;
  prompt_tokens?: {
    used_prompt_tokens: number;
    confirmed_prompt_tokens: number;
    estimated_tail_tokens: number;
    provider_confirmed: boolean;
  } | null;
  request_usage?: { input_tokens: number; output_tokens: number } | null;
  /** The current or last request of the main conversation; null until one runs. */
  execution?: {
    /** On this browser's clock: the run rebases Studio's `elapsed_ms` on receipt.
     * Null when unknown or finished. */
    started_at_ms: number | null;
    /** Null while it runs; then Mimir's consumed time for the request. */
    duration_ms: number | null;
    /** Added by Studio's backend while it runs: how long it had run when sent. */
    elapsed_ms?: number;
  } | null;
  /** The last completed model response, from its first streamed byte to its end. */
  last_response?: { output_tokens: number; duration_ms: number } | null;
}

/** Puts a running request's start on this browser's clock; the plugin's clock may be another machine's. */
export function onBrowserClock<T extends { usage?: SessionUsage | null }>(
  holder: T,
  now: number,
): T {
  const execution = holder.usage?.execution;
  if (!execution) return holder;
  const { elapsed_ms: elapsed, ...rest } = execution;
  return {
    ...holder,
    usage: {
      ...holder.usage,
      execution: {
        ...rest,
        started_at_ms:
          elapsed === undefined || rest.duration_ms !== null
            ? null
            : now - elapsed,
      },
    },
  };
}

/** Any leading slash is a command attempt, including unknown/terminal-only names. */
export function parseCodingCommand(text: string) {
  const input = text.trimStart();
  if (!input.startsWith("/")) return null;
  const split = input.slice(1).search(/\s/);
  return split < 0
    ? { name: input.slice(1), tail: "" }
    : { name: input.slice(1, split + 1), tail: input.slice(split + 2).trim() };
}

/** Browser-side commands, run only when the native registry lacks them. */
export const LOCAL_COMMANDS: readonly CodingCommand[] = [
  {
    name: "build",
    aliases: [],
    description: "Leave plan mode",
    argument: null,
    availability: "any",
  },
];

const HISTORY_COMMANDS: readonly CodingCommand[] = [
  { name: "fork", aliases: [], description: "Start a new chat from the latest reply", argument: null, availability: "idle-only" },
  { name: "rewind", aliases: [], description: "Choose an earlier prompt to edit", argument: null, availability: "idle-only" },
];

/** What a new chat can begin with before it exists: picking one on the landing
 * starts the chat with it. The registry is per chat, so these are Studio's words. */
export const START_COMMANDS: readonly CodingCommand[] = [
  {
    name: "goal",
    aliases: [],
    description: "Keep working until a review agrees the goal is done",
    argument: null,
    availability: "idle-only",
  },
  {
    name: "plan",
    aliases: [],
    description: "Plan first; nothing changes until you approve the plan",
    argument: "task",
    availability: "idle-only",
  },
];

/** The registry's commands, then the browser's own where the registry lacks them and they apply:
 * leaving plan mode only while planning. */
export function offeredCommands(
  native: readonly CodingCommand[] | null,
  mode: string | undefined,
  history = false,
): CodingCommand[] {
  const known = (name: string) =>
    native?.some(
      (command) => command.name === name || command.aliases.includes(name),
    );
  return [
    ...(native ?? []),
    ...(history ? HISTORY_COMMANDS.filter((item) => !known(item.name)) : []),
    ...(mode === "plan"
      ? LOCAL_COMMANDS.filter((local) => !known(local.name))
      : []),
  ];
}
