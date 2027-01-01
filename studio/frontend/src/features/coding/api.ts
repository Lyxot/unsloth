// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { InferenceStatusResponse } from "@/features/chat";
import type { ProjectMemoryMode } from "@/features/chat/types";
import type { ApiModelOverride } from "@/features/model-picker";
import { parseJsonOrThrow } from "@/lib/inference-response";
import { revokeCodingAccess } from "@/features/auth/coding-access";
import { authFetch } from "@/features/auth/api";
import { readFastApiError } from "@/lib/format-fastapi-error";
import { CodingHttpError, CodingOverlapError, projectOverlap } from "./errors";
import { consumeCodingEvents } from "./events";
import type { CodingRuntimeApi } from "./runtime-maintenance";
import type {
  CodingModelApi,
  CodingProviderChoice,
} from "./model-selection";
import type { EntryPage, RunApi } from "./run-types";
import { toUpdatedAt } from "./workspace-model";
import type {
  CodingApi,
  CodingChatGit,
  CodingChatMeta,
  CodingConversation,
  CodingListedConversation,
  CodingProjectDirectory,
} from "./types";

export async function codingRequest(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await authFetch(`/api/coding${path}`, init, {
      // A transport failure may follow a committed native creation. Never replay it.
      retryNetworkErrors: false,
    });
  } catch (reason) {
    if (
      reason instanceof Error &&
      "unslothTransportFailure" in reason &&
      reason.unslothTransportFailure === true
    )
      throw new Error(
        "Studio couldn't confirm this went through, and work may still be running. Check the chat before you try again.",
        { cause: reason },
      );
    // Aborts and account/authentication policy errors retain their own identity.
    throw reason;
  }
  if (!response.ok) {
    if (response.status === 403 && response.headers.get("X-Mimir-Access-Revoked") === "true")
      revokeCodingAccess();
    // The host guard closes the preflight race without submitting native work.
    if (response.status === 409) {
      const body = await response
        .clone()
        .json()
        .catch(() => null);
      const overlap = projectOverlap(body?.detail?.overlap);
      if (
        body?.detail?.code === "overlap_required" &&
        overlap &&
        overlap.conversations.length
      )
        throw new CodingOverlapError(overlap);
    }
    throw new CodingHttpError(
      response.status,
      await readFastApiError(response, "Code request failed"),
      response.headers.get("X-Mimir-Requires-Reopen") === "true",
    );
  }
  return response;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function chatMeta(value: unknown): CodingChatMeta {
  if (
    isRecord(value) &&
    (value.title === null || typeof value.title === "string") &&
    typeof value.pinned === "boolean" &&
    typeof value.archived === "boolean" &&
    typeof value.unread === "boolean" &&
    (value.seen_at === null || isCount(value.seen_at))
  )
    return {
      title: value.title,
      pinned: value.pinned,
      archived: value.archived,
      unread: value.unread,
      seen_at: value.seen_at,
    };
  throw new Error("Studio sent chat details it could not read.");
}

function chatGit(value: unknown): CodingChatGit | null {
  if (!isRecord(value)) return null;
  const count = (field: unknown) => (isCount(field) ? field : null);
  return {
    branch: typeof value.branch === "string" ? value.branch : null,
    additions: count(value.additions),
    deletions: count(value.deletions),
    worktree: value.worktree === true,
  };
}

function openedConversation(info: CodingConversation): CodingConversation {
  if (
    typeof info.runtime_generation !== "number" ||
    !Number.isSafeInteger(info.runtime_generation) ||
    info.runtime_generation < 1
  )
    throw new Error(
      "Studio couldn't confirm this chat opened. Reopen it from the sidebar.",
    );
  return info;
}

export const codingApi: CodingApi = {
  async listConversations() {
    const conversations: CodingListedConversation[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    // Never present a native page as complete history. Bound a broken/unending
    // catalog and expose the limit explicitly instead of silently truncating.
    for (let page = 0; page < 100; page++) {
      const query =
        cursor === null ? "" : `?${new URLSearchParams({ cursor })}`;
      const response = await codingRequest(`/conversations${query}`);
      const data = (await response.json()) as {
        conversations: (CodingConversation & {
          meta: unknown;
          updated_at?: unknown;
        })[];
        next_cursor: string | null;
      };
      for (const { meta, updated_at, ...conversation } of data.conversations)
        conversations.push({
          ...conversation,
          meta: chatMeta(meta),
          updated_at: toUpdatedAt(updated_at),
        });
      cursor = data.next_cursor;
      if (cursor === null) return conversations;
      if (typeof cursor !== "string" || cursor.length === 0)
        throw new Error(
          "Studio couldn't load the full chat list. Refresh to try again.",
        );
      if (cursors.has(cursor))
        throw new Error(
          "Studio couldn't load the full chat list. Refresh to try again.",
        );
      cursors.add(cursor);
    }
    throw new Error(
      "The chat list is too long to load in full.",
    );
  },
  async changeChatMeta(id, change) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/meta`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      },
    );
    return chatMeta(await response.json());
  },
  async deleteChat(id, options) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          remove_worktree: options.removeWorktree,
          discard: options.discard,
        }),
      },
    );
    const body: unknown = await response.json();
    if (isRecord(body) && body.ok === true)
      return typeof body.unreferenced_head === "string"
        ? { ok: true, unreferencedHead: body.unreferenced_head }
        : { ok: true };
    if (
      isRecord(body) &&
      body.ok === false &&
      typeof body.code === "string" &&
      typeof body.message === "string"
    )
      return { ok: false, code: body.code, message: body.message };
    throw new Error("Studio sent a delete result it could not read.");
  },
  async createConversation(cwd, configuration, planSource) {
    const response = await codingRequest("/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, configuration: configuration ?? undefined, plan_source: planSource }),
    });
    return openedConversation((await response.json()) as CodingConversation);
  },
  async openConversation(id, signal) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/open`,
      { method: "POST", signal },
    );
    return openedConversation((await response.json()) as CodingConversation);
  },
  async browseProjects(path, signal, hidden = false) {
    const query = new URLSearchParams({ path, complete: "true", hidden: String(hidden) });
    const response = await codingRequest(`/projects/browse?${query}`, {
      signal,
    });
    return (await response.json()) as CodingProjectDirectory;
  },
};

/** Opens a project folder in the host's file manager. */
export async function revealCodingProject(path: string): Promise<void> {
  await codingRequest("/projects/reveal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
}

/** Best effort: null when the chat is not hosted or its checkout cannot be read. */
export async function readChatGit(id: string): Promise<CodingChatGit | null> {
  const response = await codingRequest(
    `/conversations/${encodeURIComponent(id)}/git-summary`,
  );
  return chatGit(await response.json());
}

export type CodingMemoryChange =
  | { thread_enabled: boolean }
  | { project_mode: ProjectMemoryMode; project_id: string };

type CodingMemoryStatus = {
  enabled: boolean;
  threadEnabled: boolean;
  available: boolean;
  projectMode: ProjectMemoryMode | null;
  projectId: string | null;
};

export async function requestCodingMemory(
  id: string,
  change?: CodingMemoryChange,
): Promise<CodingMemoryStatus> {
  const response = await codingRequest(
    `/conversations/${encodeURIComponent(id)}/memory`,
    change
      ? {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change),
        }
      : { cache: "no-store" },
  );
  const data: unknown = await response.json();
  if (
    !isRecord(data) ||
    typeof data.enabled !== "boolean" ||
    typeof data.thread_enabled !== "boolean" ||
    typeof data.available !== "boolean"
  ) throw new Error("Invalid Code memory status.");

  const projectMode = data.project_mode ?? null;
  const projectId = data.project_id ?? null;
  if (
    (projectMode !== null && projectMode !== "default" && projectMode !== "project_only" && projectMode !== "off") ||
    (projectId !== null && typeof projectId !== "string") ||
    (projectMode === null) !== (projectId === null)
  ) throw new Error("Invalid Code project memory status.");

  return {
    enabled: data.enabled,
    threadEnabled: data.thread_enabled,
    available: data.available,
    projectMode,
    projectId,
  };
}

export const codingRuntimeApi: CodingRuntimeApi = {
  async readStatus() {
    return await (await codingRequest("/runtime")).json();
  },
  async restart() {
    return await (
      await codingRequest("/runtime/restart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "all_hosted_conversations" }),
      })
    ).json();
  },
};

/** Model choices before a conversation exists: the folder's effective settings,
 * or the host home's when no folder is chosen yet. */
export async function readCodingCatalog(
  cwd: string | null,
  signal: AbortSignal,
): Promise<CodingProviderChoice[]> {
  const query = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const response = await codingRequest(`/catalog${query}`, {
    signal,
    cache: "no-store",
  });
  return await response.json();
}

export type SummaryTarget = { provider: string; model: string; thinking_effort?: string } | null;

export async function readSummaryTarget(signal?: AbortSignal): Promise<SummaryTarget> {
  const response = await codingRequest("/summary-model", { signal, cache: "no-store" });
  const data: unknown = await response.json();
  if (data && typeof data === "object" && "target" in data) {
    const target = data.target;
    if (target === null) return null;
    if (target && typeof target === "object" &&
      "provider" in target && typeof target.provider === "string" && target.provider &&
      "model" in target && typeof target.model === "string" && target.model) {
      const effort = "thinking_effort" in target ? target.thinking_effort : null;
      if (effort == null || typeof effort === "string") {
        return { provider: target.provider, model: target.model, ...(effort && { thinking_effort: effort }) };
      }
    }
  }
  throw new Error("Invalid summary model response.");
}

export async function saveSummaryTarget(target: SummaryTarget): Promise<SummaryTarget> {
  await codingRequest("/summary-model", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  });
  return readSummaryTarget();
}

/** Stop asking about commands that start like this one in this project. The backend picks the prefix. */
export async function alwaysAllowCommand(project: string, command: string): Promise<void> {
  await codingRequest("/command-allowlist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, command }),
  });
}

export const codingModelApi: CodingModelApi = {
  async catalog(id, signal) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/models`,
      { signal, cache: "no-store" },
    );
    return await response.json();
  },
  async refresh(id, signal) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/models/refresh`,
      { method: "POST", signal, cache: "no-store" },
    );
    return await response.json();
  },
};

export async function discoverCodingSkills(id: string, signal?: AbortSignal) {
  const response = await codingRequest(
    `/conversations/${encodeURIComponent(id)}/skills`,
    { signal },
  );
  return (await response.json()) as { skills: import("./input").CodingSkill[] };
}

/** Bounded host search over project paths; never file contents. */
export async function discoverCodingFiles(
  id: string,
  query: string,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ query, max_results: "40" });
  const response = await codingRequest(
    `/conversations/${encodeURIComponent(id)}/files?${params}`,
    { signal },
  );
  return (await response.json()) as {
    files: import("./input").CodingFile[];
    truncated: boolean;
  };
}

/** Effective native subagent identities for this open controller; metadata only. */
export async function discoverCodingSubagents(
  id: string,
  signal?: AbortSignal,
) {
  const response = await codingRequest(
    `/conversations/${encodeURIComponent(id)}/subagents`,
    { signal },
  );
  return (await response.json()) as {
    subagents: import("./input").CodingSubagent[];
  };
}

/** Owner execution and views retain the generation confirmed by create/open. */
export function createCodingRunApi(openingGeneration: number): RunApi {
  if (!Number.isSafeInteger(openingGeneration) || openingGeneration < 1)
    throw new Error("Reopen this chat from the sidebar to continue.");
  const generationHeaders = { "X-Mimir-Runtime-Generation": String(openingGeneration) };
  return {
  async changeGoal(id, change, expectedRoute) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/goal`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ ...change, expected_route: expectedRoute }),
      },
    );
    return await response.json();
  },
  async setMode(id, mode) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/mode`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      },
    );
    return await response.json();
  },
  async answer(id, target, answers) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/user-requests/${encodeURIComponent(target.user_request_id)}/answers`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: target.subscription, answers }),
      },
    );
    return await response.json();
  },
  async permissions(id, change) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/permissions`,
      change === undefined
        ? { headers: generationHeaders }
        : {
            method: "PUT",
            headers: { ...generationHeaders, "Content-Type": "application/json" },
            body: JSON.stringify(change),
          },
    );
    return await response.json();
  },
  async commands(id) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/commands`,
    );
    return await response.json();
  },
  async commandReceipt(id, operationId) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/commands/${encodeURIComponent(operationId)}`,
    );
    return await response.json();
  },
  async command(id, name, tail, operationId) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/commands`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name, tail, operation_id: operationId }),
      },
    );
    return await response.json();
  },
  async decidePlan(id, plan, decision, expectedRoute) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/plan-actions`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          plan_id: plan.id,
          revision: plan.revision,
          decision,
          expected_route: expectedRoute,
        }),
      },
    );
    return await response.json();
  },
  async configure(id, change) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/configuration`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(change),
      },
    );
    return await response.json();
  },
  async checkOverlap(id) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/overlap`,
    );
    const overlap = projectOverlap(await response.json());
    if (!overlap)
      throw new Error(
        "Studio couldn't check for other chats working in this folder. Nothing was sent.",
      );
    return overlap;
  },
  async readChild(id, handle, attempt, signal) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/children/${encodeURIComponent(handle)}/attempts/${attempt}`,
      { signal },
    );
    return await response.json();
  },
  async messageChild(id, child, text) {
    await codingRequest(
      `/conversations/${encodeURIComponent(id)}/children/${encodeURIComponent(child.handle)}/attempts/${child.attempt}/messages`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      },
    );
  },
  async stopChild(id, child) {
    await codingRequest(
      `/conversations/${encodeURIComponent(id)}/children/${encodeURIComponent(child.handle)}/attempts/${child.attempt}/stop`,
      { method: "POST", headers: { ...generationHeaders } },
    );
  },
  async terminals(id) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/terminals`,
      { headers: generationHeaders },
    );
    return await response.json();
  },
  async stopTerminal(id, launchId) {
    await codingRequest(
      `/conversations/${encodeURIComponent(id)}/terminals/${encodeURIComponent(launchId)}/stop`,
      { method: "POST", headers: { ...generationHeaders } },
    );
  },
  async submit(id, submissionKey, text, extras, overlapConfirmed = false, expectedRoute) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/prompts`,
      {
        method: "POST",
        headers: { ...generationHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          submission_key: submissionKey,
          text,
          ...extras,
          expected_route: expectedRoute,
          ...(overlapConfirmed ? { overlap_confirmed: true } : {}),
        }),
      },
    );
    return await response.json();
  },
  async withdraw(id, requestId) {
    const response = await codingRequest(
      `/conversations/${encodeURIComponent(id)}/requests/${encodeURIComponent(requestId)}/withdraw`,
      { method: "POST", headers: { ...generationHeaders } },
    );
    return await response.json();
  },
    async cancel(id, requestId) {
      const response = await codingRequest(
        `/conversations/${encodeURIComponent(id)}/requests/${encodeURIComponent(requestId)}/cancel`,
        { method: "POST", headers: { ...generationHeaders } },
      );
      return await response.json();
    },
    async readPublicEntry(id, reference, signal) {
      const response = await codingRequest(
        `/conversations/${encodeURIComponent(id)}/public-entry`,
        {
          method: "POST",
          headers: { ...generationHeaders, "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            cut: reference.cut,
            entry_id: reference.entry_id,
          }),
        },
      );
      return await response.json();
    },
    async readEntries(id, cut, anchor, signal) {
      const response = await codingRequest(
        `/conversations/${encodeURIComponent(id)}/entries`,
        {
          method: "POST",
          headers: { ...generationHeaders, "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            cut,
            anchor,
            max_entries: 100,
            max_bytes: 262144,
          }),
        },
      );
      return (await response.json()) as EntryPage;
    },
    async watch(id, signal, onConnected, onView) {
      const response = await codingRequest(
        `/conversations/${encodeURIComponent(id)}/events`,
        {
          signal,
          headers: { ...generationHeaders, Accept: "text/event-stream" },
        },
      );
      if (!response.body)
        throw new Error("Studio lost the connection to this chat. Reconnect to keep following it.");
      if (!signal.aborted) onConnected();
      await consumeCodingEvents(response.body, signal, onView);
    },
  };
}

export interface CodingLocalModel {
  is_gguf: boolean;
  is_lora: boolean;
  id: string;
  group: string;
  quant: string | null;
  name: string;
}

export const codingLocalModels = {
  async inventory(signal: AbortSignal): Promise<CodingLocalModel[]> {
    return (await codingRequest("/model-inventory", { signal })).json();
  },
  async state(id: string, signal: AbortSignal): Promise<{ loaded: boolean; loading: boolean; status: InferenceStatusResponse | null }> {
    return (await codingRequest(`/models/${encodeURIComponent(id)}/state`, { signal })).json();
  },
  async load(id: string, loadRequestId: string, options: { config?: ApiModelOverride; forceReload?: boolean } = {}): Promise<void> {
    await parseJsonOrThrow(await codingRequest(`/models/${encodeURIComponent(id)}/load`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        load_request_id: loadRequestId,
        force_reload: options.forceReload ?? false,
        ...(options.config == null ? {} : { config: options.config }),
      }),
    }), "Model load");
  },
  async unload(id: string, loadRequestId?: string): Promise<void> {
    const query = loadRequestId ? `?${new URLSearchParams({ load_request_id: loadRequestId })}` : "";
    await parseJsonOrThrow(await codingRequest(`/models/${encodeURIComponent(id)}/unload${query}`, { method: "POST" }), "Model unload");
  },
};
