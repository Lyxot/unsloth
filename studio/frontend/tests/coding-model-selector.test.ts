// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import type * as Selector from "../src/features/coding/coding-model-selector.tsx";
import type { ComposerModelPickerSource } from "../src/components/assistant-ui/composer-model-picker/context.ts";
import * as downloadStaging from "../src/features/chat/utils/model-download-staging.ts";
import * as selection from "../src/features/coding/model-selection.ts";
import {
  loadWithStubs,
  stubJsxRuntime,
  type StubElement,
} from "./helpers/module-stubs.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type Feedback = { message: string; retry?: () => void; dismiss: () => void };

test("Retry clears only the previous feedback before retrying, and dismiss never retries", () => {
  const { InlineFeedback } = loadWithStubs<{ InlineFeedback: (props: Feedback) => StubElement }>(
    new URL("../src/features/coding/inline-feedback.tsx", import.meta.url),
    { "react/jsx-runtime": stubJsxRuntime(), "lucide-react": { X: "icon" } },
  );
  const events: string[] = [];
  const feedback = InlineFeedback({
    message: "Catalog unavailable",
    dismiss: () => events.push("dismiss"),
    retry: () => events.push("retry"),
  });
  const buttons = (feedback.props.children as StubElement[]).filter((child) => child.type === "button");
  const click = (button: StubElement) => (button.props.onClick as () => void)();
  click(buttons.find((button) => button.props.children === "Retry")!);
  assert.deepEqual(events, ["dismiss", "retry"]);
  click(buttons.find((button) => button.props["aria-label"] === "Dismiss message")!);
  assert.deepEqual(events, ["dismiss", "retry", "dismiss"]);
});

function feedbackProps(node: unknown): Feedback {
  const element = node as StubElement;
  assert.equal(element.type, "feedback");
  return element.props as Feedback;
}

type LocalModel = { id: string; group: string; quant: string | null; name: string };
type LocalStub = {
  error?: string | null;
  models: LocalModel[];
  cancelLoad?: (() => void) | null;
  residency: { state: string };
  status?: Partial<import("../src/features/chat/types/api.ts").InferenceStatusResponse>;
  loadedModels?: { id: string; checkpoint?: string; quant?: string | null }[];
  unloadAll?: () => Promise<void>;
  refresh?: (signal: AbortSignal) => Promise<LocalModel[]>;
  preload: (id: string) => void;
  unload: () => Promise<void>;
};
function mount(inventoryVersion = 0, local: LocalStub = { models: [], residency: { state: "unloaded" }, preload: () => {}, unload: async () => {} }) {
  const states: unknown[] = [];
  let cursor = 0;
  let effectCursor = 0;
  const effects: { callback: () => void | (() => void); deps: readonly unknown[];
    dirty: boolean; cleanup?: () => void }[] = [];
  function flushEffects() {
    for (const effect of effects) {
      if (!effect.dirty) continue;
      effect.dirty = false;
      effect.cleanup?.();
      effect.cleanup = effect.callback() || undefined;
    }
  }
  let inventoryChanged: (() => void) | undefined;
  let disabledProviders: { id: string }[] = [];
  let settingsHosts = false;
  const memoryReads: unknown[] = [];
  let runSettings: "unopened" | "open" | "closed" = "unopened";
  let managedConnection: string | undefined;
  let connectionsChanged: (() => void) | undefined;
  let download!: Parameters<typeof import("../src/features/model-picker/use-load-after-download.ts").useLoadAfterDownload>;
  let feedback: import("../src/features/coding/use-local-model.ts").LocalModelFeedback | undefined;
  const { CodingModelSelector } = loadWithStubs<typeof Selector>(
    new URL(
      "../src/features/coding/coding-model-selector.tsx",
      import.meta.url,
    ),
    {
      "@/features/hub": {
        getInventoryVersion: () => inventoryVersion,
        subscribeInventory(callback: () => void) {
          inventoryChanged = callback;
          return () => {
            inventoryChanged = undefined;
          };
        },
      },
      "react-dom": { createPortal: (element: StubElement) => element },
      "@/features/model-picker/components/model-info": { ModelFacts: "facts" },
      "@/features/settings/stores/settings-dialog-store": { useSettingsDialogStore: { getState: () => ({ openConnectionSettings: (id: string) => { managedConnection = id; } }) } },
      "@/features/model-picker": { SidebarModelConfig: "sidebar-config", RunSettingsBody: "settings-body", ModelInfo: "model-info", hubRepoIdFor: () => null, RunSettingsPanel: "settings-panel", RunSettingsToggle: "settings-toggle", RunSettingsSection: "settings-section", residentModelConfig: () => null, useLoadAfterDownload: (...args: typeof download) => { download = args; } },
      react: {
        useContext: (context: { initial: unknown }) => context.initial,
        useRef(initial: unknown) {
          const index = cursor++;
          if (states.length <= index) states.push({ current: initial });
          return states[index];
        },
        useState(initial: unknown) {
          const index = cursor++;
          if (states.length <= index) states.push(initial);
          return [
            states[index],
            (next: unknown) => {
              states[index] =
                typeof next === "function" ? next(states[index]) : next;
            },
          ];
        },
        useEffect: (callback: () => void | (() => void), deps: readonly unknown[]) => {
          const index = effectCursor++;
          const previous = effects[index];
          effects[index] = { callback, deps, cleanup: previous?.cleanup,
            dirty: !previous || previous.dirty || deps.some((value, i) => !Object.is(value, previous.deps[i])),
          };
        },
        useEffectEvent: (callback: unknown) => callback,
        useMemo: (callback: () => unknown) => callback(),
      },
      "react/jsx-runtime": stubJsxRuntime(),
      "@/components/assistant-ui/composer-model-picker/composer-model-picker": {
        ComposerModelPicker: "picker",
      },
      "@/components/assistant-ui/composer-model-picker/context": {
        ComposerModelPickerContext: { Provider: "provider" },
      },
      "@/components/ui/button": { Button: "button" },
      "@/hooks/use-system": {
        fetchSystemInfo: async (options: unknown) => {
          memoryReads.push(options);
          return { memory_refreshed: true };
        },
      },
      "./inline-feedback": { InlineFeedback: "feedback" },
      "lucide-react": { RefreshCw: "icon", CircleAlert: "alert-icon", X: "x-icon" },
      "./run-settings-state": {
        useCodingRunSettings: <T,>(select: (state: { settings: typeof runSettings; hosts: number; setOpen: (open: boolean) => void }) => T) =>
          select({ settings: runSettings, hosts: 0, setOpen: (open) => { runSettings = open ? "open" : "closed"; } }),
        useRunSettingsHost: () => {},
      },
      "@/features/chat/stores/run-settings-dock": { useRunSettingsDock: <T,>(select: (state: { slot: null }) => T) => select({ slot: null }) },
      "./coding-layout-context": { ComposerFeedbackHost: { initial: {} }, CodingLayoutHosts: { get initial() { return { settingsPanel: settingsHosts, settingsTrigger: settingsHosts, contextUsage: null }; } } },
      "./model-selection": selection,
      "./use-local-model": { useLocalModel: (_id: unknown, _loaded: unknown, reported: typeof feedback) => {
        feedback = reported;
        return { loadedModels: [], unloading: false, unloadAll: async () => {}, ...local, refresh: local.refresh ?? (async () => local.models) };
      } },
      "@/features/chat": { ...downloadStaging,
        useExternalProvidersStore: Object.assign((select: (s: { disabledProviders: { id: string }[]; providers: { id: string; providerType: string; sharedByOwner?: boolean }[] }) => unknown) => select({ disabledProviders, providers: [{id: "saved", providerType: "ollama"}, {id: "shared", providerType: "openrouter", sharedByOwner: true}] }), {
          getState: () => ({ disabledProviders }),
          subscribe(callback: (state: { providers: unknown[] }, previous: { providers: unknown[] }) => void) {
            connectionsChanged = () => callback({ providers: [] }, { providers: [] });
            return () => { connectionsChanged = undefined; };
          },
        }),
        listModels: async () => ({ models: [{ id: "org/fallback", name: "Fallback", is_gguf: true }] }) },
    },
  );
  return {
    render(props: Parameters<typeof CodingModelSelector>[0]) {
      cursor = 0;
      effectCursor = 0;
      const tree = CodingModelSelector(props) as unknown as StubElement;
      const children = tree.props.children as StubElement[];
      // Anything rendered besides the portals and the shared picker is a notice.
      const extra = children.filter(
        (child) => child && child.type !== "provider",
      );
      return {
        source: children.find((child) => child && child.type === "provider")!.props.value as ComposerModelPickerSource,
        notice: extra.length ? extra : null,
      };
    },
    download: () => download,
    enableSettingsHosts() { settingsHosts = true; },
    setSettings(open: boolean) { runSettings = open ? "open" : "closed"; },
    memoryReads,
    managedConnection: () => managedConnection,
    feedback: () => feedback!,
    connectionsChanged() { connectionsChanged?.(); },
    disable(...ids: string[]) { disabledProviders = ids.map((id) => ({ id })); },
    inventoryChanged() {
      inventoryChanged?.();
    },
    flushEffects,
    start() {
      flushEffects();
      return () => { for (const effect of effects) effect.cleanup?.(); };
    },
  };
}

test("Run settings shows the selected provider's limits and manages only Studio connections", async () => {
  const view = mount();
  view.enableSettingsHosts();
  const props = {
    readCatalog: async () => ["native", "studio-connection-saved", "studio-connection-shared"].map((id) => ({
      id, name: "Same provider label", models: [{ id: "model", api_model: "model", name: "Same model label",
        reasoning: "unsupported" as const, default_reasoning: null, context_window: id === "native" ? 1024 : 32768,
        max_output_tokens: id === "native" ? null : 2048 }],
    })),
    configuration: {provider: "studio-connection-saved", model: "model", reasoning: null},
    disabled: false, configuring: false, configure: async () => {},
  };
  const trigger = view.render(props).notice![0];
  const cleanup = view.start();
  await tick();
  const logos = Object.fromEntries(view.render(props).source.externalModels.map((row) => [row.providerId, row.providerType]));
  assert.deepEqual(logos, { native: "native", "studio-connection-saved": "ollama", "studio-connection-shared": "openrouter" });
  const settingsFor = view.render(props).source.connectionSettingsId;
  assert.deepEqual(["studio-connection-saved", "studio-connection-shared", "native"].map((id) => settingsFor?.(id)), ["saved", "shared", null]);
  (trigger.props.onOpen as () => void)();
  function details(provider: string) {
    const panel = view.render({...props, configuration: {...props.configuration, provider}}).notice![0];
    const body = panel.props.children as StubElement;
    const model = body.props.model as StubElement;
    return model.props.children as (StubElement | false)[];
  }
  const [, facts, manage] = details("studio-connection-saved");
  assert.ok(facts && manage);
  assert.deepEqual(Array.from(facts.props.facts as string[][], (pair) => Array.from(pair)), [["Context window", (32768).toLocaleString()], ["Max output tokens", (2048).toLocaleString()]]);
  (manage.props.onClick as () => void)();
  assert.equal(view.managedConnection(), "saved");
  const [, sharedFacts, sharedManage] = details("studio-connection-shared");
  assert.ok(sharedFacts && !sharedManage);
  const [, nativeFacts, nativeManage] = details("native");
  assert.ok(nativeFacts && !nativeManage);
  assert.equal((nativeFacts.props.facts as string[][])[1][1], "Not reported");
  cleanup();
});

test("Code row settings only open for the current routed model, including after a selection change", async () => {
  const view = mount();
  view.enableSettingsHosts();
  const props = {
    readCatalog: async () => ["A", "a"].map((id) => ({
      id, name: "Same provider", models: [{
        id: "model", name: "Same model", api_model: `api-${id}`, default_reasoning: null,
        reasoning: { levels: ["low", "high"] }, context_window: 8192, max_output_tokens: 256,
      }],
    })),
    configuration: { provider: "A", model: "model", reasoning: null },
    disabled: false, configuring: false, configure: async () => assert.fail("settings must not pick a model"),
  };
  view.render(props);
  const cleanup = view.start();
  await tick();
  view.render(props).source.onOpenChange(true);
  const { source } = view.render(props);
  const [first, second] = source.externalModels;
  assert.equal(first.runtimeInfo?.modelId, "api-A");
  assert.deepEqual(second.runtimeInfo, {
    modelId: "api-a", contextLength: 8192, maxOutputTokens: 256, reasoningLevels: ["low", "high"],
  });
  const settings = source.runtimeControls?.openModelSettings;
  assert.ok(settings);
  settings(second.id);
  assert.equal(view.render(props).source.open, true);
  const changed = { ...props, configuration: { ...props.configuration, provider: "a" } };
  view.render(changed);
  settings(first.id);
  assert.equal(view.render(changed).source.open, true);
  assert.equal(view.render({ ...changed, configuring: true }).source.runtimeControls?.openModelSettings, undefined);
  view.render(changed).source.runtimeControls?.openModelSettings?.(second.id);
  const result = view.render(changed);
  assert.equal(result.source.open, false);
  assert.equal(result.notice?.[0].type, "settings-panel");
  assert.equal(result.notice?.[0].props.open, true);
  assert.equal(result.source.selection?.id, second.id);
  cleanup();
});

test("shared composer selection keeps exact native IDs, default effort, and failed selection", async () => {
  const view = mount();
  const calls: selection.CodingConfigurationChange[] = [];
  const props = {
    readCatalog: async () =>
      ["first", "second"].map((id) => ({
        id,
        name: id,
        models: [
          {
            id: "same",
            name: "Friendly model",
            api_model: "unrelated:api",
            reasoning: { levels: ["low", "high"] },
            default_reasoning: "low",
          },
        ],
      })),
    configuration: { provider: "first", model: "same", reasoning: "high" },
    disabled: false,
    configuring: false,
    configure: async (change: selection.CodingConfigurationChange) => {
      calls.push(change);
      throw new Error("Native refused selection");
    },
  };
  assert.equal(view.render(props).source.runtimeControls?.disabled, true);
  const cleanup = view.start();
  await tick();
  const source = view.render(props).source;
  assert.equal(source.externalModels[0].name, "Friendly model");
  assert.deepEqual(source.runtimeControls?.reasoning.levels, ["low", "high"]);
  source.onPick(selection.modelIdentity("second", "same"), {
    source: "external",
    isLora: false,
  });
  await tick();
  assert.deepEqual(calls, [{ provider: "second", model: "same" }]);
  const after = view.render(props);
  assert.equal(
    after.source.selection?.id,
    selection.modelIdentity("first", "same"),
  );
  const refusal = feedbackProps(after.notice?.[0]);
  assert.equal(refusal.message, "Native refused selection");
  refusal.dismiss();
  assert.equal(view.render(props).notice, null);
  const blocked = view.render({ ...props, configuring: true }).source;
  blocked.runtimeControls?.reasoning.onChange("low");
  blocked.onPick(selection.modelIdentity("second", "same"), {
    source: "external",
    isLora: false,
  });
  assert.equal(calls.length, 1);
  if (typeof cleanup === "function") cleanup();
});

test("opening Coding and editing Studio connections reread the session catalog without rediscovery", async () => {
  const view = mount();
  let connections = ["Work", "native"];
  const reads: boolean[] = [];
  const props = {
    readCatalog: async (refresh: boolean) => {
      reads.push(refresh);
      return connections.map((name) => ({
        id: name === "native" ? name : "studio-connection-" + name,
        name,
        models: [{ id: "shared-model", name: "Shared model", api_model: "shared-model",
          reasoning: "unsupported" as const, default_reasoning: null }],
      }));
    },
    configuration: { provider: "studio-connection-Work", model: "shared-model", reasoning: null },
    disabled: false,
    configuring: false,
    configure: async () => { throw new Error("Refreshing must preserve the selection"); },
  };
  view.render(props);
  const cleanup = view.start();
  await tick();
  connections = ["Work", "Personal", "native"];
  view.render(props).source.onOpenChange(true);
  await tick();
  assert.deepEqual(view.render(props).source.externalModels.map((row) => row.providerName), connections);
  view.disable("Work");
  const disabled = view.render(props);
  assert.deepEqual(disabled.source.externalModels.map((row) => row.providerName), ["Personal", "native"]);
  // The Send gate and request status explain a blocked or missing selection.
  assert.equal(disabled.notice, null);
  view.disable();
  connections = ["Personal"];
  view.connectionsChanged();
  await tick();
  const after = view.render(props);
  assert.deepEqual(after.source.externalModels.map((row) => row.providerName), connections);
  assert.equal(after.notice, null);
  assert.equal(after.source.feedback, null);
  assert.deepEqual(reads, [false, false, false]);
  cleanup();
  view.connectionsChanged();
  assert.equal(reads.length, 3);
});

test("a late catalog response after disposal cannot populate the next folder", async () => {
  const view = mount();
  let resolve!: (value: selection.CodingProviderChoice[]) => void;
  const props = {
    readCatalog: () =>
      new Promise<selection.CodingProviderChoice[]>((done) => {
        resolve = done;
      }),
    configuration: null,
    disabled: false,
    configuring: false,
    configure: async () => {},
  };
  view.render(props);
  const cleanup = view.start();
  if (typeof cleanup === "function") cleanup();
  resolve([
    {
      id: "old",
      name: "Old",
      models: [
        {
          id: "model",
          name: "Old model",
          api_model: "old",
          reasoning: "unsupported",
          default_reasoning: null,
        },
      ],
    },
  ]);
  await tick();
  assert.deepEqual(view.render(props).source.externalModels, []);
});

test("inventory changes coalesce behind reads and keep the prior choices usable", async () => {
  const view = mount();
  const requests: {
    refresh: boolean;
    resolve: (catalog: selection.CodingProviderChoice[]) => void;
  }[] = [];
  const catalog: selection.CodingProviderChoice[] = [
    {
      id: "studio-local",
      name: "On Device",
      models: [
        {
          id: "local-hash",
          name: "Friendly model",
          api_model: "repo:Q4",
          reasoning: "unsupported",
          default_reasoning: null,
        },
      ],
    },
  ];
  const props = {
    readCatalog: (refresh: boolean) =>
      new Promise<selection.CodingProviderChoice[]>((resolve) =>
        requests.push({ refresh, resolve }),
      ),
    configuration: {
      provider: "studio-local",
      model: "local-hash",
      reasoning: null,
    },
    disabled: false,
    configuring: false,
    configure: async () => {
      throw new Error("Inventory must not configure a model");
    },
  };
  const initial = view.render(props);
  assert.equal(initial.source.selection?.placeholder, "Select model");
  assert.equal(initial.source.selection?.operation, "catalog");
  assert.equal(initial.source.runtimeControls?.disabled, true);
  assert.equal(initial.notice, null);
  const cleanup = view.start();
  initial.source.onOpenChange(true);
  assert.equal(view.render(props).source.open, false);
  assert.equal(requests.length, 1);
  requests[0].resolve(catalog);
  await tick();
  view.inventoryChanged();
  view.inventoryChanged();
  view.inventoryChanged();
  assert.deepEqual(
    requests.map((request) => request.refresh),
    [false, true],
  );
  const refreshing = view.render(props);
  assert.equal(refreshing.source.runtimeControls?.disabled, false);
  assert.equal(refreshing.source.selection?.operation, undefined);
  assert.equal(
    refreshing.source.selection?.placeholder,
    "Select model",
  );
  assert.equal(refreshing.notice, null);
  requests[1].resolve(catalog);
  await tick();
  assert.deepEqual(
    requests.map((request) => request.refresh),
    [false, true, true],
  );
  requests[2].resolve([]);
  await tick();
  assert.deepEqual(view.render(props).source.externalModels, []);
  assert.equal(
    view.render(props).source.selection?.id,
    "",
  );
  if (typeof cleanup === "function") cleanup();
  view.inventoryChanged();
  assert.equal(requests.length, 3);
});

test("opening Coding after an inventory change reconciles retained native choices", async () => {
  const view = mount(1);
  const requests: boolean[] = [];
  const props = {
    readCatalog: async (refresh: boolean) => {
      requests.push(refresh);
      return [];
    },
    configuration: null,
    disabled: false,
    configuring: false,
    configure: async () => {
      throw new Error("Inventory must not configure a model");
    },
  };
  view.render(props);
  const cleanup = view.start();
  await tick();
  assert.deepEqual(requests, [true]);
  assert.equal(view.render(props).source.runtimeControls?.disabled, false);
  if (typeof cleanup === "function") cleanup();
});

test("shared controls select exact inventory quant IDs and retain false preserve without awaiting preload", async () => {
  const preloads: string[] = [];
  let unloaded = 0;
  const view = mount(0, {
    models: ["Q4", "BF16"].map((quant) => ({ id: `exact-${quant}`, group: "repo", quant, name: quant })),
    residency: { state: "loaded" },
    preload: (id) => { preloads.push(id); },
    unload: async () => { unloaded++; },
  });
  const changes: selection.CodingConfigurationChange[] = [];
  const props = {
    readCatalog: async (): Promise<selection.CodingProviderChoice[]> => [{
      id: "studio-local", name: "On Device", models: ["Q4", "BF16"].map((quant) => ({
        id: `exact-${quant}`, name: quant, api_model: "unrelated-no-parsing",
        reasoning: "unsupported", default_reasoning: null, preserve_thinking: true,
      })),
    }],
    configuration: { provider: "studio-local", model: "exact-Q4", reasoning: null, preserve_thinking: false },
    disabled: false, configuring: false,
    configure: async (change: selection.CodingConfigurationChange) => { changes.push(change); },
  };
  view.render(props); view.start(); await tick();
  const source = view.render(props).source;
  assert.equal(source.selection?.loaded, true);
  assert.equal(source.runtimeControls?.preserveThinking?.value, false);
  assert.equal(source.selection?.id, "repo");
  assert.equal(source.selection?.ggufVariant, "Q4");
  source.onPick("repo", { source: "hub", isLora: false, isDownloaded: true, ggufVariant: "BF16" }); await tick();
  assert.deepEqual(changes, [{ provider: "studio-local", model: "exact-BF16" }]);
  assert.deepEqual(preloads, ["exact-BF16"]);
  view.render(props).source.runtimeControls?.preserveThinking?.onChange(false); await tick();
  assert.deepEqual(changes[1], { preserve_thinking: false });
  source.eject(); await tick(); assert.equal(unloaded, 1);
  assert.equal(view.render(props).source.runtimeControls?.disabled, false);
});

test("native preparation shows loading only for the selected local model without blocking selection", async () => {
  const view = mount();
  const props: Parameters<typeof Selector.CodingModelSelector>[0] = {
    readCatalog: async () => [],
    configuration: { provider: "studio-local", model: "a", reasoning: null },
    disabled: false,
    configuring: false,
    configure: async () => {},
  };
  view.render(props);
  view.start();
  await tick();
  const preparing = { provider: "studio-local", model: "a" };
  const same = view.render({ ...props, preparing }).source;
  assert.equal(same.selection?.operation, "loading");
  assert.equal(same.runtimeControls?.disabled, false);
  assert.equal(view.render({ ...props, preparing: { ...preparing, model: "b" } }).source.selection?.operation, undefined);
});

function localProps(configure: (change: selection.CodingConfigurationChange) => Promise<void>) {
  return {
    readCatalog: async (): Promise<selection.CodingProviderChoice[]> => [{
      id: "studio-local", name: "On Device", models: ["Q4", "Q8"].map((quant) => ({
        id: `exact-${quant}`, name: quant, api_model: "repo", reasoning: "unsupported", default_reasoning: null,
      })),
    }],
    configuration: { provider: "studio-local", model: "exact-Q4", reasoning: null },
    disabled: false, configuring: false, configure,
  };
}
const downloadedModels = ["Q4", "Q8"].map((quant) => ({ id: `exact-${quant}`, group: "repo", quant, name: quant }));

test("Run settings checks free memory after an unload without polling a hidden panel", async () => {
  const local: LocalStub = {
    models: downloadedModels, residency: { state: "loaded" }, preload() {}, unload: async () => {},
  };
  const view = mount(0, local);
  view.enableSettingsHosts();
  const props = localProps(async () => {});
  const update = () => { view.render(props); view.flushEffects(); };
  view.render(props);
  const cleanup = view.start();
  await tick();
  view.setSettings(true); update();
  assert.deepEqual(view.memoryReads, [], "the resident estimate already reads memory");
  local.residency.state = "unloaded";
  update(); update();
  assert.equal(view.render(props).source.resident?.freeMemoryStale, true);
  assert.deepEqual(view.memoryReads, [{ refreshMemory: true }]);
  await tick();
  assert.equal(view.render(props).source.resident?.freeMemoryStale, false);
  view.setSettings(false); update();
  local.residency.state = "loaded"; update();
  local.residency.state = "unloaded"; update();
  assert.equal(view.memoryReads.length, 1);
  view.setSettings(true); update();
  assert.equal(view.memoryReads.length, 2);
  assert.equal(view.render(props).source.resident?.freeMemoryStale, true);
  cleanup();
});
const localMeta = { source: "hub" as const, isLora: false, isDownloaded: true, ggufVariant: "Q8" };

test("local picker clears unloaded selections and restores controls only while loading or loaded", async () => {
  const preloads: string[] = [];
  const local: LocalStub = {
    models: downloadedModels,
    residency: { state: "unloaded" },
    preload: (id) => { preloads.push(id); },
    unload: async () => { local.residency.state = "unloaded"; },
  };
  const view = mount(0, local);
  const props = localProps(async () => {});
  view.render(props);
  const cleanup = view.start();
  await tick();
  const source = view.render(props).source;
  assert.equal(source.selection?.id, "");
  assert.equal(source.selection?.placeholder, "Select model");
  assert.equal(source.runtimeControls?.reasoning.value, "");
  assert.equal(source.runtimeControls?.preserveThinking, undefined);
  assert.equal(source.selection?.ggufVariant, null);
  assert.equal(source.selection?.loaded, false);
  assert.equal(source.loaded, false);
  assert.deepEqual(preloads, []);
  const preferred = view.render({ ...props, adoptResident: false }).source.selection;
  assert.equal(preferred?.placeholder, "Q4");
  assert.equal(preferred?.loaded, false);
  source.onPick("repo", { ...localMeta, ggufVariant: "Q4" });
  await tick();
  assert.deepEqual(preloads, ["exact-Q4"]);
  local.residency.state = "loading";
  assert.equal(view.render(props).source.selection?.id, "repo");
  assert.equal(view.render(props).source.selection?.ggufVariant, "Q4");
  assert.equal(view.render(props).source.selection?.operation, "loading");
  assert.equal(view.render(props).source.selection?.loaded, false);
  local.residency.state = "loaded";
  const resident = view.render(props).source;
  assert.equal(resident.selection?.loaded, true);
  resident.eject("repo");
  await tick();
  assert.equal(view.render(props).source.selection?.loaded, false);
  assert.equal(view.render(props).source.selection?.id, "");
  assert.equal(view.render(props).source.selection?.placeholder, "Select model");
  if (typeof cleanup === "function") cleanup();
});

test("cached model selection configures immediately and unload rejects a different model", async () => {
  let refreshes = 0;
  let unloads = 0;
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, { models: downloadedModels, residency: { state: "loaded" }, refresh: async () => { refreshes++; return downloadedModels; }, preload: () => {}, unload: async () => { unloads++; } });
  const props = localProps(async (change) => { changes.push(change); });
  view.render(props); view.start(); await tick();
  const source = view.render(props).source;
  source.onPick("repo", localMeta);
  assert.deepEqual(changes, [{ provider: "studio-local", model: "exact-Q8" }]);
  assert.equal(refreshes, 0);
  source.eject("another-repo");
  assert.equal(unloads, 0);
  source.eject("repo");
  assert.equal(unloads, 1);
});

test("download completion cannot replace a newer pick before React renders it", async () => {
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, { models: downloadedModels, residency: { state: "loaded" }, preload: () => {}, unload: async () => {} });
  const props = localProps(async (change) => { changes.push(change); });
  view.render(props); view.start(); await tick();
  view.render(props).source.onPick("remote", { ...localMeta, isDownloaded: false });
  const source = view.render(props).source;
  const pending = view.download()[0];
  const complete = view.download()[3];
  assert.equal(pending?.id, "remote");
  assert.equal(pending?.isCurrent?.(), true);
  source.onPick("repo", localMeta);
  assert.equal(pending?.isCurrent?.(), false);
  complete("remote", localMeta);
  await tick();
  assert.deepEqual(changes, [{ provider: "studio-local", model: "exact-Q8" }]);
});

test("download completion is discarded after native configuration changes", async () => {
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, { models: downloadedModels, residency: { state: "loaded" }, preload: () => {}, unload: async () => {} });
  const props = localProps(async (change) => { changes.push(change); });
  view.render(props); view.start(); await tick();
  view.render(props).source.onPick("remote", { ...localMeta, isDownloaded: false });
  view.render(props);
  const complete = view.download()[3];
  view.render({ ...props, configuration: { ...props.configuration, model: "exact-Q8" } });
  complete("remote", localMeta);
  await tick();
  assert.deepEqual(changes, []);
});

test("newly downloaded choices refresh native catalog before configuration", async () => {
  const order: string[] = [];
  const view = mount(0, { models: [], residency: { state: "unloaded" }, refresh: async () => { order.push("inventory"); return downloadedModels; }, preload: () => { order.push("preload"); }, unload: async () => {} });
  const props = localProps(async () => { order.push("configure"); });
  const read = props.readCatalog;
  props.readCatalog = async () => { order.push("catalog"); return read(); };
  view.render(props); view.start(); await tick();
  order.length = 0;
  view.render(props).source.onPick("repo", localMeta);
  await tick();
  assert.deepEqual(order, ["inventory", "catalog", "configure", "preload"]);
});

test("a connected model sharing a native local ID remains a connected identity", async () => {
  const view = mount(0, { models: downloadedModels, residency: { state: "loaded" }, preload: () => {}, unload: async () => {} });
  const props = { ...localProps(async () => {}), configuration: { provider: "connected", model: "exact-Q4", reasoning: null } };
  view.render(props); view.start(); await tick();
  const source = view.render(props).source;
  assert.equal(source.selection?.id, selection.modelIdentity("connected", "exact-Q4"));
  assert.equal(source.selection?.ggufVariant, null);
  assert.equal(source.selection?.loaded, false);
});

test("an inventory lookup cannot replace native configuration changed while it waited", async () => {
  let resolve!: (models: LocalModel[]) => void;
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, { models: [], residency: { state: "unloaded" }, refresh: () => new Promise((done) => { resolve = done; }), preload: () => {}, unload: async () => {} });
  const props = localProps(async (change) => { changes.push(change); });
  view.render(props); view.start(); await tick();
  view.render(props).source.onPick("repo", localMeta);
  view.render({ ...props, configuration: { ...props.configuration, model: "exact-Q8" } });
  resolve(downloadedModels);
  await tick();
  assert.deepEqual(changes, []);
});

test("only a load started from this picker offers Cancel", async () => {
  let cancelled = 0;
  const local: LocalStub = {
    models: downloadedModels,
    residency: { state: "loading" },
    preload: () => {},
    unload: async () => { throw new Error("Cancel must not eject a resident"); },
  };
  const view = mount(0, local);
  const props = localProps(async () => {});
  view.render(props); view.start(); await tick();
  const other = view.render(props).source;
  assert.equal(other.selection?.operation, "loading");
  assert.equal(other.runtimeControls?.cancelLoad, undefined);
  local.cancelLoad = () => { cancelled++; };
  view.render(props).source.runtimeControls?.cancelLoad?.();
  assert.equal(cancelled, 1);
  local.residency.state = "loaded";
  assert.equal(view.render(props).source.runtimeControls?.cancelLoad, undefined);
});

test("a restored local selection never exposes its native ID while inventory is loading", async () => {
  const view = mount();
  const props = localProps(async () => {});
  const first = view.render(props).source;
  assert.equal(first.selection?.id, "");
  assert.equal(first.selection?.placeholder, "Select model");
  view.start(); await tick();
  const catalogReady = view.render(props).source;
  assert.equal(catalogReady.selection?.id, "");
  assert.equal(catalogReady.selection?.placeholder, "Select model");
});

test("Coding supplies the server Discover fallback without changing Chat selection", async () => {
  const view = mount();
  const props = localProps(async () => {});
  view.render(props); view.start(); await tick();
  assert.deepEqual(view.render(props).source.models, [{ id: "org/fallback", name: "Fallback", isGguf: true }]);
});

test("shared picker receives every resident and ejects a non-selected model or all models", async () => {
  const targets: (string | undefined)[] = [];
  let all = 0;
  const residents = [
    { id: "repo", checkpoint: "repo", quant: "Q4" },
    { id: "other", checkpoint: "/models/other.gguf", quant: "Q8" },
  ];
  const view = mount(0, {
    models: downloadedModels,
    loadedModels: residents,
    residency: { state: "loaded" },
    preload: () => {},
    unload: async (id?: string) => { targets.push(id); },
    unloadAll: async () => { all++; },
  });
  const props = localProps(async () => {});
  view.render(props); view.start(); await tick();
  const source = view.render(props).source;
  assert.deepEqual(source.loadedModels, residents);
  assert.equal(source.deleteDisabled, false);
  source.eject("/models/other.gguf");
  source.eject();
  source.eject("missing");
  await tick();
  assert.deepEqual(targets, ["/models/other.gguf", undefined]);
  source.ejectAll(); await tick();
  assert.equal(all, 1);
});

test("the latest model action replaces the previous inline failure and only a load offers Retry", async () => {
  const view = mount(0, {
    models: downloadedModels,
    loadedModels: [{ id: "repo", checkpoint: "repo", quant: "Q4" }],
    residency: { state: "loaded" },
    preload: () => {},
    unload: async () => {},
  });
  const props = localProps(async () => {});
  view.render(props); view.start(); await tick();
  const refusal = "Unloading the model would interrupt a running Coding request. Stop it in Coding, then try again.";
  view.feedback().unloadFailed(refusal);
  const first = feedbackProps(view.render(props).notice?.[0]);
  assert.equal(first.message, refusal);
  assert.equal(first.retry, undefined);
  let retried = 0;
  view.feedback().loadFailed("Out of memory", () => { retried++; });
  const errors = view.render(props).notice;
  assert.equal(errors?.length, 1);
  const load = feedbackProps(errors?.[0]);
  assert.equal(load.message, "Out of memory");
  load.dismiss();
  load.retry?.();
  assert.equal(retried, 1);
  const after = view.render(props);
  assert.equal(after.notice, null);
});

test("a failed catalog read offers Retry inside an empty picker, and stays quiet in the background", async () => {
  const view = mount();
  let fail = true;
  let reads = 0;
  const props = {
    readCatalog: async () => {
      reads++;
      if (fail) throw new Error("Catalog offline");
      return [{ id: "native", name: "native", models: [] }];
    },
    configuration: { provider: "native", model: "gone", reasoning: null },
    disabled: false,
    configuring: false,
    configure: async () => {},
  };
  view.render(props); view.start(); await tick();
  view.inventoryChanged(); await tick();
  assert.equal(reads, 2);
  assert.equal(view.render(props).source.feedback, null, "startup and refresh failures are quiet");
  assert.equal(view.render(props).source.selection?.operation, undefined);
  assert.equal(view.render(props).source.runtimeControls?.disabled, false);
  assert.equal(view.render(props).notice, null);
  view.render(props).source.onOpenChange(true);
  await tick();
  const empty = view.render(props);
  const problem = feedbackProps(empty.source.feedback);
  assert.equal(problem.message, "Catalog offline");
  assert.equal(empty.notice, null, "the composer does not repeat the open picker's message");
  fail = false;
  problem.retry?.();
  await tick();
  assert.equal(reads, 4);
  assert.equal(view.render(props).source.feedback, null);
  // A reread while choices are on hand is never announced.
  fail = true;
  view.render(props).source.onOpenChange(false);
  view.render(props).source.onOpenChange(true);
  await tick();
  assert.equal(view.render(props).source.feedback, null);
  assert.equal(view.render(props).notice, null);
});

test("toggle-only thinking and preserve thinking use the same coupled controls as Chat", async () => {
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, {
    models: downloadedModels, residency: { state: "loaded" },
    status: { supports_reasoning: true, reasoning_style: "enable_thinking", reasoning_always_on: false },
    preload: () => {}, unload: async () => {},
  });
  const props = { ...localProps(async (change) => { changes.push(change); }),
    readCatalog: async (): Promise<selection.CodingProviderChoice[]> => [{
      id: "studio-local", name: "Local", models: [{ id: "exact-Q4", name: "Q4", api_model: "repo",
        default_reasoning: "high", reasoning: { levels: ["off", "high"] }, preserve_thinking: true }],
    }],
  };
  view.render(props); view.start(); await tick();
  const controls = view.render(props).source.runtimeControls;
  assert.deepEqual(controls?.reasoning.levels, []);
  assert.equal(controls?.reasoning.thinking?.enabled, true);
  controls?.reasoning.thinking?.onChange(false); await tick();
  assert.deepEqual(changes[0], { reasoning: "off", preserve_thinking: false });
  const off = view.render({ ...props, configuration: { ...props.configuration, reasoning: "off" } }).source.runtimeControls;
  assert.equal(off?.reasoning.thinking?.enabled, false);
  off?.preserveThinking?.onChange(true); await tick();
  assert.deepEqual(changes[1], { preserve_thinking: true, reasoning: "high" });
});

test("turning thinking off omits preservation on models without that control", async () => {
  for (const toggle of [true, false]) {
    const changes: selection.CodingConfigurationChange[] = [];
    const view = mount(0, {
      models: downloadedModels, residency: { state: "loaded" },
      status: toggle ? { supports_reasoning: true, reasoning_style: "enable_thinking", reasoning_always_on: false } : undefined,
      preload: () => {}, unload: async () => {},
    });
    const props = { ...localProps(async (change) => { changes.push(change); }),
      readCatalog: async (): Promise<selection.CodingProviderChoice[]> => [{
        id: "studio-local", name: "Local", models: [{ id: "exact-Q4", name: "Q4", api_model: "repo",
          default_reasoning: "high", reasoning: { levels: ["off", "high"] }, preserve_thinking: null }],
      }],
    };
    view.render(props); view.start(); await tick();
    const reasoning = view.render(props).source.runtimeControls?.reasoning;
    if (toggle) reasoning?.thinking?.onChange(false);
    else reasoning?.onChange("off");
    await tick();
    assert.deepEqual(changes, [{ reasoning: "off" }]);
  }
});

test("selecting an already resident quant configures Mimir without another load", async () => {
  const preloads: string[] = [];
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, {
    models: downloadedModels, loadedModels: [{ id: "repo", checkpoint: "repo", quant: "Q8" }],
    residency: { state: "unloaded" }, preload: (id) => { preloads.push(id); }, unload: async () => {},
  });
  const props = localProps(async (change) => { changes.push(change); });
  view.render(props); view.start(); await tick();
  view.render(props).source.onPick("repo", localMeta); await tick();
  assert.deepEqual(changes, [{ provider: "studio-local", model: "exact-Q8" }]);
  assert.deepEqual(preloads, []);
  view.render(props).source.onPick("repo", { ...localMeta, forceReload: true }); await tick();
  assert.deepEqual(preloads, ["exact-Q8"]);
});

test("a pending selected-model status never adopts the first of multiple residents", async () => {
  const changes: selection.CodingConfigurationChange[] = [];
  const local: LocalStub = {
    models: downloadedModels,
    loadedModels: ["Q4", "Q8"].map((quant) => ({ id: "repo", checkpoint: "repo", quant })),
    residency: { state: "loaded" },
    preload: () => { throw new Error("Resident selection must not load again"); },
    unload: async () => {},
  };
  const props = localProps(async (change) => { changes.push(change); });
  const view = mount(0, local);
  view.render(props); const cleanup = view.start(); await tick();
  const initial = view.render(props); view.flushEffects();
  initial.source.onPick("repo", localMeta); await tick();
  assert.deepEqual(changes, [{ provider: "studio-local", model: "exact-Q8" }]);
  local.residency.state = "checking";
  const next = { ...props, configuration: { ...props.configuration, model: "exact-Q8" } };
  view.render(next); view.flushEffects(); await tick();
  assert.equal(changes.length, 1, "waiting for Q8 must not configure Q4");
  local.residency.state = "loaded";
  const settled = view.render(next); view.flushEffects(); await tick();
  assert.equal(settled.source.selection?.ggufVariant, "Q8");
  assert.equal(changes.length, 1);
  // An open conversation keeps its selected target even if another model is resident.
  local.residency.state = "unloaded";
  local.loadedModels = [{ id: "repo", checkpoint: "repo", quant: "Q4" }];
  const pinned = { ...next, adoptResident: false };
  view.render(pinned); view.flushEffects(); await tick();
  assert.equal(changes.length, 1);
  view.render(next); view.flushEffects(); await tick();
  assert.deepEqual(changes[1], { provider: "studio-local", model: "exact-Q4" });
  cleanup();
});

test("adoption can return to a previous resident after repeated explicit selection changes", async () => {
  const changes: selection.CodingConfigurationChange[] = [];
  const local: LocalStub = {
    models: downloadedModels,
    loadedModels: ["Q4", "Q8"].map((quant) => ({ id: "repo", checkpoint: "repo", quant })),
    residency: { state: "unloaded" }, preload: () => {}, unload: async () => {},
  };
  const base = localProps(async (change) => { changes.push(change); });
  const view = mount(0, local);
  const empty = { ...base, configuration: null };
  view.render(empty); const cleanup = view.start(); await tick();
  view.render(empty); view.flushEffects(); await tick();
  assert.deepEqual(changes, [{ provider: "studio-local", model: "exact-Q4" }]);
  for (let cycle = 0; cycle < 2; cycle++) {
    local.residency.state = "loaded";
    view.render(base); view.flushEffects();
    const second = { ...base, configuration: { ...base.configuration, model: "exact-Q8" } };
    view.render(second); view.flushEffects();
    local.residency.state = "unloaded";
    local.loadedModels = [{ id: "repo", checkpoint: "repo", quant: "Q4" }];
    view.render(second); view.flushEffects(); await tick();
    assert.equal(changes.length, cycle + 2, "a new selection must release the old adoption guard");
    assert.deepEqual(changes.at(-1), { provider: "studio-local", model: "exact-Q4" });
  }
  cleanup();
});

test("ejecting a sibling GGUF copy preserves its quant-qualified target", async () => {
  const targets: (string | undefined)[] = [];
  const view = mount(0, {
    models: downloadedModels.map((model) => ({ ...model, group: "org/repo" })),
    loadedModels: ["Q4", "Q8"].map((quant) => ({
      id: "repo", checkpoint: `org/repo:${quant}`, quant,
    })),
    residency: { state: "loaded" },
    preload: () => {},
    unload: async (target?: string) => { targets.push(target); },
  });
  const props = localProps(async () => {});
  view.render(props); view.start(); await tick();
  const source = view.render(props).source;
  source.eject("org/repo:Q8");
  source.eject();
  assert.deepEqual(targets, ["org/repo:Q8", undefined]);
});

test("a local lookup holds Send on a connected route and a later pick supersedes it", async () => {
  let finish!: (models: LocalModel[]) => void;
  const changes: selection.CodingConfigurationChange[] = [];
  const view = mount(0, {
    models: [], residency: { state: "unloaded" },
    refresh: () => new Promise((resolve) => { finish = resolve; }),
    preload: () => {}, unload: async () => {},
  });
  const base = localProps(async (change) => { changes.push(change); });
  const [local] = await base.readCatalog();
  const remote = { ...local, id: "remote" };
  let catalog = [local, remote];
  const gates: (string | null)[] = [];
  const props = {
    ...base,
    readCatalog: async () => catalog,
    configuration: { ...base.configuration, provider: "remote" },
    onSendBlockedChange: (reason: string | null) => gates.push(reason),
  };
  const render = () => {
    const { source } = view.render(props);
    view.flushEffects();
    return source;
  };
  render();
  await tick();
  render().onPick("repo", localMeta);
  assert.equal(gates.at(-1), null);
  const waiting = render();
  assert.match(gates.at(-1) ?? "", /model change/);
  waiting.onPick(selection.modelIdentity("remote", "exact-Q8"), { source: "external", isLora: false });
  await tick();
  render();
  assert.match(gates.at(-1) ?? "", /model change/, "HTTP alone cannot release the old route");
  props.configuration = { ...props.configuration, model: "exact-Q8" };
  render();
  assert.equal(gates.at(-1), null);
  finish(downloadedModels);
  await tick();
  assert.deepEqual(changes, [{ provider: "remote", model: "exact-Q8" }]);
  catalog = [local];
  view.inventoryChanged();
  await tick();
  render();
  assert.match(gates.at(-1) ?? "", /unavailable/, "same local ID cannot replace a missing remote route");
});

test("a failed local load keeps its exact quant when another resident is discovered", async () => {
  const changes: selection.CodingConfigurationChange[] = [];
  const props = localProps(async (change) => { changes.push(change); });
  const view = mount(0, {
    models: downloadedModels,
    loadedModels: [{ id: "repo", checkpoint: "repo", quant: "Q8" }],
    residency: { state: "unloaded" },
    error: "Q4 failed to load",
    preload: () => {},
    unload: async () => {},
  });
  view.render(props);
  const cleanup = view.start();
  await tick();
  view.render(props);
  view.flushEffects();
  view.inventoryChanged();
  await tick();
  view.render(props);
  view.flushEffects();
  assert.deepEqual(changes, []);
  cleanup();
});
