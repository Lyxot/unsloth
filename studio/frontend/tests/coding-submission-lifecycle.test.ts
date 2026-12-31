// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import { followUpControls } from "./fixtures/coding-follow-up-controls.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type * as Composer from "../src/features/coding/coding-composer.tsx";
import * as commandTypes from "../src/features/coding/command-types.ts";
import { CodingOverlapError } from "../src/features/coding/errors.ts";
import * as codingInput from "../src/features/coding/input.ts";
import {
  type CodingInputDraft,
  type CodingSubagent,
  type DraftImage,
  createInputDraft,
} from "../src/features/coding/input.ts";
import * as mentionMenu from "../src/features/coding/mention-menu.ts";
import * as pendingSubmission from "../src/features/coding/pending-submission.ts";
import { BROWSER_ACCOUNT_KEY } from "../src/lib/account-transition.ts";
import * as runRuntime from "../src/features/coding/run-runtime.ts";
import * as runSession from "../src/features/coding/run-session.ts";
import {
  type PendingImageStore,
  pendingSubmissionStorageKey,
} from "../src/features/coding/pending-submission.ts";
import { codingRunAdapter } from "../src/features/coding/run-runtime.ts";
import {
  type CodingRunState,
  createCodingRun,
} from "../src/features/coding/run-session.ts";
import type { NativeState, RunApi } from "../src/features/coding/run-types.ts";
import { createCodingSession } from "../src/features/coding/session.ts";
import type { CodingApi } from "../src/features/coding/types.ts";
import {
  memoryImageStorage,
  memorySubmissionStorage,
} from "./coding-storage-fixture.ts";
import {
  type StubElement,
  loadWithStubs,
  stubJsxRuntime,
} from "./helpers/module-stubs.ts";

const explorer: CodingSubagent = {
  name: "explorer",
  description: "Read-only exploration",
  plan_eligible: true,
};
const image = (id: string): DraftImage => ({
  id,
  filename: `${id}.png`,
  mime_type: "image/png",
  data: btoa(id),
  bytes: id.length,
});
const message = (text: string) => ({
  parentId: null,
  sourceId: null,
  role: "user" as const,
  content: [{ type: "text" as const, text }],
  attachments: [],
  createdAt: new Date(),
  metadata: { custom: {} },
  runConfig: {},
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function until(check: () => boolean) {
  // Digests resolve on the threadpool, not in event-loop turns: wait by time.
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(check(), "condition was never reached");
}
const native = (
  requests: { id: string; status: string; submission_key: string }[] = [],
) => ({
  info: { id: "conversation", cwd: "/project" },
  configuration: { provider: "p", model: "m", mode: "build", reasoning: null },
  active_request: null,
  requests,
  user_requests: [],
});

async function harness(
  options: {
    images?: PendingImageStore; keys?: string[]; draft?: CodingInputDraft;
    storage?: ReturnType<typeof memorySubmissionStorage>;
  } = {},
) {
  const calls: { key: string; text: string; images?: unknown }[] = [];
  let deliver!: (value: unknown) => Promise<void>;
  let position = 0;
  let subscription = 0;
  let release: ((accepted: boolean) => void) | null = null;
  let hold = false;
  const keys = [...(options.keys ?? ["key-a", "key-b", "key-c"])];
  const api: RunApi = {
    async setMode(id, mode) {
      return { conversation_id: id, mode };
    },
    async decidePlan() {
      throw new Error("No plan decisions here");
    },
    async answer() {
      throw new Error("No answers here");
    },
    async configure() {
      throw new Error("No configuration here");
    },
    async checkOverlap() {
      return { cwd: "/project", conversations: [] };
    },
    async readChild() {
      throw new Error("No child reads here");
    },
    async submit(id, key, text, extras) {
      calls.push(structuredClone({ key, text, ...extras }));
      if (hold) {
        const accepted = await new Promise<boolean>((resolve) => {
          release = resolve;
        });
        if (!accepted) throw new Error("Lost response");
      }
      return {
        conversation_id: id,
        submission_key: key,
        request_id: `r-${key}`,
      };
    },
    async cancel(id, request) {
      return {
        conversation_id: id,
        request_id: request,
        cancel_requested: true,
      };
    },
    async readPublicEntry() {
      throw new Error("No referenced entry expected in this fixture.");
    },
    async readEntries(_id, cut) {
      return {
        cut,
        rows: [],
        older: false,
        newer: false,
        first_id: null,
        last_id: null,
      };
    },
    async watch(_id, signal, _connected, onView) {
      subscription++;
      deliver = onView;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  };
  const storage = options.storage ?? memorySubmissionStorage();
  const run = createCodingRun(
    "conversation",
    api,
    () => keys.shift() ?? "key-z",
    {
      storage: () => storage,
      draft: options.draft,
      ...(options.images ? { imageStorage: () => options.images! } : {}),
    },
  );
  const start = (requests: Parameters<typeof native>[0] = []) =>
    deliver({
      subscription: `view-${subscription}`,
      position: ++position,
      event: {
        type: "start",
        root: { cut: { journal: "root", leaf: null }, live_invocations: [] },
        state: native(requests),
      },
    });
  run.connect();
  await start();
  return {
    run,
    api,
    calls,
    storage,
    start,
    complete: (request_id: string) => deliver({
      subscription: `view-${subscription}`, position: ++position,
      event: { type: "completed", request_id, stop_reason: "cancelled" },
    }),
    state: (requests: Parameters<typeof native>[0], changes: Partial<NativeState> = {}) =>
      deliver({
        subscription: `view-${subscription}`,
        position: ++position,
        event: { type: "state", state: { ...native(requests), ...changes } },
      }),
    completed: (request_id: string, stop_reason: string, error: string | null) =>
      deliver({
        subscription: `view-${subscription}`,
        position: ++position,
        event: { type: "completed", request_id, stop_reason, error },
      }),
    holdSubmissions() {
      hold = true;
    },
    release(accepted = true) {
      release?.(accepted);
    },
  };
}
const draftB = (draft: CodingInputDraft) => {
  draft.syncText("");
  draft.syncText("B uses ", { start: 0, end: 0 });
  const next = draft.selectMention(
    { kind: "subagent", subagent: explorer },
    7,
    7,
  );
  draft.addImages([image("image-b")]);
  return next.text;
};

test("a delayed HTTP acceptance of A never clears the newer draft B", async () => {
  const h = await harness({ images: memoryImageStorage() });
  h.holdSubmissions();
  const draft = createInputDraft();
  draft.syncText("A ", { start: 0, end: 0 });
  draft.addImages([image("image-a")]);
  const sending = codingRunAdapter(h.run.getSnapshot(), h.run, draft).onNew?.(
    message("A "),
  );
  await until(() => h.calls.length === 1);
  const textB = draftB(draft);
  h.release(true);
  await sending;
  assert.deepEqual(h.calls[0].images, [
    { mime_type: "image/png", data: btoa("image-a") },
  ]);
  assert.equal(draft.getSnapshot().text, textB);
  assert.deepEqual(
    draft.getSnapshot().images.map((item) => item.id),
    ["image-b"],
    "A's images were consumed by A; B keeps exactly its own",
  );
  assert.deepEqual(draft.input(textB).subagent_mentions, [
    { name: "explorer", start: 7, end: 16 },
  ]);
  h.run.detach();
});

/** The real composer with effects run on every render, as a rerender would. */
function loadComposer(
  runtime: object = { getState: () => ({ text: "" }), setText: () => {} },
  ownsInput = false,
) {
  return loadWithStubs<typeof Composer>(
    new URL("../src/features/coding/coding-composer.tsx", import.meta.url),
    {
      "@/lib/surface-registry": { useSurfaceRef: (_key: string, ref: unknown) => ref },
      "./coding-layout-context": { ComposerFeedbackHost: { Provider: "feedback-host" } },
      "./inline-feedback": { InlineFeedback: "feedback" },
      "react/jsx-runtime": stubJsxRuntime(),
      "@/components/ui/button": { Button: "button" },
      "@/components/ui/dialog": {
        Dialog: "dialog",
        DialogContent: "dialog-content",
        DialogDescription: "dialog-description",
        DialogTitle: "dialog-title",
      },
      "@assistant-ui/react": {
        ComposerPrimitive: { Root: "root", Input: "input", Send: "send" },
        useComposerRuntime: () => runtime,
      },
      "@assistant-ui/tap": { flushResourcesSync: (run: () => void) => run() },
      "@/features/native-intents": {
        useNativeFileDrop: () => ({ ref: () => {}, dragging: false, dragHandlers: {} }),
      },
      "react-dom": { flushSync: (run: () => void) => run() },
      "lucide-react": {},
      react: {
        useLayoutEffect: (effect: () => void) => effect(),
        useEffect: (effect: () => void) => effect(),
        useRef: (current: unknown) => ({ current }),
        useState: (initial: unknown) => [
          typeof initial === "function"
            ? (initial as () => unknown)()
            : initial,
          () => {},
        ],
        useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) =>
          snapshot(),
      },
      "./api": {
        discoverCodingSkills: async () => ({ skills: [] }),
        discoverCodingSubagents: async () => ({ subagents: [] }),
        discoverCodingFiles: async () => ({ files: [], truncated: false }),
      },
      "./command-types": commandTypes,
      "./input": codingInput,
      "./mention-list": {
        CompletionList: "completion-list",
        mentionOptionId: () => "",
      },
      "./inline-mention": { InlineMention: "inline-mention" },
      "./mention-menu": mentionMenu,
      "@/hooks/use-composer-pill-fit": { useComposerPillFit: () => ({}) },
      "@/hooks/use-composer-rows": { composerMinHeight: () => 40, useComposerMaxRows: () => 10 },
      "@/hooks/use-ui-space-scale": { useUiSpaceScale: () => 1 },
      "@/lib/composer-scroll-fade": { markComposerScrollEdges: () => {} },
      ...followUpControls,
      "./composer-decisions": { ComposerDecisionHost: () => null, decisionOwnsInput: () => ownsInput },
      "./composer-toolbar": { composerToolbarChips: [] },
      "./goal-draft": { openGoalDraft: () => {} },
      "./workspace-model": { composerDecision: () => null, composerPlaceholder: () => "Do anything…" },
      "./pending-submission": pendingSubmission,
      "./run-runtime": runRuntime,
      "./run-session": runSession,
    },
  );
}

test("a question releases only the prompt it hides before checking for free focus", async () => {
  const h = await harness();
  const ownerDocument = { activeElement: null as EventTarget | null };
  const prompt = Object.assign(new EventTarget(), {
    ownerDocument,
    blur: () => { ownerDocument.activeElement = null; },
  });
  const props = {
    conversationId: "conversation",
    run: h.run,
    state: h.run.getSnapshot(),
    draft: createInputDraft(),
    canEdit: true,
    sendBlocked: null,
    inputRef: { current: prompt as unknown as HTMLTextAreaElement },
  };
  ownerDocument.activeElement = prompt;
  loadComposer().CodingComposer(props);
  assert.equal(ownerDocument.activeElement, prompt, "a visible prompt keeps focus");
  const question = loadComposer(undefined, true);
  question.CodingComposer(props);
  assert.equal(ownerDocument.activeElement, null, "focus is free for the heading");
  const navigation = new EventTarget();
  ownerDocument.activeElement = navigation;
  question.CodingComposer(props);
  assert.equal(ownerDocument.activeElement, navigation);
  h.run.detach();
});

test("acceptance confirmed by ordered native state never clears the newer draft B", async () => {
  // The composer is the owner of that reaction; run its effects for real.
  const composer = loadComposer();
  const h = await harness({ images: memoryImageStorage() });
  h.holdSubmissions();
  const draft = createInputDraft();
  draft.syncText("A ", { start: 0, end: 0 });
  const sending = codingRunAdapter(h.run.getSnapshot(), h.run, draft).onNew?.(
    message("A "),
  );
  await until(() => h.calls.length === 1);
  const textB = draftB(draft);
  h.release(false); // The HTTP reply is lost: delivery is uncertain.
  await sending;
  await h.state([
    { id: "r-key-a", status: "completed", submission_key: "key-a" },
  ]);
  const accepted: CodingRunState = h.run.getSnapshot();
  assert.equal(accepted.acceptedSubmissionKey, "key-a");
  composer.CodingComposer({
    conversationId: "conversation",
    run: h.run,
    state: accepted,
    draft,
    canEdit: true,
    sendBlocked: null,
    inputRef: { current: null },
  });
  assert.equal(draft.getSnapshot().text, textB);
  assert.deepEqual(
    draft.getSnapshot().images.map((item) => item.id),
    ["image-b"],
  );
  assert.equal(draft.getSnapshot().mentions.length, 1);
  h.run.detach();
});

for (const delivery of [undefined, "queue"] as const)
  test(`a ${delivery ?? "sent"} image the loaded model cannot read is given back`, async () => {
    const draft = createInputDraft();
    const h = await harness({ images: memoryImageStorage(), draft });
    const images = [{ mime_type: "image/png", data: btoa("image-a") }];
    assert.equal(await h.run.send("What is this?", { images }, delivery), true);
    assert.equal(h.run.getSnapshot().rejectedSubmission, null);
    await h.state([
      { id: "r-key-a", status: "failed", submission_key: "key-a" },
      { id: "r-next", status: "running", submission_key: "next" },
    ]);
    await h.completed("r-key-a", "image_unsupported", "No image input.");
    const { rejectedSubmission, error } = h.run.getSnapshot();
    assert.equal(rejectedSubmission?.text, "What is this?");
    assert.deepEqual(rejectedSubmission?.images, images);
    assert.equal(error, "No image input.");
    assert.deepEqual(draft.getSnapshot().unsent, [rejectedSubmission]);
    h.run.clearRejectedSubmission();
    await h.completed("r-key-a", "image_unsupported", "No image input.");
    assert.equal(h.run.getSnapshot().rejectedSubmission, null);
    assert.deepEqual(draft.getSnapshot().unsent, [rejectedSubmission]);
    h.run.detach();
  });

for (const reason of ["error", "cancelled", "end_turn"])
  test(`an image prompt that ends with ${reason} is not given back`, async () => {
    const h = await harness({ images: memoryImageStorage() });
    await h.run.send("What is this?", {
      images: [{ mime_type: "image/png", data: btoa("image-a") }],
    });
    await h.state([{ id: "r-key-a", status: "failed", submission_key: "key-a" }]);
    await h.completed("r-key-a", reason, null);
    assert.equal(h.run.getSnapshot().rejectedSubmission, null);
    h.run.detach();
  });

test("a new composer shows the text of a draft it takes over; rerenders never reset later edits", async () => {
  const typed = "Fix the é bug ";
  const runtime = {
    text: "",
    sets: [] as string[],
    getState() {
      return { text: this.text };
    },
    setText(text: string) {
      this.sets.push(text);
      this.text = text;
    },
  };
  const h = await harness();
  // The landing's draft, as the created conversation receives it.
  const draft = createInputDraft();
  draft.syncText(typed);
  draft.addImages([image("image-a")]);
  const props = {
    conversationId: "conversation",
    run: h.run,
    state: h.run.getSnapshot(),
    draft,
    canEdit: true,
    sendBlocked: null,
    inputRef: { current: null },
  };
  loadComposer(runtime).CodingComposer(props);
  assert.deepEqual(runtime.sets, [typed]);
  // The user keeps typing; the page then rerenders the same conversation.
  runtime.text = `${typed}now`;
  draft.syncText(runtime.text, { start: typed.length, end: typed.length });
  const composer = loadComposer(runtime);
  composer.CodingComposer(props);
  composer.CodingComposer({ ...props, state: h.run.getSnapshot() });
  assert.deepEqual(runtime.sets, [typed], "an edited composer is never reset");
  // Clearing the field entirely is also the user's edit.
  runtime.text = "";
  draft.syncText("");
  composer.CodingComposer(props);
  assert.deepEqual(runtime.sets, [typed]);
  assert.deepEqual(
    draft.getSnapshot().images.map((item) => item.id),
    ["image-a"],
    "the draft's images stay with it",
  );
  h.run.detach();
});

// Real image reads in node: the browser decoder is the only seam, held open
// until released, and object URLs are counted while they are alive.
function browserImages() {
  const live = new Set<string>();
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  const holds: (() => void)[] = [];
  let started = 0;
  URL.createObjectURL = (blob: Blob) => {
    const url = create(blob);
    live.add(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    live.delete(url);
    revoke(url);
  };
  (globalThis as { Image?: unknown }).Image = class {
    src = "";
    naturalWidth = 1;
    naturalHeight = 1;
    decode() {
      started++;
      return new Promise<void>((resolve) => holds.push(resolve));
    }
  };
  return {
    live,
    started: () => started,
    release() {
      for (const resolve of holds.splice(0)) resolve();
    },
    restore() {
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
      delete (globalThis as { Image?: unknown }).Image;
    },
  };
}
const png = (name: string) =>
  new File(
    [
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        ),
        (c) => c.charCodeAt(0),
      ),
    ],
    name,
    { type: "image/png" },
  );
function find(
  node: unknown,
  match: (element: StubElement) => boolean,
): StubElement | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = find(item, match);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return null;
  const element = node as StubElement;
  return match(element) ? element : find(element.props.children, match);
}
const paste = (tree: unknown, file: File) =>
  (
    find(tree, (element) => typeof element.props.onPaste === "function")?.props
      .onPaste as (event: unknown) => void
  )({ clipboardData: { files: [file] }, preventDefault() {} });
const sendButton = (tree: unknown) => {
  const send = find(tree, (element) => element.props["aria-label"] === "Send");
  assert.ok(send, "the Send control is rendered");
  return send;
};
const composerRuntime = () => ({
  text: "",
  getState() {
    return { text: this.text };
  },
  setText(text: string) {
    this.text = text;
  },
});
function sessionApi(
  createConversation: CodingApi["createConversation"],
): CodingApi {
  return {
    listConversations: async () => [],
    deleteChat: async () => ({ ok: true }),
    changeChatMeta: async () => ({
      title: null,
      pinned: false,
      archived: false,
      unread: false,
      seen_at: null,
    }),
    createConversation,
    openConversation: async (id) => ({ id, cwd: "/saved" }),
    browseProjects: async () => ({
      path: "/",
      parent: null,
      entries: [],
      truncated: false, filter: "", is_git: false,
    }),
  };
}
const landingProps = (draft: CodingInputDraft) => ({
  conversationId: null,
  run: null,
  state: null,
  draft,
  canEdit: true,
  sendBlocked: "Choose a project folder first.",
  inputRef: { current: null },
  onStart: () => {},
});

test("an image still being read on the landing keeps Send blocked in the created conversation until that read settles", async () => {
  const browser = browserImages();
  try {
    let land!: (conversation: { id: string; cwd: string }) => void;
    const session = createCodingSession(
      sessionApi(() => new Promise((resolve) => (land = resolve))),
    );
    const runtime = composerRuntime();
    paste(
      loadComposer(runtime).CodingComposer(
        landingProps(session.getSnapshot().draft),
      ),
      png("late.png"),
    );
    await until(() => browser.started() === 1);
    session.selectProject("/project");
    const creating = session.startConversation();
    land({ id: "conversation", cwd: "/project" });
    assert.equal(await creating, true);
    const h = await harness();
    const props = {
      conversationId: "conversation",
      run: h.run,
      state: h.run.getSnapshot(),
      draft: session.getSnapshot().draft,
      canEdit: true,
      sendBlocked: null,
      inputRef: { current: null },
    };
    // A fresh composer for the created conversation: its gate comes from the draft.
    let send = sendButton(loadComposer(runtime).CodingComposer(props));
    assert.equal(send.props.disabled, true, "Send waits for the read");
    assert.match(String(send.props.title), /finish reading/);
    browser.release();
    await until(() => props.draft.getSnapshot().images.length === 1);
    send = sendButton(loadComposer(runtime).CodingComposer(props));
    assert.equal(send.props.disabled, undefined);
    assert.equal(props.draft.getSnapshot().images[0].filename, "late.png");
    h.run.detach();
  } finally {
    browser.restore();
  }
});

test("leaving a draft while an image is still read keeps no object URL alive and never moves the image", async () => {
  const browser = browserImages();
  try {
    const session = createCodingSession(
      sessionApi(async (cwd) => ({ id: "created", cwd })),
    );
    const abandoned = session.getSnapshot().draft;
    const runtime = composerRuntime();
    const landing = loadComposer(runtime);
    paste(landing.CodingComposer(landingProps(abandoned)), png("read.png"));
    await until(() => browser.started() === 1);
    browser.release();
    await until(() => abandoned.getSnapshot().images.length === 1);
    paste(landing.CodingComposer(landingProps(abandoned)), png("late.png"));
    await until(() => browser.started() === 2);
    assert.equal(await session.openConversation("saved"), true);
    const next = session.getSnapshot().draft;
    browser.release();
    await until(() => abandoned.getSnapshot().images.length === 2);
    assert.deepEqual(next.getSnapshot().images, [], "never another draft's");
    assert.deepEqual([...browser.live], [], "no object URL outlives its use");
  } finally {
    browser.restore();
  }
});

test("a slow mode command preserves a new draft and its attached image", async () => {
  const h = await harness();
  try {
    let finish!: () => void;
    const run = { ...h.run, getSnapshot: () => ({ ...h.run.getSnapshot(), commands: [] }), setMode: () => new Promise<void>((resolve) => { finish = resolve; }) };
    const draft = createInputDraft();
    draft.syncText("/build");
    draft.addImages([image("next-prompt")]);
    const pending = runRuntime.submitCodingDraft(run, "/build", draft, "queue");
    assert.equal(draft.getSnapshot().text, "");
    draft.syncText("next prompt");
    finish();
    await pending;
    assert.equal(draft.getSnapshot().text, "next prompt");
    assert.deepEqual(draft.getSnapshot().images.map((entry) => entry.id), ["next-prompt"]);
  } finally {
    h.run.detach();
  }
});

test("switching chats during preflight keeps rejected input with the original chat", async () => {
  const session = createCodingSession(sessionApi(async (cwd) => ({ id: "new", cwd })));
  await session.openConversation("conversation");
  const draft = session.getSnapshot().draft;
  const h = await harness({ draft });
  let release!: () => void;
  h.api.checkOverlap = () => new Promise((resolve) => {
    release = () => resolve({ cwd: "/saved", conversations: [] });
  });
  draft.addImages([image("photo")]);
  const sending = runRuntime.submitCodingDraft(h.run, "look", draft);
  await session.openConversation("other");
  h.run.detach();
  assert.notEqual(session.getSnapshot().draft, draft);
  await session.openConversation("conversation");
  const reopened = session.getSnapshot().draft;
  reopened.syncText("new typing");
  release();
  await sending;
  assert.deepEqual(h.calls, []);
  assert.equal(reopened.getSnapshot().text, "new typing");
  const input = reopened.getSnapshot().unsent?.[0];
  assert.equal(input?.text, "look");
  assert.equal(input.images?.[0].data, image("photo").data);
  reopened.clear();
  reopened.restore(input);
  assert.equal(reopened.getSnapshot().unsent?.length, 0);
  assert.equal(reopened.hasPendingSend(), false);
});

test("linked navigation during an overlap warning preserves the prompt and image", async () => {
  const session = createCodingSession(sessionApi(async (cwd) => ({ id: "new", cwd })));
  await session.openConversation("conversation");
  const draft = session.getSnapshot().draft;
  const h = await harness({ draft });
  h.api.checkOverlap = async () => ({ cwd: "/saved", conversations: [{ id: "b" }] });
  draft.addImages([image("photo")]);
  await runRuntime.submitCodingDraft(h.run, "first", draft);
  assert.equal(h.run.getSnapshot().overlapWarning?.text, "first");
  await session.openConversation("b", { linked: true });
  h.run.detach();
  await session.openConversation("conversation", { linked: true });
  const input = session.getSnapshot().draft.getSnapshot().unsent?.[0];
  assert.equal(input?.text, "first");
  assert.equal(input.images?.[0].data, image("photo").data);
  assert.deepEqual(h.calls, []);
});

test("leaving an overlap warning never overwrites newer typing", () => {
  const draft = createInputDraft();
  draft.syncText("second");
  draft.restore({ text: "first" });
  assert.equal(draft.getSnapshot().text, "second");
  draft.restore({ text: "third" });
  draft.clear();
  draft.restore(draft.getSnapshot().unsent![0]);
  assert.equal(draft.getSnapshot().text, "first");
  assert.deepEqual(draft.getSnapshot().unsent, [{ text: "third" }]);
});

test("a question arriving before overlap confirmation keeps the warning intact", async () => {
  const h = await harness();
  h.api.checkOverlap = async () => ({ cwd: "/project", conversations: [{ id: "other" }] });
  await h.run.send("first");
  await h.state([], { user_requests: [{
    id: "r", source: { kind: "main" },
    questions: [{ id: "q", prompt: "Proceed?", options: [], allow_multiple: false }],
  }] });
  assert.equal(await h.run.continueOverlap(), false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.run.getSnapshot().overlapWarning?.text, "first");
  h.run.detach();
});

test("interrupted work can continue only after model configuration settles", async () => {
  const h = await harness();
  await h.state([{ id: "r", status: "interrupted", submission_key: "prev" }]);
  const state = h.run.getSnapshot();
  assert.equal(runSession.codingCanContinue({ ...state, configuring: true }), false);
  assert.equal(runSession.codingCanContinue(state), true);
  h.run.detach();
});

test("Stop during image persistence keeps the undelivered follow-up", async () => {
  const images = deferredImages();
  const h = await harness({ images });
  await h.state([{ id: "r", status: "running", submission_key: "prev" }], { active_request: "r" });
  const sending = h.run.send("next", { images: [image("photo")] }, "queue");
  await until(() => images.started);
  await h.run.stop();
  await h.complete("r");
  assert.equal(h.run.getSnapshot().stopping, null);
  images.release();
  assert.equal(await sending, false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "next");
  assert.equal(h.storage.getItem(pendingSubmissionStorageKey("conversation")), null);
  h.run.detach();
});

test("native acceptance releases Send and a late rejection cannot touch the next prompt", async () => {
  const h = await harness();
  const submit = h.api.submit;
  let reject!: () => void;
  h.api.submit = () => new Promise((_, fail) => {
    reject = () => fail(Object.assign(new Error("late refusal"), { admissionRejected: true }));
  });
  const first = h.run.send("one");
  await until(() => Boolean(reject));
  await h.state([{ id: "r", status: "completed", submission_key: "key-a" }]);
  assert.equal(h.run.getSnapshot().submitting, false);
  h.api.submit = submit;
  h.holdSubmissions();
  const second = h.run.send("two");
  await until(() => h.calls.length === 1);
  reject();
  assert.equal(await first, true);
  assert.equal(h.run.getSnapshot().submitting, true);
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "key-b");
  h.release();
  assert.equal(await second, true);
  h.run.detach();
});

test("a late overlap refusal clears the reopened chat's pending key and keeps the input", async () => {
  const draft = createInputDraft();
  const h = await harness({ draft });
  let refuse!: () => void;
  h.api.submit = () => new Promise((_, reject) => {
    refuse = () => reject(new CodingOverlapError({ cwd: "/project", conversations: [{ id: "b" }] }));
  });
  const sending = h.run.send("check");
  await until(() => Boolean(refuse));
  h.run.detach();
  const reopened = await harness({ draft, storage: h.storage });
  assert.equal(reopened.run.getSnapshot().uncertainSubmission?.key, "key-a");
  assert.equal(await reopened.run.retrySubmission(), false);
  assert.deepEqual(reopened.calls, []);
  assert.match(reopened.run.getSnapshot().error ?? "", /still in progress/);
  refuse();
  assert.equal(await sending, false);
  assert.equal(reopened.run.getSnapshot().uncertainSubmission, null);
  assert.equal(reopened.run.getSnapshot().error, null);
  assert.equal(draft.getSnapshot().unsent?.[0].text, "check");
  reopened.run.detach();
});

test("retrying a saved image cannot send across a chat switch or completed Stop", async () => {
  for (const change of ["switch", "stop"]) {
    const images = memoryImageStorage();
    const h = await harness({ images });
    h.api.submit = async () => { throw new Error("Lost reply"); };
    await h.run.send("original", { images: [image("photo")] });
    h.run.detach();
    const reopened = await harness({ images, storage: h.storage });
    await reopened.state([{ id: "r", status: "running", submission_key: "other" }], { active_request: "r" });
    const read = images.get;
    let release!: () => void;
    images.get = async (name) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return read(name);
    };
    const retry = reopened.run.retrySubmission();
    if (change === "switch") reopened.run.detach();
    else {
      await reopened.run.stop();
      await reopened.complete("r");
    }
    release();
    assert.equal(await retry, false);
    assert.deepEqual(reopened.calls, []);
    assert.equal(reopened.run.getSnapshot().uncertainSubmission?.key, "key-a");
    reopened.run.detach();
  }
});

test("retry storage failure never marks uncertain images as unsent", async () => {
  const draft = createInputDraft();
  const images = memoryImageStorage();
  const h = await harness({ draft, images });
  h.api.submit = async () => { throw new Error("Lost reply"); };
  await h.run.send("one", { images: [image("photo")] });
  images.put = async () => { throw new Error("quota"); };
  assert.equal(await h.run.retrySubmission(), false);
  assert.equal(h.run.getSnapshot().uncertainSubmission?.key, "key-a");
  assert.equal(draft.getSnapshot().unsent, undefined);
  h.run.detach();
});

test("another tab's pending message leaves a new submission editable", async () => {
  const h = await harness();
  const key = pendingSubmissionStorageKey("conversation");
  await pendingSubmission.pendingSubmissionStore("conversation", () => h.storage)
    .save({ key: "other", text: "first" });
  const first = h.storage.getItem(key);
  assert.equal(await h.run.send("second"), false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.storage.getItem(key), first);
  assert.equal(h.run.getSnapshot().storageError, null);
  assert.equal(h.run.getSnapshot().rejectedSubmission?.text, "second");
  h.storage.removeItem(key);
  assert.equal(await h.run.send("second"), true);
  h.run.detach();
});

test("a send consumes its rich input at once; rejection keeps that exact input restorable", async () => {
  const h = await harness({ images: memoryImageStorage() });
  h.api.submit = async () => {
    throw Object.assign(new Error("Provider refused images"), {
      admissionRejected: true,
    });
  };
  const draft = createInputDraft();
  draft.syncText("look ", { start: 0, end: 0 });
  const { text } = draft.selectMention(
    { kind: "subagent", subagent: explorer },
    5,
    5,
  );
  draft.addImages([image("image-a")]);
  await codingRunAdapter(h.run.getSnapshot(), h.run, draft).onNew?.(
    message(text),
  );
  assert.deepEqual(draft.getSnapshot().images, []);
  const rejected = h.run.getSnapshot().rejectedSubmission;
  assert.ok(rejected);
  assert.deepEqual(rejected.subagent_mentions, [
    { name: "explorer", start: 5, end: 14 },
  ]);
  assert.equal(rejected.images?.length, 1);
  const restored = createInputDraft();
  restored.restore(rejected);
  assert.deepEqual(restored.input(text), {
    subagent_mentions: rejected.subagent_mentions,
    images: rejected.images,
  });
  h.run.detach();
});

function deferredImages(): PendingImageStore & {
  started: boolean;
  release(): void;
} {
  const inner = memoryImageStorage();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const store = {
    started: false,
    release: () => open(),
    async put(name: string, value: Parameters<PendingImageStore["put"]>[1]) {
      store.started = true;
      await gate;
      await inner.put(name, value);
    },
    get: inner.get,
    delete: inner.delete,
  };
  return store;
}

test("an account switch during an image write cannot restore the old owner's pending message", async () => {
  const images = deferredImages();
  const h = await harness({ images });
  const sending = h.run.send("Owner draft", {
    images: [{ mime_type: "image/png", data: btoa("owner-image") }],
  });
  await until(() => images.started);
  h.storage.setItem(BROWSER_ACCOUNT_KEY, "account:other:member");
  images.release();
  assert.equal(await sending, false);
  assert.deepEqual(h.calls, []);
  const key = pendingSubmissionStorageKey("conversation");
  assert.equal(h.storage.getItem(key), null);
  assert.equal(await images.get(key), null);
  h.run.detach();
});

for (const change of ["detach", "reconnect", "owner loss"] as const) {
  test(`${change} while image bytes are being persisted sends nothing and keeps the input`, async () => {
    const images = deferredImages();
    const h = await harness({ images });
    const extras = {
      subagent_mentions: [{ name: "explorer", start: 0, end: 9 }],
      images: [{ mime_type: "image/png", data: btoa("image-a") }],
    };
    const sending = h.run.send("@explorer look", extras);
    await until(() => images.started);
    if (change === "detach") h.run.detach();
    else if (change === "reconnect") h.run.connect();
    else h.run.requireRuntimeReopen();
    images.release();
    assert.equal(await sending, false);
    await settle();
    assert.deepEqual(h.calls, [], "zero HTTP after the view changed");
    const state = h.run.getSnapshot();
    assert.equal(
      state.uncertainSubmission,
      null,
      "known unsent, not uncertain",
    );
    assert.equal(
      h.storage.getItem(pendingSubmissionStorageKey("conversation")),
      null,
      "no stale delivery record claims an unsent prompt might be accepted",
    );
    assert.equal(state.rejectedSubmission?.text, "@explorer look");
    assert.deepEqual(state.rejectedSubmission, {
      text: "@explorer look",
      ...extras,
    });
    h.run.detach();
  });
}

test("image submissions use the same durable identity on plain HTTP", async (t) => {
  const extras = {
    images: [{ mime_type: "image/png", data: btoa("image-a") }],
  };
  const expected = await pendingSubmission.imageManifest(extras.images);
  t.mock.getter(globalThis.crypto, "subtle", () => undefined);
  const h = await harness({ images: memoryImageStorage() });
  assert.equal(await h.run.send("look at this", extras), true);
  assert.deepEqual(h.calls[0]?.images, extras.images);
  assert.deepEqual(await pendingSubmission.imageManifest(extras.images), expected);
  h.run.detach();
});

test("without durable image storage an image send fails closed and keeps its input; text still sends", async () => {
  // Node has no IndexedDB and no store is injected: production defaults apply.
  assert.equal(typeof indexedDB, "undefined");
  const h = await harness();
  const extras = {
    images: [{ mime_type: "image/png", data: btoa("image-a") }],
  };
  assert.equal(await h.run.send("look at this", extras), false);
  assert.equal(h.calls.length, 0);
  const state = h.run.getSnapshot();
  assert.match(
    state.error ?? "",
    /image storage is unavailable.*nothing was sent/i,
  );
  assert.equal(state.storageError, null, "text prompts are not blocked");
  assert.deepEqual(state.rejectedSubmission, {
    text: "look at this",
    ...extras,
  });
  assert.equal(
    h.storage.getItem(pendingSubmissionStorageKey("conversation")),
    null,
  );
  assert.equal(await h.run.send("text only", {}), true);
  assert.deepEqual(
    h.calls.map((call) => call.text),
    ["text only"],
  );
  h.run.detach();
});

test("the message typed before the conversation existed is sent once, only when the new owner accepts it", async () => {
  const runtime = {
    ...composerRuntime(),
    sent: 0,
    send() {
      this.sent++;
    },
  };
  const h = await harness();
  const draft = createInputDraft();
  draft.syncText("Build the parser");
  let consumed = 0;
  const props = {
    conversationId: "conversation",
    run: h.run,
    state: h.run.getSnapshot(),
    draft,
    canEdit: true,
    sendBlocked: "Reconnecting",
    inputRef: { current: null },
    autoSend: true,
    onAutoSent: () => consumed++,
  };
  const composer = loadComposer(runtime);
  composer.CodingComposer(props);
  assert.equal(runtime.sent, 0, "a blocked owner keeps the text for later");
  composer.CodingComposer({ ...props, sendBlocked: null });
  assert.equal(runtime.text, "Build the parser");
  assert.equal(runtime.sent, 1);
  assert.equal(consumed, 1);
  // The session clears the request; later renders never send again.
  composer.CodingComposer({ ...props, sendBlocked: null, autoSend: false });
  assert.equal(runtime.sent, 1);
  h.run.detach();
});

test("Enter on the landing starts the conversation instead of sending, and only with text and a folder", () => {
  const runtime = composerRuntime();
  const draft = createInputDraft();
  let started = 0;
  const enter = (props: Record<string, unknown>) => {
    let prevented = false;
    const input = find(
      loadComposer(runtime).CodingComposer({
        ...landingProps(draft),
        ...props,
        onStart: () => started++,
      } as Parameters<typeof Composer.CodingComposer>[0]),
      (element) => element.props["aria-label"] === "Code prompt",
    );
    assert.equal(input?.props.submitMode, "none");
    (input?.props.onKeyDown as (event: unknown) => void)({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {
        prevented = true;
      },
    });
    return prevented;
  };
  assert.equal(enter({ sendBlocked: null }), true);
  assert.equal(started, 0, "nothing typed yet");
  draft.syncText("Explore this project");
  assert.equal(enter({ sendBlocked: "Choose a project folder first." }), true);
  assert.equal(started, 0, "no folder chosen yet");
  assert.equal(enter({ sendBlocked: null }), true);
  assert.equal(started, 1);
});

for (const [chord, delivery] of [
  [{}, "queue"],
  [{ ctrlKey: true }, "steer"],
] as const)
  test(`Enter${"ctrlKey" in chord ? " with Ctrl" : ""} while a request runs sends the draft as a ${delivery} follow-up`, async () => {
    const runtime = composerRuntime();
    const sent: unknown[][] = [];
    const h = await harness();
    const draft = createInputDraft();
    draft.syncText("also update the docs");
    runtime.text = "also update the docs";
    const busyState = {
      ...h.run.getSnapshot(),
      native: { ...h.run.getSnapshot().native!, active_request: "running" },
    };
    const run = {
      ...h.run,
      send: async (...args: unknown[]) => {
        sent.push(args);
        return true;
      },
    };
    const input = find(
      loadComposer(runtime).CodingComposer({
        conversationId: "conversation",
        run,
        state: busyState,
        draft,
        canEdit: true,
        sendBlocked: null,
        inputRef: { current: null },
      } as Parameters<typeof Composer.CodingComposer>[0]),
      (element) => element.props["aria-label"] === "Code prompt",
    );
    let prevented = false;
    (input?.props.onKeyDown as (event: unknown) => void)({
      key: "Enter",
      shiftKey: false,
      ...chord,
      nativeEvent: { isComposing: false },
      preventDefault() {
        prevented = true;
      },
    });
    await until(() => sent.length === 1);
    assert.equal(prevented, true);
    assert.equal(sent[0][0], "also update the docs");
    assert.equal(sent[0][2], delivery);
    assert.equal(runtime.text, "", "the follow-up left the composer");
    assert.equal(draft.getSnapshot().text, "");
    h.run.detach();
  });

test("a slash command typed while a request runs is dispatched natively, not dropped", async () => {
  const runtime = composerRuntime();
  const sent: string[] = [];
  const h = await harness();
  const draft = createInputDraft();
  draft.syncText("/goal pause");
  runtime.text = "/goal pause";
  const busyState = {
    ...h.run.getSnapshot(),
    native: { ...h.run.getSnapshot().native!, active_request: "running" },
  };
  const run = {
    ...h.run,
    send: async (text: string) => {
      sent.push(text);
      return true;
    },
  };
  const input = find(
    loadComposer(runtime).CodingComposer({
      conversationId: "conversation",
      run,
      state: busyState,
      draft,
      canEdit: true,
      sendBlocked: null,
      inputRef: { current: null },
    } as Parameters<typeof Composer.CodingComposer>[0]),
    (element) => element.props["aria-label"] === "Code prompt",
  );
  let prevented = false;
  (input?.props.onKeyDown as (event: unknown) => void)({
    key: "Enter",
    shiftKey: false,
    nativeEvent: { isComposing: false },
    preventDefault() {
      prevented = true;
    },
  });
  await until(() => sent.length === 1);
  assert.equal(prevented, true);
  assert.deepEqual(sent, ["/goal pause"]);
  assert.equal(runtime.text, "", "the command left the composer");
  assert.equal(draft.getSnapshot().text, "");
  h.run.detach();
});

test("a local first message stays a draft if creation connects to a different route", async () => {
  const runtime = { ...composerRuntime(), send: () => assert.fail("unexpected send") };
  const h = await harness();
  const draft = createInputDraft();
  draft.syncText("private draft");
  let consumed = 0;
  loadComposer(runtime).CodingComposer({
    conversationId: "conversation", run: h.run, state: h.run.getSnapshot(),
    draft, canEdit: true, sendBlocked: null, inputRef: { current: null },
    autoSend: true, autoSendTarget: { provider: "studio-local", model: "m" },
    onAutoSent: () => consumed++,
  });
  assert.equal(consumed, 1);
  assert.equal(runtime.text, "private draft");
  h.run.detach();
});

test("a fresh plan waits for explicit Send if the owner changed after rendering", async () => {
  const runtime = { ...composerRuntime(), send: () => assert.fail("unexpected plan send") };
  const h = await harness();
  const draft = createInputDraft();
  draft.syncText("Implement the following reviewed plan.\n\nKeep this local.");
  const target = { provider: "studio-local", model: "Q4" };
  const current = h.run.getSnapshot();
  const rendered = {
    ...current,
    native: { ...current.native!, configuration: { ...current.native!.configuration, ...target } },
  };
  let consumed = 0;
  loadComposer(runtime).CodingComposer({
    conversationId: "conversation", run: h.run, state: rendered,
    draft, canEdit: true, sendBlocked: null, inputRef: { current: null },
    autoSend: true, autoSendTarget: target, onAutoSent: () => consumed++,
  });
  assert.equal(consumed, 1);
  assert.match(runtime.text, /Keep this local/);
  h.run.detach();
});
