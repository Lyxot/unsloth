// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import type * as Dialog from "../src/features/coding/model-handoff-dialog.tsx";
import type * as PlanDecision from "../src/features/coding/plan-decision.tsx";
import type * as Targets from "../src/features/coding/model-targets.ts";
import * as handoff from "../src/features/coding/model-handoff.ts";
import * as selection from "../src/features/coding/model-selection.ts";
import {
  loadWithStubs,
  stubJsxRuntime,
  type StubElement,
} from "./helpers/module-stubs.ts";

// A shallow renderer: local components run with shared hook slots; stubs stay elements.
type Hooked = { render: () => StubElement; rerender: () => StubElement };
let slots: unknown[] = [];
let cursor = 0;
const react = {
  useState<T>(initial: T | (() => T)) {
    const index = cursor++;
    if (!(index in slots))
      slots[index] =
        typeof initial === "function" ? (initial as () => T)() : initial;
    const set = (next: T | ((previous: T) => T)) => {
      slots[index] =
        typeof next === "function"
          ? (next as (previous: T) => T)(slots[index] as T)
          : next;
    };
    return [slots[index] as T, set] as const;
  },
  useRef<T>(current: T) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = { current };
    return slots[index];
  },
  useId: () => "id",
  useMemo: <T>(make: () => T) => make(),
  useEffect: () => {},
  useSyncExternalStore: <T>(_subscribe: unknown, snapshot: () => T) =>
    snapshot(),
};
const stubTypes = new Set<unknown>();
const stub = <T extends Record<string, unknown>>(module: T) => {
  for (const value of Object.values(module)) stubTypes.add(value);
  return module;
};
const named = (...names: string[]) =>
  stub(Object.fromEntries(names.map((name) => [name, function Stub() {}])));

function expand(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== "object" || !("props" in node)) return node;
  const element = node as StubElement;
  if (typeof element.type === "function" && !stubTypes.has(element.type))
    return expand((element.type as (props: unknown) => unknown)(element.props));
  const props: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(element.props))
    props[key] = key === "children" || isElement(value) ? expand(value) : value;
  return { type: element.type, props };
}
const isElement = (value: unknown) =>
  Boolean(value && typeof value === "object" && "props" in value);
function mount(
  Component: (props: never) => unknown,
  props: Record<string, unknown>,
): Hooked {
  slots = [];
  const render = () => {
    cursor = 0;
    return expand((Component as (p: unknown) => unknown)(props)) as StubElement;
  };
  return { render, rerender: render };
}
function findAll(
  node: unknown,
  match: (element: StubElement) => boolean,
): StubElement[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, match));
  if (!isElement(node)) return [];
  const element = node as StubElement;
  const nested = Object.values(element.props).flatMap((value) =>
    findAll(value, match),
  );
  return match(element) ? [element, ...nested] : nested;
}
const find = (node: unknown, match: (element: StubElement) => boolean) => {
  const [found] = findAll(node, match);
  assert.ok(found, "element not found");
  return found;
};
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!isElement(node)) return "";
  return text((node as StubElement).props.children);
}

const runSession = {
  reasons: {} as Record<string, string | null>,
  codingPlanDecisionReason: (_state: unknown, _plan: unknown, decision?: string) =>
    runSession.reasons[decision ?? "all"] ?? null,
  codingSendBlockedReason: () => null,
};
const calls: unknown[][] = [];
const draft = {
  snapshot: { text: "", images: [] as unknown[], documents: [] as unknown[], reading: [] as unknown[] },
  subscribe: () => () => {},
  getSnapshot: () => draft.snapshot,
};
let accept = true;
const sessionState = { draft, openingError: null as string | null };
const codingSession = {
  subscribe: () => () => {},
  getSnapshot: () => sessionState,
  async implementPlanWithModel(...args: unknown[]) {
    calls.push(["implementPlanWithModel", ...args]);
    return accept;
  },
  async handoff(...args: unknown[]) {
    calls.push(["handoff", ...args]);
    return accept;
  },
};
const targets = {
  providers: [],
  loaded: true,
  error: null,
  originName: "Qwen3.8-27B-GGUF · UD-Q4_K_XL",
};
const targetsModule = loadWithStubs<typeof Targets>(
  new URL("../src/features/coding/model-targets.ts", import.meta.url),
  {
    "@/features/chat": { useExternalProvidersStore: () => [] },
    react,
    "./api": { codingModelApi: {} },
    "./model-selection": selection,
  },
);
const common = {
  react,
  "react/jsx-runtime": stubJsxRuntime(),
  "lucide-react": named(
    "ArrowRight", "ChevronDown", "Ellipsis", "ListChecks", "LoaderCircle", "Pencil", "Shuffle",
  ),
  "@/components/ui/button": named("Button"),
  "./model-target-picker": named("ModelTargetPicker"),
  "./model-targets": { ...targetsModule, useCodingTargets: () => targets },
  "./run-session": runSession,
  "./shared-session": { codingSession },
  "./plan-model": { plainTitle: (title: string) => title.replaceAll("`", "") },
};
const { PlanDecisionPrompt } = loadWithStubs<typeof PlanDecision>(
  new URL("../src/features/coding/plan-decision.tsx", import.meta.url),
  { ...common, "./ui": named("NumberedOptionCard") },
);
const { ReplyMenu } = loadWithStubs<typeof Dialog>(
  new URL("../src/features/coding/model-handoff-dialog.tsx", import.meta.url),
  {
    ...common,
    "@/components/markdown/markdown-preview": named("MarkdownPreview"),
    "@/components/ui/dialog": named(
      "Dialog", "DialogContent", "DialogDescription", "DialogFooter", "DialogHeader", "DialogTitle",
    ),
    "@/components/ui/dropdown-menu": named("DropdownMenuItem"),
    "@/components/ui/non-modal-dropdown-menu": named("NonModalDropdownMenu"),
    "./model-handoff": handoff,
  },
);
const picker = common["./model-target-picker"].ModelTargetPicker;

const gguf = {
  provider: "studio-local",
  model: "inkling",
  name: "Inkling-2-Mini-GGUF · UD-Q4_K_M",
  providerName: "Studio local",
};
const plan = {
  id: "plan-1",
  revision: "r1",
  name: "Word count",
  status: "review_pending",
  markdown: "# Plan\n\nDo it.",
  clipped: false,
};
const state = (extra: Record<string, unknown> = {}) => ({
  viewingEarlier: false,
  connection: "connected",
  rows: [
    { kind: "user", text: "Add a word counter." },
    { kind: "assistant", text: "Here is the plan." },
  ],
  terminalPermissions: { kind: "ready", permissions: { terminal: "auto", edits: "allow", allowEditsUntilGoalEnds: false } },
  native: {
    info: { id: "c1", cwd: "/work" },
    configuration: { provider: "studio-local", model: "qwen", mode: "plan" },
    plan,
    active_request: null,
    requests: [],
    user_requests: [],
  },
  ...extra,
});

test("friendly names drop the quant and GGUF suffix; exact names keep both", () => {
  assert.equal(targetsModule.friendlyModelName(gguf.name), "Inkling-2-Mini");
  assert.equal(targetsModule.friendlyModelName("GPT-5.5"), "GPT-5.5");
  assert.equal(targetsModule.friendlyModelName("Qwen3 GGUF · Q8_0"), "Qwen3");
  assert.equal(
    targetsModule.exactTargetName(gguf),
    "Inkling-2-Mini-GGUF · UD-Q4_K_M · Studio local",
  );
});

type Option = { id: string; label: string; detail: string; trailing?: unknown };
function planDecision(source = state(), run: Record<string, unknown> = {}) {
  const view = mount(PlanDecisionPrompt, {
    decision: { kind: "plan", plan: { native: plan } },
    state: source,
    run,
  });
  let tree = view.render();
  const card = () => find(tree, (element) => Array.isArray(element.props.options));
  const options = () => card().props.options as Option[];
  return {
    options,
    card,
    rerender: () => {
      tree = view.rerender();
    },
    choose: (id: string) =>
      (card().props.onChoose as (option: Option, via: string) => void)(
        options().find((option) => option.id === id) as Option,
        "digit",
      ),
  };
}
let focused: string[] = [];
(globalThis as { document?: unknown }).document = {
  querySelector: (selector: string) => ({ focus: () => focused.push(selector) }),
};

test("plan decisions: implement here, implement in a fresh chat on any model, or keep planning", async () => {
  const decided: unknown[] = [];
  const source = state();
  const view = planDecision(source, {
    decidePlan: async (...args: unknown[]) => void decided.push(args),
  });
  assert.deepEqual(
    view.options().map(({ label, detail }) => [label, detail]),
    [
      ["Implement", "Build it here, in this chat"],
      ["Implement in a fresh chat", "Plan only, context cleared"],
      ["Keep planning", "Tell the agent what to change"],
    ],
  );
  const selector = view.options()[1].trailing as StubElement;
  assert.equal(selector.type, picker);
  assert.equal(selector.props.includeOrigin, true);
  assert.equal(selector.props.value, null);
  assert.equal(text(selector.props.children).trim(), "Change model");

  view.choose("implement");
  assert.deepEqual(decided, [[plan, "implement"]]);

  // A fresh chat starts on the current model unless another is chosen.
  view.choose("fresh_chat");
  assert.deepEqual(calls.pop(), [
    "implementPlanWithModel",
    source,
    plan,
    { provider: "studio-local", model: "qwen" },
  ]);
  (selector.props.onChange as (target: unknown) => void)(gguf);
  view.rerender();
  assert.equal(calls.length, 0);
  const chosen = view.options()[1].trailing as StubElement;
  assert.equal(text(chosen.props.children).trim(), "Inkling-2-Mini");
  view.choose("fresh_chat");
  assert.deepEqual(calls.pop(), [
    "implementPlanWithModel",
    source,
    plan,
    { provider: "studio-local", model: "inkling" },
  ]);

  // Keep planning sends nothing and puts the cursor in the prompt.
  focused = [];
  view.choose("keep_planning");
  assert.equal(calls.length, 0);
  assert.equal(decided.length, 1);
  assert.deepEqual(focused, [
    '[data-testid="coding-composer-surface"] textarea[aria-label="Code prompt"]',
  ]);
});

test("a plan that cannot be decided now offers only Keep planning, with the reason", () => {
  runSession.reasons.all = "Jump to latest to review the current plan before choosing an action.";
  try {
    const view = planDecision(state(), {});
    assert.deepEqual(
      view.options().map((option) => option.id),
      ["keep_planning"],
    );
    assert.match(text(view.card().props.children), /Jump to latest/);
  } finally {
    runSession.reasons.all = null;
  }
});

test("without a configured model there is no fresh chat to start", () => {
  const source = state();
  source.native.configuration = { provider: null, model: null, mode: "plan" } as never;
  assert.deepEqual(
    planDecision(source, {}).options().map((option) => option.id),
    ["implement", "keep_planning"],
  );
});

test("reply menu opens a read-first brief and hands off the reviewed text", async () => {
  const source = state();
  const view = mount(ReplyMenu, { state: source });
  let tree = view.render();
  const item = find(tree, (element) => element.props["data-testid"] === "coding-handoff");
  assert.equal(item.props.disabled, false);
  assert.match(text(item.props.children), /Hand off to another model…/);
  assert.equal(
    findAll(tree, (element) => element.props["data-testid"] === "coding-handoff-dialog").length,
    0,
  );

  (item.props.onSelect as () => void)();
  tree = view.rerender();
  const seed = handoff.handoffContext(source as never);
  // Rendered, not raw text, until Edit.
  const preview = find(tree, (element) => element.props["data-testid"] === "coding-handoff-brief");
  assert.equal(find(preview, (element) => "markdown" in element.props).props.markdown, seed);
  assert.equal(
    findAll(tree, (element) => element.type === "textarea").length,
    0,
  );
  const confirm = () =>
    find(tree, (element) => element.props["data-testid"] === "coding-handoff-confirm");
  assert.equal(confirm().props.disabled, true);
  assert.equal(confirm().props.title, "Choose the model to hand off to.");

  const target = find(tree, (element) => element.type === picker);
  assert.equal(target.props.includeOrigin, false);
  (target.props.onChange as (next: unknown) => void)(gguf);
  tree = view.rerender();
  assert.match(text(confirm().props.children), /Hand off to Inkling-2-Mini$/);
  draft.snapshot.documents.push({ filename: "current.md" });
  tree = view.rerender();
  assert.equal(confirm().props.disabled, true);
  draft.snapshot.documents.pop();
  tree = view.rerender();
  assert.equal(confirm().props.disabled, false);

  (find(tree, (element) => element.props["data-testid"] === "coding-handoff-edit").props
    .onClick as () => void)();
  tree = view.rerender();
  const editor = find(tree, (element) => element.type === "textarea");
  assert.equal(editor.props.value, seed);
  (editor.props.onChange as (event: unknown) => void)({
    currentTarget: { value: "Finish the word counter." },
  });
  tree = view.rerender();

  (confirm().props.onClick as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.pop(), [
    "handoff",
    source,
    { provider: "studio-local", model: "inkling" },
    "Finish the word counter.",
  ]);
});

test("a blocked handoff names its reason in the menu", () => {
  const view = mount(ReplyMenu, { state: state({ viewingEarlier: true }) });
  const item = find(view.render(), (element) => element.props["data-testid"] === "coding-handoff");
  assert.equal(item.props.disabled, true);
  assert.match(text(item.props.children), /Open the latest messages to hand off\./);
});

test("a refused handoff keeps the dialog open with the session's reason", async () => {
  accept = false;
  sessionState.openingError = "Mimir refused the new conversation.";
  try {
    const view = mount(ReplyMenu, { state: state() });
    let tree = view.render();
    (find(tree, (element) => element.props["data-testid"] === "coding-handoff").props
      .onSelect as () => void)();
    tree = view.rerender();
    (find(tree, (element) => element.type === picker).props.onChange as (
      next: unknown,
    ) => void)(gguf);
    tree = view.rerender();
    (find(tree, (element) => element.props["data-testid"] === "coding-handoff-confirm")
      .props.onClick as () => void)();
    await new Promise((resolve) => setImmediate(resolve));
    tree = view.rerender();
    assert.equal(calls.pop()?.[0], "handoff");
    const dialog = find(tree, (element) => element.props["data-testid"] === "coding-handoff-dialog");
    assert.match(
      text(find(dialog, (element) => element.props.role === "alert")),
      /Mimir refused the new conversation\./,
    );
  } finally {
    accept = true;
    sessionState.openingError = null;
  }
});

test("a subagent's model chip names its route as the catalog does, and hides an id the catalog cannot name", () => {
  const { modelChipName, routeOrigin } = targetsModule;
  const origin = routeOrigin("studio-local/unsloth/Qwen3.8-27B-GGUF");
  assert.deepEqual(origin, { provider: "studio-local", model: "unsloth/Qwen3.8-27B-GGUF" });
  assert.equal(modelChipName(targets, origin), "Qwen3.8-27B-GGUF");
  assert.equal(
    modelChipName({ loaded: false, originName: "unsloth/Qwen3.8-27B-GGUF" }, origin),
    null,
    "nothing while the catalog loads",
  );
  assert.equal(
    modelChipName({ loaded: true, originName: "unsloth/Qwen3.8-27B-GGUF" }, origin),
    null,
    "a route the catalog does not list shows no raw id",
  );
  assert.equal(routeOrigin("child-test-internal"), null);
  assert.equal(modelChipName(targets, null), null);
});
