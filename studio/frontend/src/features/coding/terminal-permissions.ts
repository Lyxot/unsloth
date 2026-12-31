// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { PermissionMode } from "../chat/stores/chat-runtime-store";
import type { PermissionChange, PermissionsReply, RunApi } from "./run-types.ts";

export const isPermissionCommand = (name: string) =>
  name === "permissions" || name === "studio.sandbox-terminal:permissions";

/** What the session may do without asking: terminal commands, and file edits. */
export interface Permissions {
  terminal: PermissionMode;
  edits: "ask" | "allow";
  /** File edits are allowed until the current goal ends. */
  allowEditsUntilGoalEnds: boolean;
  /** One-shot warning from the plugin about reading or saving this setting. */
  notice?: string;
}

export type TerminalPermissions =
  | { kind: "unavailable" }
  | { kind: "ready"; permissions: Permissions }
  | { kind: "changing"; previous: Permissions }
  | { kind: "unknown" };

type PermissionApi = Pick<RunApi, "permissions">;

const TERMINAL_MODES: readonly unknown[] = ["ask", "auto", "off", "full"];

function parsePermissions(id: string, reply: PermissionsReply): Permissions | null {
  if (reply.conversation_id !== id)
    throw new Error("Unsloth received permissions for a different chat. Try again.");
  const { terminal, edits, allow_edits_until_goal_ends } = reply;
  if (terminal === null && edits === null && allow_edits_until_goal_ends === null) return null;
  if (
    !TERMINAL_MODES.includes(terminal) ||
    (edits !== "ask" && edits !== "allow") ||
    typeof allow_edits_until_goal_ends !== "boolean"
  )
    throw new Error("Unsloth couldn't read the terminal permissions.");
  return {
    terminal: terminal as PermissionMode,
    edits,
    allowEditsUntilGoalEnds: allow_edits_until_goal_ends,
    ...(typeof reply.notice === "string" && { notice: reply.notice }),
  };
}

async function readPermissions(id: string, api: PermissionApi, change?: PermissionChange) {
  if (!api.permissions) return null;
  return parsePermissions(id, await api.permissions(id, change));
}

function applied(permissions: Permissions, change: PermissionChange) {
  return (
    (change.terminal === undefined || permissions.terminal === change.terminal) &&
    (change.edits === undefined || permissions.edits === change.edits) &&
    (change.allow_edits_until_goal_ends === undefined ||
      permissions.allowEditsUntilGoalEnds === change.allow_edits_until_goal_ends)
  );
}

export async function changePermissions(id: string, api: PermissionApi, change: PermissionChange) {
  const confirmed = await readPermissions(id, api, change);
  if (confirmed === null) throw new Error("The Unsloth terminal plugin is unavailable.");
  if (!applied(confirmed, change)) throw new Error("The permission change did not take effect.");
  return confirmed;
}

export function createTerminalPermissions(
  id: string,
  api: PermissionApi,
  publish: (value: TerminalPermissions) => void,
) {
  let revision = 0;
  let pendingRead: Promise<void> | null = null;
  let state: TerminalPermissions = { kind: "unknown" };
  const set = (next: TerminalPermissions) => {
    state = next;
    publish(next);
  };
  const same = (a: Permissions, b: Permissions) =>
    a.terminal === b.terminal && a.edits === b.edits && a.allowEditsUntilGoalEnds === b.allowEditsUntilGoalEnds;
  function refresh() {
    if (state.kind === "changing") return;
    if (pendingRead) return pendingRead;
    const current = revision;
    pendingRead = readPermissions(id, api).then((permissions) => {
      if (current !== revision) return;
      if (permissions === null) {
        if (state.kind !== "unavailable") set({ kind: "unavailable" });
      } else if (permissions.notice || state.kind !== "ready" || !same(state.permissions, permissions)) {
        set({ kind: "ready", permissions });
      }
    }).catch(() => {
      if (current === revision) set({ kind: "unknown" });
    }).finally(() => {
      if (current === revision) pendingRead = null;
    });
    return pendingRead;
  }
  return {
    refresh,
    async verifyBeforeSend(shown: TerminalPermissions | null = state) {
      if (!api.permissions) return;
      const displayed = shown?.kind === "ready" ? shown.permissions : null;
      // A background read may have captured the old policy before Send.
      // Only a first read, with no displayed choice yet, can serve both.
      if (displayed && pendingRead) await pendingRead;
      await refresh();
      if (state.kind === "unavailable") {
        if (displayed?.edits === "ask")
          throw new Error("Edit permissions are unavailable. Review permissions and try again.");
        return;
      }
      if (state.kind !== "ready") throw new Error("Check terminal permissions before sending.");
      const current = state.permissions;
      if (!displayed && current.terminal === "full")
        throw new Error("Full access is enabled. Review terminal permissions and send again.");
      if (displayed && current.terminal !== displayed.terminal)
        throw new Error("Terminal permissions changed in another tab. Review the level and send again.");
      if (
        (displayed?.edits === "ask" && current.edits === "allow") ||
        (!displayed?.allowEditsUntilGoalEnds && current.allowEditsUntilGoalEnds)
      )
        throw new Error("Edit permissions changed in another tab. Review file edits and try again.");
    },
    async change(change: PermissionChange) {
      if (state.kind !== "ready" || applied(state.permissions, change)) return;
      const current = ++revision;
      pendingRead = null;
      set({ kind: "changing", previous: state.permissions });
      try {
        const permissions = await changePermissions(id, api, change);
        if (current === revision) set({ kind: "ready", permissions });
      } catch (error) {
        if (current !== revision) return;
        set({ kind: "unknown" });
        // The command could already have applied. Read without granting again.
        await refresh();
        throw error;
      }
    },
  };
}
