// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import assert from "node:assert/strict";
import test from "node:test";
import { handoffContext, MAX_HANDOFF_BYTES } from "../src/features/coding/model-handoff.ts";
import { CodingHttpError } from "../src/features/coding/errors.ts";
import { chatName, createCodingSession } from "../src/features/coding/session.ts";
import type {
  CodingApi,
  CodingChatMeta,
  CodingConversation,
  CodingListedConversation,
} from "../src/features/coding/types.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
/** Choose a folder, then Send from the landing: the only way to create. */
function create(session: ReturnType<typeof createCodingSession>, cwd: string) {
  session.selectProject(cwd);
  return session.startConversation();
}
const unmarked = {
  title: null,
  pinned: false,
  archived: false,
  unread: false,
  seen_at: null,
};
const listed = (row: CodingConversation): CodingListedConversation => ({
  ...row,
  meta: unmarked,
  updated_at: null,
});
function nativeApi(overrides: Partial<CodingApi> = {}): CodingApi {
  return {
    listConversations: async () => [],
    deleteChat: async () => ({ ok: true }),
    changeChatMeta: async () => unmarked,
    createConversation: async () => ({ id: "native-new", cwd: "/canonical" }),
    openConversation: async (id) => ({ id, cwd: "/saved" }),
    browseProjects: async () => ({
      path: "/host",
      parent: "/",
      entries: [],
      truncated: false, filter: "", is_git: false,
    }),
    ...overrides,
  };
}

test("starting mode applies at creation, not when reopening a conversation", async () => {
  const created: Parameters<CodingApi["createConversation"]>[1][] = [];
  let mode: "build" | "plan" = "plan";
  const session = createCodingSession(nativeApi({
    async createConversation(cwd, configuration) {
      created.push(configuration);
      return { cwd, id: `c${created.length}` };
    },
  }), { memory: null, startingMode: () => mode });
  await session.startConversation();
  mode = "build";
  await session.openConversation("c1");
  session.startNew();
  session.selectModel({ provider: "local", model: "selected" });
  await session.startConversation();
  assert.deepEqual(created, [{ mode: "plan" }, { provider: "local", model: "selected", mode: "build" }]);
});

test("every confirmed folder creates a distinct native conversation; only native cwd is displayed", async () => {
  const calls: (string | null)[] = [];
  const records: CodingConversation[] = [];
  const session = createCodingSession(
    nativeApi({
      createConversation: async (cwd) => {
        calls.push(cwd);
        const row = { id: `native-${calls.length}`, cwd: "/canonical/project" };
        records.push(row);
        return row;
      },
      listConversations: async () => records.map(listed),
    }),
  );
  await create(session, "/host/link");
  assert.deepEqual(session.getSnapshot().active, {
    id: "native-1",
    cwd: "/canonical/project",
  });
  await create(session, "/host/link");
  assert.deepEqual(calls, ["/host/link", "/host/link"]);
  assert.equal(session.getSnapshot().active?.id, "native-2");
  assert.deepEqual(
    session.getSnapshot().conversations.map((row) => row.id),
    ["native-1", "native-2"],
  );
});

test("history loading does not implicitly reopen; explicit reopening uses the native ID", async () => {
  const opened: string[] = [];
  const session = createCodingSession(
    nativeApi({
      listConversations: async () => [
        listed({ id: "saved-native", cwd: "/host/project" }),
      ],
      openConversation: async (id) => {
        opened.push(id);
        return { id, cwd: "/native/revalidated" };
      },
    }),
  );
  await session.refreshConversations();
  assert.equal(session.getSnapshot().active, null);
  assert.equal(session.getSnapshot().reopened, false);
  assert.deepEqual(opened, []);
  await session.openConversation("saved-native");
  assert.deepEqual(opened, ["saved-native"]);
  assert.equal(session.getSnapshot().active?.cwd, "/native/revalidated");
  assert.equal(session.getSnapshot().reopened, true);
  await create(session, "/another-project");
  assert.equal(session.getSnapshot().reopened, false);
});

test("successful same-ID reopening advances the view incarnation, but failed reopening preserves it", async () => {
  let fail = false;
  const session = createCodingSession(
    nativeApi({
      openConversation: async (id) => {
        if (fail) throw new Error("Cannot reopen");
        return { id, cwd: "/saved" };
      },
    }),
  );
  assert.equal(session.getSnapshot().openingGeneration, 0);
  await session.openConversation("same-native-id");
  assert.equal(session.getSnapshot().openingGeneration, 1);
  await session.openConversation("same-native-id");
  assert.equal(session.getSnapshot().openingGeneration, 2);
  fail = true;
  assert.equal(await session.openConversation("same-native-id"), false);
  assert.equal(session.getSnapshot().openingGeneration, 2);
  assert.equal(session.getSnapshot().active?.id, "same-native-id");
});

test("idle cleanup refusal preserves saved identity and actionable error without claiming release", async () => {
  const message =
    "Idle cleanup failed. Resources may still be owned; inspect native diagnostics before retrying.";
  const session = createCodingSession(
    nativeApi({
      openConversation: async () => {
        throw new CodingHttpError(502, message);
      },
    }),
  );
  await create(session, "/canonical");
  assert.equal(await session.openConversation("retained-history"), false);
  assert.equal(session.getSnapshot().active?.id, "native-new");
  assert.equal(
    session.getSnapshot().openingError,
    `${message} The conversation may already exist; check the sidebar before starting another.`,
  );
  assert.equal(session.getSnapshot().openingUncertainty?.operation, "open");
  assert.equal(
    session.getSnapshot().openingUncertainty?.id,
    "retained-history",
  );
  assert.equal(session.getSnapshot().reopened, false);
});

test("loading and concurrent keyboard/click activation issue just one native opening", async () => {
  const pending = deferred<CodingConversation>();
  let calls = 0;
  const session = createCodingSession(
    nativeApi({
      createConversation: () => {
        calls++;
        return pending.promise;
      },
    }),
  );
  const opening = create(session, "/a");
  assert.deepEqual(session.getSnapshot().pending, {
    operation: "create",
    id: null,
  });
  assert.equal(session.getSnapshot().active, null);
  assert.equal(await create(session, "/b"), false);
  assert.equal(await session.openConversation("saved"), false);
  assert.equal(calls, 1);
  pending.resolve({ id: "native", cwd: "/a" });
  assert.equal(await opening, true);
  assert.equal(session.getSnapshot().pending, null);
});

test("native validation/open failures preserve the open conversation and expose a retryable error", async () => {
  let fail = false;
  const session = createCodingSession(
    nativeApi({
      createConversation: async () => {
        if (fail)
          throw new CodingHttpError(422, "Project folder is not a directory");
        return { id: "native", cwd: "/good" };
      },
      openConversation: async () => {
        throw new CodingHttpError(404, "Saved project was removed");
      },
    }),
  );
  await create(session, "/good");
  fail = true;
  assert.equal(await create(session, "/file"), false);
  assert.equal(session.getSnapshot().active?.id, "native");
  assert.equal(
    session.getSnapshot().openingError,
    "Project folder is not a directory",
  );
  assert.equal(await session.openConversation("missing"), false);
  assert.equal(session.getSnapshot().active?.cwd, "/good");
  assert.equal(session.getSnapshot().openingError, "Saved project was removed");
  session.clearOpeningError();
  assert.equal(session.getSnapshot().openingError, null);
});

test("failed history refresh is visible, can recover, and cannot overwrite a newer read", async () => {
  const oldRead = deferred<CodingListedConversation[]>();
  let count = 0;
  const session = createCodingSession(
    nativeApi({
      listConversations: async () => {
        count++;
        if (count === 1) throw new Error("Native frontend unavailable");
        if (count === 2) return oldRead.promise;
        return [listed({ id: "newer", cwd: "/newer" })];
      },
    }),
  );
  await session.refreshConversations();
  assert.equal(
    session.getSnapshot().historyError,
    "Native frontend unavailable",
  );
  const pending = session.refreshConversations();
  await session.refreshConversations();
  oldRead.resolve([listed({ id: "older", cwd: "/older" })]);
  await pending;
  assert.equal(session.getSnapshot().historyError, null);
  assert.equal(session.getSnapshot().conversations[0].id, "newer");
});

test("lost create acknowledgement inspects shared history before deliberate reopen, never fresh create replay", async () => {
  const catalog = deferred<CodingListedConversation[]>();
  let creates = 0;
  const opens: string[] = [];
  const session = createCodingSession(
    nativeApi({
      createConversation: async () => {
        creates++;
        throw new Error("Create ACK lost");
      },
      listConversations: () => catalog.promise,
      openConversation: async (id) => {
        opens.push(id);
        return { id, cwd: "/canonical/saved" };
      },
    }),
  );
  const opening = create(session, "/requested");
  await new Promise((resolve) => setImmediate(resolve));
  // No longer pending: the unconfirmed create is held by catalog inspection.
  assert.equal(session.getSnapshot().pending, null);
  assert.equal(session.getSnapshot().openingUncertainty?.inspected, false);
  assert.match(
    session.getSnapshot().openingError ?? "",
    /may already exist/,
  );
  assert.equal(await create(session, "/requested"), false);
  assert.equal(await session.openConversation("native-accepted"), false);
  assert.equal(creates, 1);
  assert.deepEqual(opens, []);
  catalog.resolve([listed({ id: "native-accepted", cwd: "/canonical/saved" })]);
  assert.equal(
    await opening,
    false,
    "catalog visibility is not an acknowledgement",
  );
  assert.equal(session.getSnapshot().openingUncertainty?.inspected, true);
  assert.equal(
    session.getSnapshot().active,
    null,
    "catalog inspection does not implicitly reopen or infer identity by cwd",
  );
  assert.equal(await create(session, "/requested"), false);
  assert.equal(creates, 1);
  assert.equal(await session.openConversation("native-accepted"), true);
  assert.deepEqual(opens, ["native-accepted"]);
  assert.equal(session.getSnapshot().openingUncertainty, null);
  assert.equal(session.getSnapshot().active?.cwd, "/canonical/saved");
});

test("failed uncertainty inspection blocks mutation until explicit history refresh succeeds", async () => {
  let offline = true;
  let creates = 0;
  let opens = 0;
  const session = createCodingSession(
    nativeApi({
      createConversation: async () => {
        creates++;
        throw new Error("Lost ACK");
      },
      listConversations: async () => {
        if (offline) throw new Error("Catalog offline");
        return [listed({ id: "accepted", cwd: "/saved" })];
      },
      openConversation: async (id) => {
        opens++;
        return { id, cwd: "/saved" };
      },
    }),
  );
  await create(session, "/project");
  assert.equal(session.getSnapshot().pending, null);
  assert.equal(session.getSnapshot().openingUncertainty?.inspected, false);
  assert.equal(session.getSnapshot().historyError, "Catalog offline");
  assert.equal(await create(session, "/project"), false);
  assert.equal(await session.openConversation("accepted"), false);
  assert.equal(creates, 1);
  assert.equal(opens, 0);
  offline = false;
  await session.refreshConversations();
  assert.equal(session.getSnapshot().openingUncertainty?.inspected, true);
  assert.equal(await session.openConversation("accepted"), true);
  assert.equal(opens, 1);
});

test("lost known-open acknowledgement preserves previous identity and requires inspected deliberate native reopen", async () => {
  let lose = false;
  const opens: string[] = [];
  const session = createCodingSession(
    nativeApi({
      openConversation: async (id) => {
        opens.push(id);
        if (lose) throw new Error("Open ACK lost");
        return { id, cwd: "/native/canonical" };
      },
      listConversations: async () => [listed({ id: "new", cwd: "/new" })],
    }),
  );
  await session.openConversation("old");
  lose = true;
  await session.openConversation("new");
  assert.deepEqual(opens, ["old", "new"]);
  assert.equal(session.getSnapshot().active?.id, "old");
  assert.equal(session.getSnapshot().openingGeneration, 1);
  assert.deepEqual(session.getSnapshot().openingUncertainty, {
    operation: "open",
    id: "new",
    inspected: true,
  });
  assert.equal(await create(session, "/new"), false);
  lose = false;
  await session.openConversation("new");
  assert.deepEqual(opens, ["old", "new", "new"]);
  assert.equal(session.getSnapshot().openingGeneration, 2);
  assert.equal(session.getSnapshot().active?.cwd, "/native/canonical");
});

function memory() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

test("the new-conversation folder and model are remembered across New and reloads", async () => {
  const stored = memory();
  const created: unknown[][] = [];
  const api = nativeApi({
    createConversation: async (cwd, configuration) => {
      created.push([cwd, configuration]);
      return { id: `native:${cwd}`, cwd: `/canonical${cwd}`, runtime_generation: 1 };
    },
  });
  const first = createCodingSession(api, { memory: stored });
  assert.equal(first.getSnapshot().project, null);
  first.selectProject("/a");
  first.selectModel({ provider: "p", model: "m" });
  first.selectModel({ reasoning: "high", preserve_thinking: false });
  first.getSnapshot().draft.syncText("first message");
  assert.equal(await first.startConversation(), true);
  assert.deepEqual(created, [["/a", { provider: "p", model: "m", reasoning: "high", preserve_thinking: false }]]);
  // The canonical folder of what was created is the next default.
  assert.equal(first.getSnapshot().project, "/canonical/a");
  assert.equal(first.getSnapshot().autoSend, true);
  assert.deepEqual(first.getSnapshot().autoSendTarget, created[0][1]);
  first.clearAutoSend();
  assert.equal(first.startNew(), true);
  assert.equal(first.getSnapshot().active, null);
  assert.equal(first.getSnapshot().project, "/canonical/a");
  assert.equal(first.getSnapshot().autoSend, false);

  const reloaded = createCodingSession(api, { memory: stored });
  assert.equal(reloaded.getSnapshot().project, "/canonical/a");
  assert.deepEqual(reloaded.getSnapshot().selection, {
    provider: "p",
    model: "m",
    reasoning: "high",
    preserve_thinking: false,
  });
  // Picking another model drops the previous model's effort.
  reloaded.selectModel({ provider: "p", model: "other" });
  assert.deepEqual(reloaded.getSnapshot().selection, { provider: "p", model: "other" });
});

test("a preferred model applies to new chats and survives individual overrides until cleared", async () => {
  const stored = memory();
  const routes: unknown[] = [];
  const api = nativeApi({
    createConversation: async (cwd, configuration) => {
      routes.push(configuration);
      return { id: String(routes.length), cwd, runtime_generation: 1 };
    },
  });
  const session = createCodingSession(api, { memory: stored });
  const preferred = { provider: "one", model: "m", reasoning: "high", preserve_thinking: true };
  const override = { provider: "two", model: "m" };
  session.setPreferredModel(preferred);
  assert.deepEqual(session.getSnapshot().selection, preferred);
  session.selectModel(override);
  await session.startConversation();
  assert.deepEqual(routes, [override]);
  assert.deepEqual(session.getSnapshot().preferredModel, preferred);
  session.startNew();
  assert.deepEqual(session.getSnapshot().selection, preferred);
  const reload = createCodingSession(api, { memory: stored });
  reload.selectModel({ provider: "one", model: "m" });
  await reload.startConversation();
  assert.deepEqual(routes, [override, preferred]);
  reload.selectModel(override);
  await reload.startConversation("/next");
  assert.deepEqual(routes, [override, preferred, preferred]);
  const active = reload.getSnapshot().active;
  reload.setPreferredModel(null);
  assert.equal(reload.getSnapshot().active, active);
  reload.startNew();
  assert.deepEqual(reload.getSnapshot().selection, override);
  assert.equal(createCodingSession(api, { memory: stored }).getSnapshot().preferredModel, null);
});

test("new local chats apply only currently supported thinking preferences", async () => {
  const routes: unknown[] = [];
  const model = { id: "m", name: "M", api_model: "m", default_reasoning: "high" };
  const target = { provider: "studio-local", model: "m" };
  const saved = { ...target, reasoning: "high", preserve_thinking: false };
  const session = createCodingSession(nativeApi({
    createConversation: async (cwd, configuration) => {
      routes.push(configuration);
      return { id: String(routes.length), cwd };
    },
  }), {
    memory: memory(),
    readCatalog: async (cwd) => {
      if (!cwd) throw new Error("Offline");
      return [{ id: target.provider, name: "Local", models: [cwd === "/loaded"
        ? { ...model, reasoning: { levels: ["high"] }, preserve_thinking: true }
        : { ...model, reasoning: "unsupported" }] }];
    },
  });
  session.setPreferredModel({ ...saved });
  assert.equal(await session.startConversation(null), false);
  assert.equal(session.getSnapshot().openingUncertainty, null);
  await session.startConversation("/unloaded");
  await session.startConversation("/loaded");
  assert.deepEqual(routes, [target, saved]);
});

test("New from an open conversation starts in its folder; an empty draft is never auto-sent", async () => {
  const session = createCodingSession(nativeApi(), { memory: memory() });
  await session.openConversation("saved");
  assert.equal(session.startNew(), true);
  assert.equal(session.getSnapshot().project, "/saved");
  assert.equal(await session.startConversation(), true);
  assert.equal(session.getSnapshot().autoSend, false);
});

test("No project sends the draft and survives reopening, New, and reload", async () => {
  const stored = memory();
  const calls: (string | null)[] = [];
  const api = nativeApi({
    createConversation: async (cwd) => {
      calls.push(cwd);
      return { id: "chat", cwd };
    },
    openConversation: async (id) => ({ id, cwd: null }),
  });
  const session = createCodingSession(api, { memory: stored });
  session.selectProject("/previous-project");
  session.selectProject(null);
  session.getSnapshot().draft.syncText("Hello");
  assert.equal(await session.startConversation(), true);
  assert.deepEqual(calls, [null]);
  assert.equal(session.getSnapshot().autoSend, true);
  assert.equal(session.getSnapshot().project, null);
  session.startNew();
  session.selectProject("/another-project");
  await session.openConversation("chat");
  session.startNew();
  assert.equal(session.getSnapshot().project, null);
  assert.equal(createCodingSession(api, { memory: stored }).getSnapshot().project, null);
});

test("unusable remembered values are ignored", () => {
  const stored = memory();
  stored.setItem("unsloth_coding_project", JSON.stringify(42));
  stored.setItem("unsloth_coding_model", JSON.stringify({ provider: "p" }));
  const session = createCodingSession(nativeApi(), { memory: stored });
  assert.equal(session.getSnapshot().project, null);
  assert.equal(session.getSnapshot().selection, null);
  stored.setItem("unsloth_coding_project", "{not json");
  assert.equal(
    createCodingSession(nativeApi(), { memory: stored }).getSnapshot().project,
    null,
  );
});

test("project permission defaults survive reload, apply before new goals and leave saved chats alone", async () => {
  const stored = memory();
  const changes: unknown[] = [];
  const makeSession = () => createCodingSession(nativeApi(), {
    memory: stored,
    setInitialPermissions: async (_, change) => { changes.push(change); },
  });
  const first = makeSession();
  const other = makeSession();
  const landing = makeSession();
  landing.selectProject("/one");
  first.selectProject("/one");
  first.selectDraftTerminalMode("ask");
  assert.equal(first.saveProjectPermissions({ askBeforeEdits: true }), true);
  assert.equal(first.getSnapshot().terminalMode, "ask");
  first.saveProjectPermissions({ terminalMode: "ask" });
  other.saveProjectPermissions({ askBeforeEdits: true });
  assert.equal(other.getSnapshot().projectPermissions.terminalMode, "ask");
  landing.refreshProjectPermissions();
  await landing.startConversation();
  assert.deepEqual(changes.pop(), { terminal: "ask", edits: "ask" });
  const session = makeSession();
  assert.equal(session.getSnapshot().terminalMode, "ask");
  assert.equal(session.getSnapshot().askBeforeEdits, true);
  session.selectDraftTerminalMode("full");
  session.selectDraftEdits("allow");
  session.selectProject("/two");
  await session.startGoal({ objective: "Review", doneWhen: "", maxTurns: 2 });
  assert.deepEqual(changes, [{ terminal: "ask", edits: "ask" }]);
  await session.openConversation("saved");
  session.saveProjectPermissions({ terminalMode: "off", askBeforeEdits: false });
  assert.equal(changes.length, 1);
  session.startNew();
  assert.equal(session.getSnapshot().terminalMode, "off");
  await session.startConversation();
  assert.deepEqual(changes[1], { terminal: "off" });
  stored.setItem("unsloth_coding_project_permissions", JSON.stringify({ terminalMode: "full", askBeforeEdits: false }));
  assert.equal(makeSession().getSnapshot().terminalMode, "auto");
});

test("a project draft waits for its terminal mode before the first send", async () => {
  const changed = deferred<void>();
  const session = createCodingSession(nativeApi(), {
    setInitialPermissions: async (conversation, change) => {
      assert.equal(conversation.id, "native-new");
      assert.deepEqual(change, { terminal: "ask" });
      await changed.promise;
    },
  });
  session.selectProject("/checkout");
  session.selectDraftTerminalMode("ask");
  session.getSnapshot().draft.syncText("List the files");
  const opening = session.startConversation();
  await Promise.resolve();
  assert.equal(session.getSnapshot().autoSend, false);
  assert.equal(session.getSnapshot().pending?.operation, "create");
  changed.resolve();
  await opening;
  assert.equal(session.getSnapshot().autoSend, true);
  session.startNew();
  assert.equal(session.getSnapshot().terminalMode, "auto");
});

test("a confirmed first-turn setting can carry a dismissible warning about future sessions", async () => {
  const notice = "This setting could not be saved for next time.";
  const session = createCodingSession(nativeApi(), {
    setInitialPermissions: async () => notice,
  });
  session.selectProject("/checkout");
  session.selectDraftTerminalMode("ask");
  session.getSnapshot().draft.syncText("inspect the project");
  await session.startConversation();
  assert.equal(session.getSnapshot().openingError, notice);
  assert.equal(session.getSnapshot().autoSend, true);
  session.clearOpeningError();
  assert.equal(session.getSnapshot().openingError, null);
});

test("a failed terminal mode change keeps the confirmed conversation and unsent draft", async () => {
  const session = createCodingSession(nativeApi(), {
    setInitialPermissions: async () => { throw new Error("Plugin unavailable"); },
  });
  session.selectProject("/checkout");
  session.selectDraftTerminalMode("full");
  session.getSnapshot().draft.syncText("Run the tests");
  await session.startConversation();
  assert.equal(session.getSnapshot().active?.id, "native-new");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "Run the tests");
  assert.equal(session.getSnapshot().autoSend, false);
  assert.equal(session.getSnapshot().openingUncertainty, null);
  assert.match(session.getSnapshot().openingError ?? "", /Plugin unavailable/);
});

test("switching the draft project drops its Full access selection", () => {
  const session = createCodingSession(nativeApi());
  session.selectProject("/one");
  session.selectDraftTerminalMode("full");
  session.selectProject("/two");
  assert.equal(session.getSnapshot().terminalMode, "auto");
  session.selectProject(null);
  session.selectDraftTerminalMode("full");
  assert.equal(session.getSnapshot().terminalMode, "auto");
});

test("starting a worktree conversation opens the prepared checkout with the selected model and does not send a prompt", async () => {
  const calls: Array<{ cwd: string | null; configuration: unknown }> = [];
  const session = createCodingSession(nativeApi({
    createConversation: async (cwd, configuration) => {
      calls.push({ cwd, configuration });
      return { id: "worktree", cwd };
    },
  }), { memory: null });
  session.selectModel({provider: "p", model: "m"});
  await session.openConversation("source");
  const original = session.getSnapshot().draft;
  assert.equal(await session.startConversation("/new/worktree"), true);
  assert.deepEqual(calls.map(({cwd}) => cwd), ["/new/worktree"]);
  assert.equal((calls[0].configuration as {model: string}).model, "m");
  assert.equal(session.getSnapshot().active?.cwd, "/new/worktree");
  assert.notEqual(session.getSnapshot().draft, original);
  assert.equal(session.getSnapshot().autoSend, false);
});

function handoffSource() {
  return {
    connection: "connected",
    native: {
      info: { id: "source", cwd: "/saved" },
      configuration: { provider: "studio-local", model: "original", mode: "plan" },
      requests: [],
      user_requests: [],
    },
    rows: [],
    terminalPermissions: { kind: "ready", permissions: { terminal: "ask", edits: "allow", allowEditsUntilGoalEnds: false } },
  } as unknown as import("../src/features/coding/run-session.ts").CodingRunState;
}

test("handoff carries only reviewed text, target model, plan mode and permissions into a fresh conversation", async () => {
  const create = deferred<CodingConversation>();
  const calls: unknown[] = [];
  const session = createCodingSession(nativeApi({
    async createConversation(cwd, configuration) {
      calls.push({ cwd, configuration });
      return await create.promise;
    },
  }), { setInitialPermissions: async (conversation, change) => { calls.push({ id: conversation.id, change }); } });
  await session.openConversation("source");
  const source = handoffSource();
  const target = { provider: "studio-connection-custom", model: "destination" };
  const handing = session.handoff(source, target, "My edited plan.");
  assert.equal(session.getSnapshot().active?.id, "source");
  assert.equal(await session.handoff(source, target, "Duplicate"), false);
  create.resolve({ id: "destination", cwd: "/saved" });
  assert.equal(await handing, true);
  assert.deepEqual(calls, [
    { cwd: "/saved", configuration: { ...target, mode: "plan" } },
    { id: "destination", change: { terminal: "ask" } },
  ]);
  assert.equal(session.getSnapshot().active?.id, "destination");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "My edited plan.");
  assert.equal(session.getSnapshot().autoSend, true);
  assert.equal(await session.handoff(source, target, "Stale dialog"), false);
  await session.openConversation("source");
  assert.equal(session.getSnapshot().autoSend, false);
});

test("handoff keeps the source draft and declines busy or same-model handoffs", async () => {
  const session = createCodingSession(nativeApi());
  await session.openConversation("source");
  const source = handoffSource();
  const target = { provider: "external", model: "new" };
  session.getSnapshot().draft.syncText("Still editing");
  assert.equal(await session.handoff(source, target, "reviewed"), false);
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "Still editing");
  session.getSnapshot().draft.syncText("");
  assert.equal(await session.handoff(source, { provider: "studio-local", model: "original" }, "reviewed"), false);
  assert.equal(await session.handoff(source, target, "  /clear"), false);
  assert.match(session.getSnapshot().openingError!, /leading slash/);
  source.native!.active_request = "running";
  assert.equal(await session.handoff(source, target, "reviewed"), false);
  assert.equal(session.getSnapshot().active?.id, "source");
});

test("failed permission transfer leaves the reviewed handoff as an unsent target draft", async () => {
  const session = createCodingSession(nativeApi(), {
    setInitialPermissions: async () => { throw new Error("permission refused"); },
  });
  await session.openConversation("source");
  assert.equal(await session.handoff(handoffSource(), { provider: "other", model: "new" }, "Review this"), true);
  assert.equal(session.getSnapshot().active?.id, "native-new");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "Review this");
  assert.equal(session.getSnapshot().autoSend, false);
  assert.match(session.getSnapshot().openingError!, /permission refused/);
});

test("a fresh chat keeps edit approval when the terminal is no longer available", async () => {
  const calls: unknown[] = [];
  let available = true;
  const session = createCodingSession(nativeApi(), {
    terminalAvailable: () => available,
    setInitialPermissions: async (_, change) => { calls.push(change); },
  });
  await session.openConversation("source");
  const source = handoffSource();
  source.terminalPermissions = {
    kind: "ready",
    permissions: { terminal: "full", edits: "ask", allowEditsUntilGoalEnds: false },
  };
  available = false;
  const target = { provider: "studio-local", model: "next" };
  assert.equal(await session.handoff(source, target, "Reviewed plan"), true);
  assert.deepEqual(calls, [{ edits: "ask" }]);
  assert.equal(session.getSnapshot().autoSend, true);
});

test("project handoff waits for confirmed permissions and supports an absent terminal plugin", async () => {
  const session = createCodingSession(nativeApi());
  await session.openConversation("source");
  const source = handoffSource();
  const target = { provider: "external", model: "destination" };
  for (const permissions of [undefined, { kind: "unknown" }, { kind: "changing", previous: { terminal: "ask", edits: "allow", allowEditsUntilGoalEnds: false } }] as const) {
    source.terminalPermissions = permissions;
    assert.equal(await session.handoff(source, target, "reviewed"), false);
    assert.equal(session.getSnapshot().active?.id, "source");
    assert.match(session.getSnapshot().openingError!, /terminal permissions/i);
  }
  source.terminalPermissions = { kind: "unavailable" };
  assert.equal(await session.handoff(source, target, "reviewed"), true);
  assert.equal(session.getSnapshot().autoSend, true);
});

test("handoff preview prioritizes the complete plan and recent public messages within the prompt limit", () => {
  const source = handoffSource();
  const plan = "Refactor and test. ".repeat(1200);
  source.native!.plan = {
    id: "plan", revision: "1", path: "plan.md", name: "Plan", status: "review_pending", markdown: plan,
  };
  source.rows = [
    { id: "tool", kind: "tool", text: "unreviewed tool output" },
    { id: "think", kind: "reasoning", text: "reasoning trace" },
    ...Array.from({ length: 8 }, (_, index) => ({ id: String(index), kind: "user" as const, text: "message " + index })),
  ];
  const preview = handoffContext(source);
  assert.ok(preview.includes(plan));
  assert.match(preview, /message 2/);
  assert.match(preview, /message 7/);
  assert.doesNotMatch(preview, /message [01]|reasoning trace|unreviewed tool output/);
  source.native!.plan.markdown = "💬".repeat(MAX_HANDOFF_BYTES);
  const clipped = handoffContext(source);
  assert.ok(Buffer.byteLength(clipped) <= MAX_HANDOFF_BYTES);
  assert.ok(clipped.endsWith(" […]"));
  assert.ok(!clipped.includes("�"));
});

test("another model implements only the current reviewed plan in a fresh Build conversation", async () => {
  const calls: unknown[][] = [];
  let saved: CodingChatMeta = unmarked;
  let listedRows: CodingListedConversation[] = [];
  const session = createCodingSession(nativeApi({
    async openConversation(id) { return { id, cwd: "/saved", runtime_generation: 9 }; },
    async createConversation(...args) {
      calls.push(args);
      return { id: "build-session", cwd: "/saved" };
    },
    listConversations: async () => listedRows,
    async changeChatMeta(_id, change) {
      saved = { ...saved, ...change };
      return saved;
    },
  }), { setInitialPermissions: async () => {}, disabledProviders: () => [{ id: "disabled" }] });
  await session.openConversation("source");
  const source = handoffSource();
  const plan = {
    id: "plan-id", name: "Parser", revision: "review-a1", path: "/saved/plan.md",
    markdown: "Add a parser and test it.", status: "review_pending" as const,
  };
  source.native!.plan = plan;
  source.rows = [{ kind: "user", id: "previous", text: "Earlier brainstorming" }];
  const target = { provider: "other", model: "builder" };
  assert.equal(await session.implementPlanWithModel(source, { ...plan, revision: "old" }, target), false);
  source.native!.plan = { ...plan, clipped: true };
  assert.equal(await session.implementPlanWithModel(source, plan, target), false);
  assert.equal(calls.length, 0);
  source.native!.plan = plan;
  assert.equal(await session.implementPlanWithModel(source, plan, {
    provider: "studio-connection-disabled", model: "builder",
  }), false);
  assert.match(session.getSnapshot().openingError ?? "", /disabled/);
  assert.equal(calls.length, 0);
  assert.equal(await session.implementPlanWithModel(source, plan, target), true);
  assert.deepEqual(calls, [["/saved", { ...target, mode: "build" }, {
    conversation_id: "source", runtime_generation: 9, plan_id: plan.id, revision: plan.revision,
    expected_route: { provider: "studio-local", model: "original" },
  }]]);
  assert.equal(session.getSnapshot().active?.id, "build-session");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "Implement the following reviewed plan.\n\nAdd a parser and test it.");
  assert.equal(session.getSnapshot().autoSend, true);
  const state = session.getSnapshot();
  assert.equal(chatName(state, { id: "build-session", cwd: "/saved" }), "Parser", "named by the plan, not its seeding words");
  await new Promise((resolve) => setTimeout(resolve, 0));
  listedRows = [{ id: "build-session", cwd: "/saved", title: "Implement the following reviewed plan.", meta: saved, updated_at: 1 }];
  await session.refreshConversations();
  assert.equal(chatName(session.getSnapshot(), { id: "build-session", cwd: "/saved" }), "Parser",
    "the harness's title from the seeding words does not replace the plan's name");
});

test("a new chat is named at once by what was asked, until the harness titles it", async () => {
  let listed: CodingListedConversation[] = [];
  let made = 0;
  const session = createCodingSession(nativeApi({
    listConversations: async () => listed,
    createConversation: async (cwd) => ({ id: `new-${++made}`, cwd }),
  }), { memory: null });
  const name = (id: string) => chatName(session.getSnapshot(), { id, cwd: "/p" });
  for (const [prompt, expected] of [
    ["Add a reverse_words helper\nand test it", "Add a reverse_words helper"],
    ["/plan Add a reverse_words(text) helper", "Add a reverse_words(text) helper"],
    ["/goal 30t Make every test in tests/ pass", "Make every test in tests/ pass"],
    ["/init", null],
  ] as const) {
    session.startNew();
    session.getSnapshot().draft.syncText(prompt);
    await create(session, "/p");
    assert.equal(name(`new-${made}`), expected, prompt);
  }
  listed = [{ id: "new-1", cwd: "/p", title: "Add a reverse_words helper and test it", meta: unmarked, updated_at: 1 }];
  await session.refreshConversations();
  assert.equal(name("new-1"), "Add a reverse_words helper and test it", "the harness's title replaces it");
});

test("a goal written on the landing creates its chat, named by the objective, which starts it", async () => {
  const session = createCodingSession(nativeApi(), { memory: null });
  session.getSnapshot().draft.syncText("left in the prompt");
  const values = { objective: "Make downloads resume\nafter a drop", doneWhen: "Range request", maxTurns: 30 };
  assert.equal(await session.startGoal(values), true);
  const state = session.getSnapshot();
  assert.equal(state.active?.id, "native-new");
  assert.deepEqual(state.carriedGoal, { values, start: true });
  assert.equal(chatName(state, { id: "native-new", cwd: "/canonical" }), "Make downloads resume");
  assert.equal(state.autoSend, false, "the prompt left on the landing stays a draft, not a message");
  assert.equal(state.draft.getSnapshot().text, "left in the prompt");
  session.clearCarriedGoal();
  assert.equal(session.getSnapshot().carriedGoal, null);
  await session.startGoal(values);
  session.startNew();
  assert.equal(session.getSnapshot().carriedGoal, null, "New never inherits a carried goal");
});

test("a goal whose chat's terminal permissions failed opens as a draft and does not start", async () => {
  const session = createCodingSession(nativeApi(), {
    memory: null,
    setInitialPermissions: async () => { throw new Error("permission refused"); },
  });
  session.selectProject("/p");
  session.selectDraftTerminalMode("ask");
  const values = { objective: "Ship it", doneWhen: "", maxTurns: null };
  assert.equal(await session.startGoal(values), true);
  assert.deepEqual(session.getSnapshot().carriedGoal, { values, start: false });
  assert.match(session.getSnapshot().openingError ?? "", /Your goal is still a draft/);
});

test("the current model can implement the plan in a fresh chat too, keeping its reasoning", async () => {
  const calls: unknown[][] = [];
  const session = createCodingSession(nativeApi({
    async openConversation(id) { return { id, cwd: "/saved", runtime_generation: 9 }; },
    async createConversation(...args) {
      calls.push(args);
      return { id: "build-session", cwd: "/saved" };
    },
  }), { setInitialPermissions: async () => {} });
  await session.openConversation("source");
  const source = handoffSource();
  const native = source.native as NonNullable<typeof source.native>;
  native.configuration = { ...native.configuration, reasoning: "high", preserve_thinking: true };
  const plan = {
    id: "plan-id", name: "Parser", revision: "review-a1", path: "/saved/plan.md",
    markdown: "Add a parser.", status: "saved_stopped" as const,
  };
  native.plan = plan;
  const current = { provider: "studio-local", model: "original" };
  assert.equal(await session.implementPlanWithModel(source, plan, current), true);
  assert.deepEqual(calls, [["/saved", { ...current, reasoning: "high", preserve_thinking: true, mode: "build" }, {
    conversation_id: "source", runtime_generation: 9, plan_id: plan.id, revision: plan.revision,
    expected_route: { provider: "studio-local", model: "original" },
  }]]);
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "Implement the following reviewed plan.\n\nAdd a parser.");
});

test("a chat the address names that no longer exists leaves a blank landing, with no error", async () => {
  const session = createCodingSession(
    nativeApi({
      openConversation: async (id) => {
        if (id === "gone") throw new CodingHttpError(404, "Conversation not found.");
        if (id === "refused") throw new CodingHttpError(403, "Not yours.");
        return { id, cwd: "/saved" };
      },
    }),
    { memory: null },
  );
  await session.openConversation("kept");
  assert.equal(await session.openConversation("gone", { linked: true }), false);
  assert.equal(session.getSnapshot().active, null);
  assert.equal(session.getSnapshot().openingError, null);
  // Opened any other way, a missing chat still says why.
  await session.openConversation("kept");
  await session.openConversation("gone");
  assert.equal(session.getSnapshot().active?.id, "kept");
  assert.equal(session.getSnapshot().openingError, "Conversation not found.");
  // A linked chat refused for another reason keeps its error too.
  await session.openConversation("refused", { linked: true });
  assert.equal(session.getSnapshot().openingError, "Not yours.");
});

test("the first prompt and a landing goal wait for Ask before edits, without changing default commands", async () => {
  for (const goal of [false, true]) {
    const changed = deferred<void>();
    const calls: unknown[] = [];
    const session = createCodingSession(nativeApi(), {
      memory: null,
      setInitialPermissions: async (_, change) => {
        calls.push(change);
        await changed.promise;
      },
    });
    session.selectProject("/p");
    session.selectDraftEdits("ask");
    session.getSnapshot().draft.syncText("First request");
    const opening = goal
      ? session.startGoal({ objective: "Ship it", doneWhen: "", maxTurns: null })
      : session.startConversation();
    await Promise.resolve();
    assert.equal(session.getSnapshot().autoSend, false);
    assert.equal(session.getSnapshot().carriedGoal, null);
    changed.resolve();
    await opening;
    assert.deepEqual(calls, [{ edits: "ask" }]);
    assert.equal(session.getSnapshot().autoSend, !goal);
    if (goal) assert.equal(session.getSnapshot().carriedGoal?.start, true);
    session.startNew();
    assert.equal(session.getSnapshot().askBeforeEdits, false);
    session.selectDraftEdits("ask");
    session.selectProject("/other");
    assert.equal(session.getSnapshot().askBeforeEdits, false);
  }
});

test("a fresh implementation carries Ask before edits but never the source goal's exception", async () => {
  const calls: unknown[] = [];
  const session = createCodingSession(nativeApi({
    async openConversation(id) { return { id, cwd: "/saved", runtime_generation: 9 }; },
  }), {
    setInitialPermissions: async (_, change) => {
      calls.push(change);
      throw new Error("Edit permissions unavailable");
    },
  });
  await session.openConversation("source");
  const source = handoffSource();
  source.terminalPermissions = {
    kind: "ready", permissions: { terminal: "auto", edits: "ask", allowEditsUntilGoalEnds: true },
  };
  const plan = {
    id: "plan-id", name: "Parser", revision: "r", path: "plan.md",
    markdown: "Add a parser.", status: "review_pending" as const,
  };
  source.native!.plan = plan;
  await session.implementPlanWithModel(source, plan, { provider: "studio-local", model: "original" });
  assert.deepEqual(calls, [{ edits: "ask" }]);
  assert.equal(session.getSnapshot().autoSend, false);
  assert.match(session.getSnapshot().draft.getSnapshot().text, /Add a parser/);
  assert.match(session.getSnapshot().openingError ?? "", /Edit permissions unavailable/);
});

test("sidebar navigation and reconnect keep unsent drafts isolated until sent or deleted", async () => {
  const session = createCodingSession(nativeApi(), { memory: null });
  session.selectProject("/saved");
  const landing = session.getSnapshot().draft;
  landing.syncText("New conversation");
  await session.openConversation("a");
  const a = session.getSnapshot().draft;
  a.syncText("Review this");
  a.addImages([{ id: "image", filename: "scan.png", mime_type: "image/png", bytes: 3, data: "AQID" }]);
  await session.openConversation("b");
  assert.equal(session.getSnapshot().draft.getSnapshot().images.length, 0);
  session.getSnapshot().draft.syncText("Another prompt");
  await session.openConversation("a", { linked: true });
  assert.equal(session.getSnapshot().draft, a);
  assert.equal(session.getSnapshot().autoSend, false);
  await session.openConversation("a");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "Review this");
  assert.equal(session.getSnapshot().draft.getSnapshot().images.length, 1);
  a.clear();
  session.startNew();
  assert.equal(session.getSnapshot().draft, landing);
  assert.equal(session.getSnapshot().autoSend, false);
  await session.openConversation("a");
  assert.notEqual(session.getSnapshot().draft, a);
  await session.deleteChat("b", { removeWorktree: false, discard: false });
  await session.openConversation("b");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "");
});

test("clearing the account drops active and parked drafts, including pending navigation", async () => {
  const reply = deferred<CodingConversation>();
  const session = createCodingSession(nativeApi({
    openConversation: async (id) => id === "pending" ? reply.promise : { id, cwd: null },
  }), { memory: null });
  await session.openConversation("saved");
  session.getSnapshot().draft.syncText("private");
  session.startNew();
  session.getSnapshot().draft.syncText("private new");
  const opening = session.openConversation("pending");
  session.clearAccount();
  reply.resolve({ id: "pending", cwd: null });
  assert.equal(await opening, false);
  assert.equal(session.getSnapshot().active, null);
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "");
  await session.openConversation("saved");
  assert.equal(session.getSnapshot().draft.getSnapshot().text, "");
});
