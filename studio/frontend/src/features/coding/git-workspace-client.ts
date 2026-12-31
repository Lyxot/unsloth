// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { createNavigationNonce } from "../../lib/navigation-nonce.ts";
import type { RunApi } from "./run-types.ts";

export interface GitWorkspace {
  checkout: string;
  branch: string | null;
  head: string | null;
  base: string | null;
  /** The branch a plugin worktree was created from, when recorded. */
  base_branch: string | null;
  id: string | null;
  /** Any checkout other than the repository's main worktree. */
  linked_worktree: boolean;
}

export type GitComparison = "uncommitted" | "task";
export interface GitFile {
  path: string;
  old_path?: string;
  status:
    | "renamed"
    | "copied"
    | "added"
    | "deleted"
    | "conflicted"
    | "modified"
    | "type_changed"
    | "untracked";
  /** Null for a binary file or one Git could not count. */
  additions: number | null;
  deletions: number | null;
}

/** A comparison's whole changed-file listing. */
export interface GitChanges {
  files: GitFile[];
  total: number;
  /** Null when Git could not count them. */
  additions: number | null;
  deletions: number | null;
  base: string;
}

type GitChangesPage = GitChanges & { next_offset: number | null };

export const fileKey = (file: GitFile) =>
  JSON.stringify([file.status, file.path, file.old_path]);

export type GitPatch = { path: string; base: string } & (
  | { kind: "text"; text: string; revision: string }
  | { kind: "binary" | "too_large" | "unchanged" | "refresh_required" }
);

export interface GitCapabilities {
  commit: boolean;
  amend: boolean;
  push: boolean;
  pull_request: boolean;
}

/** A write action's result. `message` is a plain sentence for the user. */
export type GitResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };

export interface CommitMessage {
  title: string;
  body: string;
}

// Qualified, so another plugin registering the same short name cannot make it ambiguous.
const COMMAND = "dev.mimir.git-workspace:git-workspace";
function checkedWorkspace(workspace: GitWorkspace): GitWorkspace {
  if (
    !workspace ||
    typeof workspace.checkout !== "string" ||
    !workspace.checkout ||
    [
      workspace.branch,
      workspace.head,
      workspace.base,
      workspace.base_branch,
      workspace.id,
    ].some((value) => value !== null && typeof value !== "string") ||
    typeof workspace.linked_worktree !== "boolean"
  ) {
    throw new Error("Unsloth couldn't read the Git checkout.");
  }
  return workspace;
}

export function createGitWorkspaceClient(
  id: string,
  api: Pick<RunApi, "command" | "commands">,
) {
  async function dispatch<T>(tail: string): Promise<T> {
    if (new TextEncoder().encode(tail).byteLength > 16 * 1024) {
      throw new Error(
        "This request is too long for Git. Shorten the commit message.",
      );
    }
    const key = createNavigationNonce();
    const reply = await api.command!(id, COMMAND, tail, key);
    if (
      reply.conversation_id !== id ||
      reply.operation_id !== key ||
      reply.outcome !== "display" ||
      reply.clipped
    ) {
      throw new Error("Unsloth received an incomplete Git result. Try again.");
    }
    try {
      return JSON.parse(reply.text) as T;
    } catch {
      throw new Error("Unsloth couldn't read the Git result. Try again.");
    }
  }

  // The branch chip and panel may ask for the same comparison in one render.
  // Share the pending read only. An explicit refresh must reach Git again.
  const reads = new Map<string, Promise<unknown>>();
  function shared<T>(key: string, run: () => Promise<T>): Promise<T> {
    let result = reads.get(key);
    if (!result) {
      result = run().finally(() => reads.delete(key));
      reads.set(key, result);
    }
    return result as Promise<T>;
  }
  function read<T>(request: object): Promise<T> {
    const tail = JSON.stringify(request);
    return shared(tail, () => dispatch<T>(tail));
  }

  return {
    async available() {
      const result = await api.commands!(id);
      return (
        result.conversation_id === id &&
        // Mimir lists the short name when no other plugin claims it.
        result.commands.some(
          (item) => item.name === COMMAND || item.name === "git-workspace",
        )
      );
    },
    inspect: async () =>
      checkedWorkspace(await read<GitWorkspace>({ op: "inspect" })),
    create: async (id: string) => {
      const workspace = checkedWorkspace(
        await dispatch<GitWorkspace>(JSON.stringify({ op: "create", id })),
      );
      if (workspace.id !== id || !workspace.base)
        throw new Error("Unsloth couldn't confirm the worktree was created.");
      return workspace;
    },
    changes: (comparison: GitComparison) =>
      shared(`changes:${comparison}`, async (): Promise<GitChanges> => {
        const pages: GitChangesPage[] = [];
        let offset: number | null = 0;
        while (offset !== null) {
          const page: GitChangesPage = await dispatch(
            JSON.stringify({ op: "changes", comparison, offset }),
          );
          if (page.next_offset !== null && page.next_offset <= offset)
            throw new Error("Unsloth couldn't read the Git result. Try again.");
          pages.push(page);
          offset = page.next_offset;
        }
        const { next_offset: _, ...listing } = pages[pages.length - 1];
        // A file that moved between pages while Git was read is listed once.
        const files = new Map(
          pages
            .flatMap((item) => item.files)
            .map((file) => [fileKey(file), file]),
        );
        return { ...listing, files: [...files.values()] };
      }),
    patch: (comparison: GitComparison, file: GitFile) =>
      read<GitPatch>({
        op: "patch",
        comparison,
        path: file.path,
        old_path: file.old_path,
        untracked: file.status === "untracked",
      }),
    capabilities: () =>
      dispatch<GitResult<GitCapabilities>>(
        JSON.stringify({ op: "capabilities" }),
      ),
    commit: (message: CommitMessage) =>
      dispatch<GitResult<{ branch: string; head: string }>>(
        JSON.stringify({ op: "commit", ...message }),
      ),
    amend: (message: CommitMessage) =>
      dispatch<GitResult<{ branch: string; head: string }>>(
        JSON.stringify({ op: "amend", ...message }),
      ),
    push: () =>
      dispatch<GitResult<{ branch: string; remote: string }>>(
        JSON.stringify({ op: "push" }),
      ),
    pullRequest: (message: CommitMessage) =>
      dispatch<GitResult<{ url: string | null; base: string }>>(
        JSON.stringify({ op: "pull_request", ...message }),
      ),
    remove: (id: string, discard = false) =>
      dispatch<GitResult<{ checkout: string }>>(
        JSON.stringify({ op: "remove", id, discard }),
      ),
  };
}

export type GitWorkspaceClient = ReturnType<typeof createGitWorkspaceClient>;
