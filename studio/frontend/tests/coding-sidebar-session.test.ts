// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import assert from "node:assert/strict";
import test from "node:test";
import type * as Coding from "../src/features/coding/api.ts";
import * as codingErrors from "../src/features/coding/errors.ts";
import { consumeCodingEvents } from "../src/features/coding/events.ts";
import { toUpdatedAt } from "../src/features/coding/workspace-model.ts";
import { createCodingSession } from "../src/features/coding/session.ts";
import type {
  CodingApi,
  CodingChatDeletion,
  CodingChatMeta,
  CodingChatMetaChange,
  CodingListedConversation,
} from "../src/features/coding/types.ts";
import * as fastApiError from "../src/lib/format-fastapi-error.ts";
import * as inferenceResponse from "../src/lib/inference-response.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";

const unmarked: CodingChatMeta = {
  title: null,
  pinned: false,
  archived: false,
  unread: false,
  seen_at: null,
};
const chat = (
  id: string,
  meta: Partial<CodingChatMeta> = {},
): CodingListedConversation => ({
  id,
  cwd: "/project",
  meta: { ...unmarked, ...meta },
  updated_at: null,
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A host that keeps marks and records every change it is sent. */
function host(rows: CodingListedConversation[]) {
  const sent: [string, CodingChatMetaChange][] = [];
  const marks = new Map(rows.map((row) => [row.id, { ...row.meta }]));
  let refuse: Error | null = null;
  let hold: Promise<void> | null = null;
  const deletions: [string, { removeWorktree: boolean; discard: boolean }][] =
    [];
  let deletion: CodingChatDeletion = { ok: true };
  const api: CodingApi = {
    async deleteChat(id, options) {
      deletions.push([id, options]);
      return deletion;
    },
    listConversations: async () =>
      rows.map((row) => ({
        ...row,
        meta: { ...(marks.get(row.id) ?? unmarked) },
      })),
    async changeChatMeta(id, change) {
      sent.push([id, change]);
      const refusal = refuse;
      if (hold) await hold;
      if (refusal) throw refusal;
      const { seen, ...fields } = change;
      const meta = {
        ...(marks.get(id) ?? unmarked),
        ...fields,
        ...(seen ? { seen_at: 1000 + sent.length } : {}),
      };
      marks.set(id, meta);
      return { ...meta };
    },
    createConversation: async (cwd) => ({ id: "created", cwd }),
    openConversation: async (id) => ({ id, cwd: "/project" }),
    browseProjects: async () => ({
      path: "/",
      parent: null,
      entries: [],
      truncated: false,
      filter: "",
      is_git: false,
    }),
  };
  return {
    api,
    sent,
    deletions,
    answerDeletion: (result: CodingChatDeletion) => {
      deletion = result;
    },
    refuse: (error: Error | null) => {
      refuse = error;
    },
    holdReplies() {
      let release!: () => void;
      hold = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        hold = null;
        release();
      };
    },
  };
}

const metaOf = (session: ReturnType<typeof createCodingSession>, id: string) =>
  session.getSnapshot().conversations.find((row) => row.id === id)?.meta;

test("opening a chat marks it read and seen; leaving it, by opening another, New or the page going away, marks it seen", async () => {
  const fake = host([chat("a", { unread: true }), chat("b")]);
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();
  await session.openConversation("a");
  await settle();
  assert.deepEqual(fake.sent, [["a", { seen: true, unread: false }]]);
  assert.equal(metaOf(session, "a")?.unread, false);
  assert.equal(metaOf(session, "a")?.seen_at, 1001);

  await session.openConversation("b");
  session.startNew();
  await session.openConversation("a");
  session.leave();
  await settle();
  assert.deepEqual(fake.sent.slice(1), [
    ["a", { seen: true }],
    ["b", { seen: true, unread: false }],
    ["b", { seen: true }],
    ["a", { seen: true, unread: false }],
    ["a", { seen: true }],
  ]);
  // Looking at chats never reports anything to the user.
  assert.equal(session.getSnapshot().chatError, null);
});

test("marking a chat unread keeps it unread after it is left; marking it read also counts as seen", async () => {
  const fake = host([chat("a"), chat("b")]);
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();
  await session.openConversation("a");
  await session.markUnread("a", true);
  await session.openConversation("b");
  await settle();
  assert.equal(metaOf(session, "a")?.unread, true);
  await session.markUnread("a", false);
  assert.deepEqual(fake.sent.at(-1), ["a", { unread: false, seen: true }]);
  assert.equal(metaOf(session, "a")?.unread, false);
});

test("a rename, pin or archive shows at once, survives a list read meanwhile, and is undone with an error when refused", async () => {
  const fake = host([chat("a"), chat("b")]);
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();

  const release = fake.holdReplies();
  const pinning = session.changeChat("a", { pinned: true });
  assert.equal(
    metaOf(session, "a")?.pinned,
    true,
    "shown before the host replies",
  );
  await session.refreshConversations();
  assert.equal(
    metaOf(session, "a")?.pinned,
    true,
    "a list read meanwhile keeps it",
  );
  release();
  await pinning;
  assert.equal(metaOf(session, "a")?.pinned, true);

  await session.changeChat("b", { title: "Release notes" });
  assert.equal(metaOf(session, "b")?.title, "Release notes");

  fake.refuse(new Error("Chat names must be one line."));
  const releaseRefusal = fake.holdReplies();
  const renaming = session.changeChat("b", { title: "Two\nlines" });
  const archiving = session.changeChat("a", { archived: true });
  assert.equal(metaOf(session, "b")?.title, "Two\nlines");
  assert.equal(metaOf(session, "a")?.archived, true);
  releaseRefusal();
  await Promise.all([renaming, archiving]);
  assert.equal(metaOf(session, "b")?.title, "Release notes");
  assert.equal(metaOf(session, "a")?.archived, false);
  assert.equal(
    metaOf(session, "a")?.pinned,
    true,
    "only the refused change is undone",
  );
  assert.match(
    session.getSnapshot().chatError ?? "",
    /could not be updated\. Chat names must be one line\./,
  );
  fake.refuse(null);
  await session.changeChat("a", { archived: true });
  assert.equal(session.getSnapshot().chatError, null);
  assert.equal(metaOf(session, "a")?.archived, true);
});

test("a refused change does not undo a newer one to the same chat", async () => {
  const fake = host([chat("a")]);
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();
  fake.refuse(new Error("offline"));
  const release = fake.holdReplies();
  const first = session.changeChat("a", { title: "First" });
  fake.refuse(null);
  const second = session.changeChat("a", { title: "Second" });
  release();
  await Promise.all([first, second]);
  assert.equal(metaOf(session, "a")?.title, "Second");
});

test("a reply that arrives after a newer one does not bring back what the newer change replaced", async () => {
  const fake = host([chat("a")]);
  const answer = fake.api.changeChatMeta;
  const replies: (() => void)[] = [];
  // The host saves each change in the order sent and answers in the order released.
  fake.api.changeChatMeta = async (id, change) => {
    const saved = await answer(id, change);
    await new Promise<void>((resolve) => replies.push(resolve));
    return saved;
  };
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();

  const pinning = session.changeChat("a", { pinned: true });
  const renaming = session.changeChat("a", { title: "Renamed" });
  const renamingAgain = session.changeChat("a", { title: "Renamed again" });
  await settle();
  replies[2]();
  await renamingAgain;
  replies[1]();
  await renaming;
  replies[0]();
  await pinning;
  assert.deepEqual(
    { title: metaOf(session, "a")?.title, pinned: metaOf(session, "a")?.pinned },
    { title: "Renamed again", pinned: true },
  );
});

test("deleting the open worktree chat with its worktree starts new work in the repository; keeping the worktree starts it there", async () => {
  for (const [removeWorktree, project] of [
    [true, "/repo"],
    [false, "/repo/.worktrees/task"],
  ] as const) {
    const fake = host([chat("a")]);
    fake.api.openConversation = async (id) => ({
      id,
      cwd: "/repo/.worktrees/task",
      project: "/repo",
    });
    const session = createCodingSession(fake.api, { memory: null });
    await session.refreshConversations();
    await session.openConversation("a");
    await session.deleteChat("a", { removeWorktree, discard: false });
    assert.equal(session.getSnapshot().project, project);
  }
});

function client(response: (path: string, init?: RequestInit) => Response) {
  const requests: { path: string; init?: RequestInit }[] = [];
  const api = loadWithStubs<typeof Coding>(
    new URL("../src/features/coding/api.ts", import.meta.url),
    {
      "@/features/auth/coding-access": { revokeCodingAccess() {} },
      "@/features/auth/api": {
        authFetch: async (path: string, init?: RequestInit) => {
          requests.push({ path, init });
          return response(path, init);
        },
      },
      "@/lib/format-fastapi-error": fastApiError,
      "@/lib/inference-response": inferenceResponse,
      "./events": { consumeCodingEvents },
      "./errors": codingErrors,
      "./workspace-model": { toUpdatedAt },
    },
  );
  return { api, requests };
}

test("chat marks are read from the list and changed one chat at a time", async () => {
  const meta = { ...unmarked, title: "Mine", seen_at: 7 };
  const c = client((_, init) =>
    init?.method === "PATCH"
      ? Response.json({ ...meta, pinned: true })
      : Response.json({
          conversations: [
            { id: "a", cwd: null, meta, updated_at: "2026-12-09T13:52:03.681+00:00" },
            { id: "b", cwd: null, meta: unmarked, updated_at: null },
          ],
          next_cursor: null,
        }),
  );
  assert.deepEqual(await c.api.codingApi.listConversations(), [
    { id: "a", cwd: null, meta, updated_at: Date.UTC(2026, 11, 9, 13, 52, 3, 681) },
    { id: "b", cwd: null, meta: unmarked, updated_at: null },
  ]);
  assert.deepEqual(
    await c.api.codingApi.changeChatMeta("a/b", { pinned: true, seen: true }),
    { ...meta, pinned: true },
  );
  assert.equal(c.requests[1].path, "/api/coding/conversations/a%2Fb/meta");
  assert.equal(c.requests[1].init?.method, "PATCH");
  assert.deepEqual(JSON.parse(String(c.requests[1].init?.body)), {
    pinned: true,
    seen: true,
  });
});

test("a list whose chat marks cannot be read fails instead of showing guesses", async () => {
  for (const meta of [
    undefined,
    { ...unmarked, pinned: "yes" },
    { ...unmarked, seen_at: -1 },
  ]) {
    const c = client(() =>
      Response.json({
        conversations: [{ id: "a", cwd: null, meta }],
        next_cursor: null,
      }),
    );
    await assert.rejects(c.api.codingApi.listConversations(), /could not read/);
  }
});

test("Code memory changes only the selected conversation", async () => {
  const c = client(() => Response.json({ enabled: true, thread_enabled: false, available: true }));
  assert.deepEqual(await c.api.requestCodingMemory("one"), {
    enabled: true, threadEnabled: false, available: true, projectId: null, projectMode: null,
  });
  assert.equal(c.requests[0].path, "/api/coding/conversations/one/memory");
  assert.equal(c.requests[0].init?.body, undefined);
  for (const enabled of [false, true]) {
    await c.api.requestCodingMemory("two/b", { thread_enabled: enabled });
    const request = c.requests.at(-1)!;
    assert.equal(request.path, "/api/coding/conversations/two%2Fb/memory");
    assert.equal(request.init?.method, "PUT");
    assert.deepEqual(JSON.parse(String(request.init?.body)), { thread_enabled: enabled });
  }
});

test("Code rejects incomplete memory status", async () => {
  for (const missing of ["enabled", "thread_enabled", "available"]) {
    const c = client(() => Response.json({
      enabled: true, thread_enabled: true, available: true, [missing]: undefined,
    }));
    await assert.rejects(c.api.requestCodingMemory("one"), /Invalid Code memory status/);
  }
});

test("a chat's branch summary keeps unknown counts unknown", async () => {
  const replies: unknown[] = [
    null,
    { branch: "fix/cache", additions: 42, deletions: 8, worktree: true },
    { branch: null, additions: null, deletions: -1 },
  ];
  const c = client(() => Response.json(replies.shift()));
  assert.equal(await c.api.readChatGit("a"), null);
  assert.deepEqual(await c.api.readChatGit("a"), {
    branch: "fix/cache",
    additions: 42,
    deletions: 8,
    worktree: true,
  });
  assert.deepEqual(await c.api.readChatGit("a"), {
    branch: null,
    additions: null,
    deletions: null,
    worktree: false,
  });
  assert.equal(c.requests[0].path, "/api/coding/conversations/a/git-summary");
});

test("opening a project folder asks the host's file manager for that path", async () => {
  const c = client(() => Response.json({ ok: true }));
  await c.api.revealCodingProject("/work/repo");
  assert.equal(c.requests[0].path, "/api/coding/projects/reveal");
  assert.equal(c.requests[0].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(c.requests[0].init?.body)), {
    path: "/work/repo",
  });
});

test("a chat kept after its worktree was removed stays listed and says so in the server's words", async () => {
  const fake = host([chat("a"), chat("b")]);
  fake.api.openConversation = async (id) => ({
    id,
    cwd: "/repo/.worktrees/task",
    project: "/repo",
  });
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();
  await session.openConversation("a");
  const message =
    "The worktree was removed. The chat could not be deleted. Delete it again.";
  fake.answerDeletion({ ok: false, code: "worktree_removed", message });
  await assert.rejects(
    session.deleteChat("a", { removeWorktree: true, discard: false }),
    (error: Error & { worktreeRemoved?: boolean }) =>
      error.message === message && error.worktreeRemoved === true,
  );
  assert.deepEqual(
    session.getSnapshot().conversations.map((row) => row.id),
    ["a", "b"],
  );
  // A retry only removes history. New work must never target the deleted checkout.
  assert.equal(session.getSnapshot().active, null);
  assert.equal(session.getSnapshot().project, "/repo");
  fake.answerDeletion({ ok: true });
  await session.deleteChat("a", { removeWorktree: false, discard: false });
  assert.equal(session.getSnapshot().project, "/repo");
  assert.deepEqual(session.getSnapshot().conversations.map((row) => row.id), ["b"]);
});

test("deleting the open chat leaves a blank chat and drops it from the list; uncommitted work and a chat open elsewhere wait for the user", async () => {
  const fake = host([chat("a"), chat("b")]);
  const session = createCodingSession(fake.api, { memory: null });
  await session.refreshConversations();
  await session.openConversation("a");
  await settle();
  const seenBefore = fake.sent.length;

  fake.answerDeletion({
    ok: false,
    code: "uncommitted_changes",
    message: "The worktree has uncommitted changes.",
  });
  assert.equal(
    await session.deleteChat("a", { removeWorktree: true, discard: false }),
    "uncommitted_changes",
  );
  assert.equal(session.getSnapshot().active?.id, "a");
  assert.deepEqual(
    session.getSnapshot().conversations.map((row) => row.id),
    ["a", "b"],
  );

  fake.answerDeletion({
    ok: false,
    code: "busy",
    message: "This chat is open in another window or app.",
  });
  assert.equal(
    await session.deleteChat("a", { removeWorktree: false, discard: false }),
    "busy",
  );
  assert.deepEqual(
    session.getSnapshot().conversations.map((row) => row.id),
    ["a", "b"],
    "the chat stays listed until the harness confirms the delete",
  );

  fake.answerDeletion({
    ok: false,
    code: "locked",
    message: "The worktree is locked.",
  });
  await assert.rejects(
    session.deleteChat("a", { removeWorktree: true, discard: true }),
    /The worktree is locked\./,
  );

  fake.answerDeletion({ ok: true, unreferencedHead: "0123456789abcdef0123" });
  assert.equal(
    await session.deleteChat("a", { removeWorktree: true, discard: true }),
    "deleted",
  );
  await settle();
  assert.match(session.getSnapshot().chatError ?? "", /0123456789ab, is on no branch.*git branch <name> 0123456789ab/);
  session.clearChatError();
  assert.equal(session.getSnapshot().chatError, null);
  assert.equal(session.getSnapshot().active, null);
  assert.deepEqual(
    session.getSnapshot().conversations.map((row) => row.id),
    ["b"],
  );
  assert.equal(
    fake.sent.length,
    seenBefore,
    "a deleted chat is not marked seen",
  );
  assert.deepEqual(fake.deletions.at(-1), [
    "a",
    { removeWorktree: true, discard: true },
  ]);
});
