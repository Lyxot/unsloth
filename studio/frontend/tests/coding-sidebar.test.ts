// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import { type ChatSearchRow, filterRows } from "../src/features/chat/utils/chat-search-tabs.ts";
import { chatProject } from "../src/features/coding/session.ts";
import * as searchMatch from "../src/lib/search-match.ts";
import type { ChatActivity } from "../src/features/coding/coding-sidebar/activity.ts";
import type * as ChatListModule from "../src/features/coding/coding-sidebar/chat-list.tsx";
import type * as CodingSidebarModule from "../src/features/coding/coding-sidebar/coding-sidebar.tsx";
import { createChatGitCache } from "../src/features/coding/coding-sidebar/git-cache.ts";
import * as live from "../src/features/coding/coding-sidebar/live.ts";
import * as model from "../src/features/coding/coding-sidebar/model.ts";
import * as format from "../src/features/coding/format.ts";
import * as subagent from "../src/features/coding/subagent.ts";
import type {
  CodingChatGit,
  CodingListedConversation,
} from "../src/features/coding/types.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";

const source = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const h = React.createElement;
type Props = Record<string, unknown> & { children?: React.ReactNode };
const icon = (props: Props) =>
  h("svg", { "aria-label": props["aria-label"] as string | undefined });
const stubs = {
  "@/components/ui/sidebar": { SidebarGroupLabel: "div" },
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "@/lib/utils": {
    cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  },
  "lucide-react": new Proxy({}, { get: () => icon }),
  "@/components/progressive-rows": {
    ProgressiveRows: ({
      items,
      pageSize,
      renderItem,
    }: {
      items: { id: string }[];
      pageSize: number;
      renderItem: (item: { id: string }) => React.ReactNode;
    }) => items.slice(0, pageSize).map(renderItem),
  },
  // The menu's items are drawn in place so a test can read what it offers.
  "@/components/ui/context-menu": {
    ContextMenu: ({ children }: Props) => h(React.Fragment, null, children),
    ContextMenuTrigger: ({ children }: Props) =>
      h(React.Fragment, null, children),
    ContextMenuContent: ({ children }: Props) =>
      h("div", { role: "menu" }, children),
    ContextMenuGroup: ({ children }: Props) =>
      h("div", { role: "group" }, children),
    ContextMenuItem: ({ children }: Props) =>
      h("div", { role: "menuitem" }, children),
  },
  "@/components/ui/dropdown-menu": {},
  "@/components/ui/non-modal-dropdown-menu": {
    NonModalDropdownMenu: ({ trigger }: { trigger: (ref: null) => React.ReactNode }) => trigger(null),
  },
  "../format": format,
  "../subagent": subagent,
  "../subagent-card": { useElapsed: (reported: number | null) => reported },
  "../ui": {
    StatusIcon: ({ kind, label }: Props) =>
      h("span", { role: "img", "aria-label": label, "data-status": kind }),
    DiffCount: ({ added, removed }: Props) =>
      h("span", null, added ? `+${added}` : "", removed ? `−${removed}` : ""),
    IconButton: ({ label, children, ...props }: Props) =>
      h("button", { ...props, "aria-label": label }, children),
  },
  "./delete-chat-dialog": { DeleteChatDialog: () => null },
  "./model": model,
};
const chatList = loadWithStubs<typeof ChatListModule>(
  new URL(
    "../src/features/coding/coding-sidebar/chat-list.tsx",
    import.meta.url,
  ),
  stubs,
);
const { ChatList } = chatList;

const conversation = (
  id: string,
  cwd: string | null,
  meta: Partial<CodingListedConversation["meta"]> = {},
): CodingListedConversation => ({
  id,
  cwd,
  title: `Chat ${id}`,
  meta: {
    title: null,
    pinned: false,
    archived: false,
    unread: false,
    seen_at: null,
    ...meta,
  },
  updated_at: null,
});

const noop = () => {};
const actions = (
  overrides: Partial<ChatListModule.ChatListActions> = {},
): ChatListModule.ChatListActions => ({
  open: noop,
  openSubagent: noop,
  openFinishedSubagents: noop,
  rename: noop,
  setPinned: noop,
  markUnread: noop,
  setArchived: noop,
  copyBranch: noop,
  openFolder: null,
  deleteChat: async () => "deleted",
  toggleProject: noop,
  wantGit: noop,
  ...overrides,
});

function list(
  conversations: CodingListedConversation[],
  {
    activity = {},
    git = {},
    openId = null,
    prefs = {},
    pendingId = null,
    disabled = false,
    with: given = {},
  }: {
    activity?: Record<string, ChatActivity>;
    git?: Record<string, CodingChatGit>;
    openId?: string | null;
    prefs?: Partial<model.DisplayPrefs>;
    pendingId?: string | null;
    disabled?: boolean;
    with?: Partial<ChatListModule.ChatListActions>;
  } = {},
) {
  const display = { ...model.DEFAULT_DISPLAY, ...prefs };
  return renderToStaticMarkup(
    h(ChatList, {
      sections: model.sidebarSections({
        conversations,
        activity,
        git,
        openId,
        prefs: display,
        collapsed: new Set(),
      }),
      density: display.density,
      actions: actions(given),
      headerActions: h("button", { "aria-label": "Header action" }),
      notice: null,
      pendingId,
      disabled,
    }),
  );
}

const row = (markup: string, id: string) =>
  markup.match(
    new RegExp(`<button[^>]*data-conversation-id="${id}"[^>]*>.*?</button>`),
  )?.[0] ?? "";
/** The menu drawn after a chat's row, up to the next row. */
const menuOf = (markup: string, id: string) => {
  const start = markup.indexOf(`data-conversation-id="${id}"`);
  const next = markup.indexOf("data-conversation-id=", start + 1);
  const menu = markup.slice(start, next < 0 ? undefined : next);
  return [
    ...menu.matchAll(
      /role="menuitem"><span[^>]*>([^<]*)<\/span>(?:<span[^>]*>([^<]*)<\/span>)?/g,
    ),
  ].map(([, label, hint]) => (hint ? `${label} ${hint}` : label));
};

test("chats sit under their project, the open one current and an opening one busy", () => {
  const markup = list(
    [
      conversation("a", "/work/studio"),
      conversation("b", "/work/studio"),
      conversation("c", null, { title: "Renamed" }),
      conversation("d", null, { archived: true }),
    ],
    { openId: "a", pendingId: "b" },
  );
  assert.match(
    markup,
    />Projects<\/h3><div[^>]*><button aria-label="Header action"/,
  );
  assert.match(markup, />Chats<\/h3>/);
  assert.match(
    markup,
    /<button[^>]*aria-expanded="true"[^>]*title="\/work\/studio"[^>]*>.*?>studio<.*?>2<span class="sr-only"> chats/,
  );
  assert.match(row(markup, "a"), /aria-current="true"/);
  assert.match(row(markup, "a"), /aria-label="Idle"/);
  assert.match(row(markup, "b"), /aria-busy="true"/);
  assert.match(row(markup, "b"), /aria-label="Opening conversation"/);
  assert.doesNotMatch(row(markup, "b"), /aria-current/);
  assert.match(row(markup, "c"), />Renamed</);
  assert.equal(row(markup, "d"), "", "archived chats stay hidden");
  assert.doesNotMatch(markup, /disabled=""/);
  assert.match(
    list([conversation("a", null)], { disabled: true }),
    /data-conversation-id="a"[^>]*disabled=""|disabled=""[^>]*data-conversation-id="a"/,
  );
});

test("a chat's menu offers only what it can do", () => {
  const capable = list([conversation("a", "/work/studio")], {
    git: {
      a: {
        branch: "fix/cache",
        additions: null,
        deletions: null,
        worktree: true,
      },
    },
    with: { openFolder: noop },
  });
  assert.deepEqual(menuOf(capable, "a"), [
    "Rename F2",
    "Pin to top",
    "Mark as unread",
    "Copy branch name",
    "Open folder",
    "Archive",
    "Delete chat…",
  ]);
  const marked = list(
    [
      conversation("a", "/work/studio", {
        pinned: true,
        unread: true,
        archived: true,
      }),
    ],
    { prefs: { showArchived: true } },
  );
  assert.deepEqual(menuOf(marked, "a"), [
    "Rename F2",
    "Unpin",
    "Mark as read",
    "Unarchive",
    "Delete chat…",
  ]);
  assert.match(row(marked, "a"), /aria-label="Finished, not opened yet"/);
  assert.match(row(marked, "a"), /<span class="sr-only">, archived<\/span>/);
});

test("the second line says what needs you, what it does, or its branch; compact keeps one line", () => {
  const conversations = [
    conversation("ask", null),
    conversation("busy", null),
    conversation("branch", null),
  ];
  const activity: Record<string, ChatActivity> = {
    ask: {
      waits: [{ kind: "approval", from: "main", requestId: "u" }],
      running: false,
      doing: null,
      subagents: [],
      model: null,
      turnEndedAt: null,
      updatedAt: null,
    },
    busy: {
      waits: [],
      running: true,
      doing: "Building · step 2 of 4",
      subagents: [],
      model: null,
      turnEndedAt: null,
      updatedAt: null,
    },
  };
  const git = {
    branch: {
      branch: "fix/cache",
      additions: 42,
      deletions: 8,
      worktree: false,
    },
  };
  const comfortable = list(conversations, { activity, git });
  assert.match(row(comfortable, "ask"), /aria-label="Needs you"/);
  assert.match(
    row(comfortable, "ask"),
    /text-coding-amber-text">Needs approval</,
  );
  assert.match(row(comfortable, "busy"), /aria-label="Working"/);
  assert.match(row(comfortable, "busy"), />Building · step 2 of 4</);
  assert.match(row(comfortable, "branch"), />fix\/cache<.*>\+42−8</);
  const compact = list(conversations, {
    activity,
    git,
    prefs: { density: "compact" },
  });
  assert.doesNotMatch(compact, /Needs approval|Building|fix\/cache/);
  assert.match(row(compact, "ask"), /aria-label="Needs you"/);
});

test("running and waiting subagents hang under their chat; finished ones fold into one row", () => {
  const agent = (
    id: string,
    status: "running" | "waiting" | "done",
    activity: string | null = null,
  ) => ({
    id,
    identity: { handle: id, attempt: 1 },
    name: `Agent ${id}`,
    task: `Task ${id}`,
    label: null,
    status,
    activity,
    model: null,
    tokens: null,
    elapsedMs: 38_000,
    readOnly: false,
    end: null,
  });
  const activity: Record<string, ChatActivity> = {
    a: {
      waits: [{ kind: "approval", from: { subagentId: "w" }, requestId: "u" }],
      running: true,
      doing: null,
      subagents: [
        agent("w", "waiting"),
        agent("r", "running"),
        agent("v", "running", "Read: hub/api.py"),
        agent("d1", "done"),
        agent("d2", "done"),
      ],
      model: null,
      turnEndedAt: null,
      updatedAt: null,
    },
  };
  const comfortable = list([conversation("a", "/p")], { activity });
  assert.match(comfortable, />Agent w needs approval</);
  assert.match(
    comfortable,
    />Agent w<\/span><span[^>]*text-coding-amber-text">Task w</,
    "the chat names the wait, so its agent row has room for the task",
  );
  assert.match(
    comfortable,
    />Agent r<\/span><span[^>]*>Task r<\/span><span[^>]*>38s</,
  );
  assert.match(
    comfortable,
    />Agent v<\/span><span[^>]*>Read: hub\/api\.py<\/span>/,
    "a running subagent shows its latest activity",
  );
  assert.match(comfortable, /Subagents: <\/span>2 finished</);
  const compact = list([conversation("a", "/p")], {
    activity,
    prefs: { density: "compact" },
  });
  assert.match(compact, />Agent w<\/span><span[^>]*>approve</);
  assert.doesNotMatch(compact, /Task r/);
  assert.doesNotMatch(
    list([conversation("a", "/p")], { activity, prefs: { subagents: false } }),
    /Agent r|finished/,
  );
});

test("a long history mounts a page of rows at a time", () => {
  const many = Array.from({ length: 500 }, (_, index) =>
    conversation(`c${index}`, null),
  );
  assert.equal((list(many).match(/data-conversation-id=/g) ?? []).length, 50);
});

let state: Record<string, unknown>;
let owner = true;
let gitGeneration: number | null = 1;
const session = {
  subscribe: () => () => {},
  getSnapshot: () => state,
  refreshConversations: async () => {},
  openConversation: async () => true,
  startNew: () => true,
  changeChat: async () => {},
  markUnread: async () => {},
  clearChatError: () => {},
};
const { CodingSidebar } = loadWithStubs<typeof CodingSidebarModule>(
  new URL(
    "../src/features/coding/coding-sidebar/coding-sidebar.tsx",
    import.meta.url,
  ),
  {
    ...stubs,
    "@/components/ui/sidebar": {
      useSidebar: () => ({ isMobile: false, setOpenMobile: noop }),
    },
    "@/features/auth": { useIsAccountOwner: () => owner },
    "@/features/library/reveal": { useRevealLabel: () => null },
    "@/lib/copy-to-clipboard": { copyToClipboard: async () => true },
    "../api": { readChatGit: async () => null, revealCodingProject: noop },
    "../shared-session": {
      codingSession: session,
      codingMaintenance: { subscribe: noop, getGitGeneration: () => gitGeneration },
    },
    "./chat-list": chatList,
    "./display-options": {
      DisplayOptions: () => h("button", { "aria-label": "Display options" }),
    },
    "./git-cache": { createChatGitCache },
    "./live": { ...live, useLiveChats: live.useLiveChats.getState },
    "./summaries": {
      useChatSummaries: (pick: (known: { activity: object }) => unknown) =>
        pick({ activity: {} }),
      watchChatSummaries: async () => {},
    },
    "./prefs": {
      useCodingSidebarPrefs: () => ({
        display: model.DEFAULT_DISPLAY,
        collapsed: [],
        setDisplay: noop,
        toggleProject: noop,
      }),
    },
  },
);

const idle = {
  conversations: [],
  active: null,
  pending: null,
  loadingConversations: false,
  historyError: null,
  chatError: null,
  openingUncertainty: null,
};
const sidebar = (next: Record<string, unknown> = {}, headerInset: string | null = null) => {
  state = { ...idle, ...next };
  return renderToStaticMarkup(h(CodingSidebar, { rowPadding: headerInset ? "px-[5px]" : "px-1.5", headerInset }));
};

test("losing Git removes stale branch actions but keeps project chats", () => {
  const conversations = [conversation("demo", "/project")];
  live.useLiveChats.setState({
    git: { demo: { branch: "topic", worktree: true, additions: 2, deletions: 1 } },
  });
  try {
    assert.match(sidebar({ conversations }), /Copy branch name/);
    gitGeneration = null;
    const withoutGit = sidebar({ conversations });
    assert.match(withoutGit, /Chat demo/);
    assert.doesNotMatch(withoutGit, /Copy branch name|topic/);
  } finally {
    gitGeneration = 1;
    live.useLiveChats.setState({ git: {} });
  }
});

test("the list says when it is empty, failed, or cannot open a chat yet", () => {
  const empty = sidebar();
  assert.match(empty, /aria-label="Saved coding conversations"/);
  assert.match(empty, />Chats<\/h3>/);
  assert.match(empty, /No conversations yet/);
  assert.doesNotMatch(
    sidebar({ loadingConversations: true }),
    /No conversations yet/,
  );
  const failed = sidebar({ historyError: "Mimir is not running." });
  assert.match(failed, /role="alert"[^>]*>Mimir is not running\./);
  assert.doesNotMatch(failed, /No conversations yet/);
  const refused = sidebar({
    conversations: [conversation("a", null)],
    chatError: "This chat could not be updated. Offline.",
  });
  assert.match(
    refused,
    /role="alert".*This chat could not be updated\. Offline\./,
  );
  assert.match(refused, /aria-label="Dismiss"/);
  const saved = [conversation("a", null), conversation("b", null)];
  for (const blocked of [
    { pending: { operation: "create", id: null } },
    { openingUncertainty: { operation: "open", id: "a", inspected: false } },
  ])
    assert.match(sidebar({ conversations: saved, ...blocked }), /disabled=""/);
  assert.doesNotMatch(
    sidebar({
      conversations: saved,
      openingUncertainty: { operation: "open", id: "a", inspected: true },
    }),
    /disabled=""/,
  );
});

test("only the installation owner is offered Delete, since chat history is shared", () => {
  const chats = { conversations: [conversation("a", "/p")] };
  assert.equal(menuOf(sidebar(chats), "a").at(-1), "Delete chat…");
  owner = false;
  try {
    assert.deepEqual(menuOf(sidebar(chats), "a"), [
      "Rename F2",
      "Pin to top",
      "Mark as unread",
      "Archive",
    ]);
  } finally {
    owner = true;
  }
});

test("Coding aligns its headers and rows independently on desktop and web", () => {
  const data = { conversations: [conversation("a", "/p"), conversation("b", null)] };
  const desktop = sidebar(data, "sidebar-sticky-label-desktop");
  assert.equal((desktop.match(/sidebar-sticky-label-desktop/g) ?? []).length, 2);
  assert.match(desktop, /<ul class="[^"]*px-\[5px\]"/);
  const web = sidebar(data);
  assert.doesNotMatch(web, /sidebar-sticky-label-desktop/);
  assert.match(web, /<ul class="[^"]*px-1\.5"/);
  assert.equal((web.match(/>Projects<\/h3>/g) ?? []).length, 1);
});

test("the first header offers Display options and a new conversation", () => {
  const markup = sidebar({ conversations: [conversation("a", "/p")] });
  assert.match(
    markup,
    />Projects<\/h3><div[^>]*><button aria-label="Display options"><\/button><button[^>]*aria-label="New conversation"/,
  );
  assert.equal(
    (markup.match(/aria-label="New conversation"/g) ?? []).length,
    1,
  );
  assert.match(
    sidebar({ pending: { operation: "create", id: null } }),
    /<button[^>]*disabled=""[^>]*aria-label="New conversation"/,
  );
});

test("Personal memory is only available for the editable draft before submission", () => {
  const page = source("features/coding/coding-page.tsx");
  assert.match(
    page,
    /<CodingContextUsage\s+run=\{run\}\s+draft=\{!state\.pending && !state\.autoSend && editableDraft === state\.draft \? editableDraft : null\}/,
  );
});

test("Coding renders inside the app shell, with the app sidebar", () => {
  const root = source("app/routes/__root.tsx");
  assert.doesNotMatch(root, /RootRouteLayout|parked[=}]/);
  assert.match(
    root,
    /const ownsItsShell = isChatLike \|\| pathname === "\/code";/,
  );
  assert.match(root, /<AppSidebar \/>/);
  const page = source("features/coding/coding-page.tsx");
  // One sidebar: the page brings none of its own.
  assert.doesNotMatch(
    page,
    /SidebarProvider|<Sidebar\b|SidebarTrigger|SidebarInset/,
  );
  assert.match(page, /from "\.\/shared-session"/);
  const appSidebar = source("components/app-sidebar.tsx");
  assert.match(appSidebar, /const isCodingRoute = pathname === "\/code";/);
  // Chat and Code are one switch at the top, not a row.
  assert.match(appSidebar, /<ModeSwitch\s+mode=\{isCodingRoute \? "code" : "chat"\}/);
  // On its route, Coding's chat list stands where the chat sections do.
  assert.match(
    appSidebar,
    /const chatSectionsReplaced = isStudioRoute \|\| showTrainingRecents \|\| isCodingRoute;/,
  );
  assert.match(
    appSidebar,
    /\{isCodingRoute && codingReady && \(\s*<LazyImportBoundary fallback=\{null\}>\s*<Suspense fallback=\{null\}>\s*<CodingSidebar rowPadding=\{unrailedRowPadding\} headerInset=\{headerInset\} \/>/,
  );
  // The sidebar ships without the coding feature until its route is opened.
  assert.doesNotMatch(appSidebar, /^import [^\n]*features\/coding/m);
});

test("Code sidebar keeps archived conversations discoverable and exposes row actions by keyboard", () => {
  const archived = sidebar({ conversations: [conversation("a", null, { archived: true })] });
  assert.match(archived, /All conversations are archived/);
  assert.match(archived, /Display options/);
  assert.doesNotMatch(archived, /data-conversation-id=/);
  const markup = list([conversation("a", null, { title: "Test", pinned: true })]);
  assert.match(markup, /aria-label="Options for Test"/);
  assert.match(row(markup, "a"), /aria-label="Pinned"/);
});

test("older Code display choices keep valid values and fall back per field", () => {
  const { useCodingSidebarPrefs: prefs } = loadWithStubs<{
    useCodingSidebarPrefs: {
      merge: (saved: unknown, current: object) => { display: model.DisplayPrefs; collapsed: string[] };
    };
  }>(new URL("../src/features/coding/coding-sidebar/prefs.ts", import.meta.url), {
    "./model": model,
    zustand: { create: () => (store: unknown) => store },
    "zustand/middleware": { persist: (_: unknown, options: unknown) => options },
  });
  const hydrated = prefs.merge({
    display: {
      groupBy: "status",
      orderBy: "unknown",
      density: "compact",
      secondLine: { branch: false },
      showArchived: "no",
    },
    collapsed: [false, "/saved"],
  }, {});
  assert.deepEqual(hydrated.collapsed, ["/saved"]);
  assert.deepEqual(hydrated.display, {
    ...model.DEFAULT_DISPLAY,
    groupBy: "status",
    density: "compact",
    secondLine: { ...model.DEFAULT_DISPLAY.secondLine, branch: false },
  });
});

test("the shell searches the full Code catalog by name and folder only in Code", () => {
  const app = source("components/app-sidebar.tsx");
  assert.match(app, /isCodingRoute && codingReady \? \(\s*<LazyImportBoundary[^?]*<CodingSearchDialog \/>[^?]*: !isCodingRoute && <ChatSearchDialog \/>/);
  const conversations = [
    ...Array.from({ length: 60 }, (_, i) => conversation(String(i), "/one/app")),
    conversation("last", "/two/app", { title: "Résumé" }),
    conversation("hidden", "/two/app", { archived: true }),
  ];
  let showArchived = false;
  const opened: string[] = [];
  type Result = ChatSearchRow & { meta?: string; open(): void };
  const { CodingSearchDialog } = loadWithStubs<{
    CodingSearchDialog: () => React.ReactElement<{ scope: { rows: Result[] } }>;
  }>(new URL("../src/features/coding/coding-sidebar/search-dialog.tsx", import.meta.url), {
    ...stubs,
    "@/features/chat/components/chat-search-dialog": { ChatSearchDialog: "dialog" },
    "@/features/chat/stores/chat-search-store": { useChatSearchStore: () => true },
    "@/lib/hugeicons-derived": { MessageCircleIcon: icon },
    "@/lib/search-match": searchMatch,
    "../session": { chatProject },
    "../shared-session": {
      codingSession: {
        getSnapshot: () => ({ conversations }),
        openConversation: (id: string) => opened.push(id),
      },
    },
    "./prefs": { useCodingSidebarPrefs: () => showArchived },
    react: {
      useMemo: (make: () => unknown) => make(),
      useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
    },
  });
  const rows = () => CodingSearchDialog().props.scope.rows;
  const hits = filterRows(rows(), "TWO résumé");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].meta, "two/app");
  hits[0].open();
  assert.deepEqual(opened, ["last"]);
  assert.equal(filterRows(rows(), "hidden").length, 0);
  showArchived = true;
  assert.equal(filterRows(rows(), "hidden").length, 1);
});
