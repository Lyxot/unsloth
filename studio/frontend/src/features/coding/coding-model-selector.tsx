// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { ModelFacts } from "@/features/model-picker/components/model-info";
import { useRunSettingsDock } from "@/features/chat/stores/run-settings-dock";
import { useSettingsDialogStore } from "@/features/settings/stores/settings-dialog-store";
import { fetchSystemInfo } from "@/hooks/use-system";
import {
  ModelInfo,
  RunSettingsBody,
  SidebarModelConfig,
  hubRepoIdFor,
  RunSettingsPanel,
  RunSettingsToggle,
  RunSettingsSection,
  residentModelConfig,
  type PendingModelDownload,
  useLoadAfterDownload,
} from "@/features/model-picker";
import type { LocalModelLoadOptions } from "./local-model-preload";
import { ComposerModelPicker } from "@/components/assistant-ui/composer-model-picker/composer-model-picker";
import {
  ComposerModelPickerContext,
  type ComposerModelPickerSource,
} from "@/components/assistant-ui/composer-model-picker/context";
import { getInventoryVersion, subscribeInventory } from "@/features/hub";
import {
  listModels,
  useExternalProvidersStore,
  wantsDownloadManagerStaging,
} from "@/features/chat";
import type {
  ModelOption,
  ModelSelectorChangeMeta,
} from "@/features/model-picker";
import { CodingLayoutHosts, ComposerFeedbackHost } from "./coding-layout-context";
import { InlineFeedback } from "./inline-feedback";
import { useCodingRunSettings, useRunSettingsHost } from "./run-settings-state";
import { useLocalModel } from "./use-local-model";
import {
  codingSelectionCatalog,
  enabledReasoning,
  findCodingModel,
  findLocalPickerChoice,
  findResidentLocalChoice,
  modelIdentity,
  studioConnectionBlockedReason,
} from "./model-selection";
import type {
  CodingConfiguration,
  CodingConfigurationChange,
  CodingProviderChoice,
} from "./model-selection";

export function CodingModelSelector({
  readCatalog,
  onSendBlockedChange,
  adoptResident = true,
  configuration,
  preparing,
  disabled,
  configuring,
  configure,
  side = "top",
}: {
  readCatalog: (
    refresh: boolean,
    signal: AbortSignal,
  ) => Promise<CodingProviderChoice[]>;
  onSendBlockedChange?: (reason: string | null) => void;
  adoptResident?: boolean;
  configuration: Pick<
    CodingConfiguration,
    "provider" | "model" | "reasoning" | "preserve_thinking"
  > | null;
  preparing?: Pick<CodingConfiguration, "provider" | "model"> | null;
  disabled: boolean;
  configuring: boolean;
  configure: (change: CodingConfigurationChange) => Promise<void>;
  /** As in New Chat: below a centered landing composer, above a docked one. */
  side?: "top" | "bottom";
}) {
  const [open, setOpen] = useState(false);
  const settings = useCodingRunSettings((state) => state.settings);
  const setSettingsOpen = useCodingRunSettings((state) => state.setOpen);
  const settingsOpen = settings === "open";
  const dockSlot = useRunSettingsDock((state) => state.slot);
  useRunSettingsHost();
  const hosts = useContext(CodingLayoutHosts);
  const feedbackHost = useContext(ComposerFeedbackHost);
  const [discoverModels, setDiscoverModels] = useState<ModelOption[]>([]);
  const [pendingDownload, setPendingDownload] =
    useState<PendingModelDownload | null>(null);
  const intent = useRef(0);
  const [resolving, setResolving] = useState<number | null>(null);
  const catalogRead = useRef(0);
  const [awaitingRoute, setAwaitingRoute] = useState<string | null>(null);
  const currentConfiguration = useRef(configuration);
  currentConfiguration.current = configuration;
  const lifetime = useRef<AbortController | null>(null);
  // `announce`: the user asked (opened the picker or pressed Retry), so a
  // failure is told once; background refreshes fail quietly and keep choices.
  const requestCatalog = useRef<(refresh: boolean, announce?: boolean) => void>(
    () => {},
  );
  const [result, setResult] = useState<{
    catalog: CodingProviderChoice[];
    loading: boolean;
    ready: boolean;
  }>({ catalog: [], loading: true, ready: false });
  const [applying, setApplying] = useState(false);
  const [problem, setProblem] = useState<{
    message: string;
    retry?: () => void;
    catalog?: boolean;
  } | null>(null);
  const fail = (message: string) => setProblem({ message });
  const feedback = problem && (
    <InlineFeedback
      message={problem.message}
      retry={problem.retry}
      dismiss={() => setProblem(null)}
    />
  );
  const read = useRef(readCatalog);
  read.current = readCatalog;
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void listModels(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) {
          setDiscoverModels(
            response.models.map((model) => ({
              id: model.id,
              name: model.name || model.id,
              isGguf: model.is_gguf,
            })),
          );
        }
      })
      .catch(() => {});
    let pending: boolean | null = null;
    let announcing = false;
    let running = false;
    async function drain() {
      if (running) return;
      running = true;
      while (pending !== null && !controller.signal.aborted) {
        const refresh = pending;
        const announce = announcing;
        pending = null;
        announcing = false;
        setResult((previous) => ({ ...previous, loading: true }));
        try {
          const revision = ++catalogRead.current;
          const catalog = await read.current(refresh, controller.signal);
          if (!controller.signal.aborted && revision === catalogRead.current) {
            setProblem((previous) => previous?.catalog ? null : previous);
            setResult({
              catalog,
              loading: pending !== null,
              ready: true,
            });
          }
        } catch (reason) {
          if (controller.signal.aborted) continue;
          const message =
            reason instanceof Error
              ? reason.message
              : "Models could not be loaded.";
          setResult((previous) => ({
            ...previous,
            loading: pending !== null,
          }));
          if (announce)
            setProblem({ message, catalog: true, retry: () => request(false, true) });
        }
      }
      running = false;
    }
    const request = (refresh: boolean, announce = false) => {
      if (controller.signal.aborted) return;
      pending = pending === true || refresh;
      announcing ||= announce;
      void drain();
    };
    requestCatalog.current = request;
    const unsubscribe = subscribeInventory(() => request(true));
    const unsubscribeConnections = useExternalProvidersStore.subscribe((state, previous) => {
      if (state.providers !== previous.providers) request(false);
    });
    request(getInventoryVersion() > 0);
    return () => {
      controller.abort();
      unsubscribe();
      unsubscribeConnections();
    };
  }, []);
  const disabledProviders = useExternalProvidersStore((state) => state.disabledProviders);
  const connections = useExternalProvidersStore((state) => state.providers);
  const savedConnection = (provider: string | undefined) =>
    connections.find((saved) => `studio-connection-${saved.id}` === provider);
  const selectionCatalog = useMemo(
    () => codingSelectionCatalog(
      result.catalog.filter(
        (provider) => !studioConnectionBlockedReason(provider.id, disabledProviders),
      ),
      (provider) =>
        connections.find((saved) => `studio-connection-${saved.id}` === provider)
          ?.providerType ?? provider,
    ),
    [result.catalog, disabledProviders, connections],
  );
  const models = useMemo(
    () =>
      [...selectionCatalog.values()].filter(
        (choice) => choice.provider !== "studio-local",
      ),
    [selectionCatalog],
  );
  const selected = findCodingModel(result.catalog, configuration);
  const connection = savedConnection(selected?.provider.id);
  const local = useLocalModel(
    configuration?.provider === "studio-local" ? configuration.model : null,
    () => requestCatalog.current(true),
    {
      loadFailed: (message, retry) => setProblem({ message, retry }),
      unloadFailed: fail,
    },
  );
  const localChoice =
    configuration?.provider === "studio-local"
      ? local.models.find((model) => model.id === configuration.model)
      : undefined;
  const localLoading =
    local.residency.state === "loading" ||
    (local.residency.state !== "loaded" &&
      preparing?.provider === "studio-local" &&
      preparing.provider === configuration?.provider &&
      preparing.model === configuration?.model);
  const localLoaded =
    configuration?.provider === "studio-local" &&
    Boolean(localChoice) &&
    local.residency.state === "loaded";
  // The resident estimate probes free memory while loaded. After Eject the
  // shared GPU cache can still count that model against the next load.
  const estimatingUnloaded =
    settingsOpen && Boolean(localChoice) && local.residency.state === "unloaded" &&
    !localLoading && !local.unloading;
  const [memoryRefreshed, setMemoryRefreshed] = useState(false);
  useEffect(() => {
    if (!estimatingUnloaded) {
      setMemoryRefreshed(false);
      return;
    }
    let active = true;
    void fetchSystemInfo({ refreshMemory: true }).then((info) => {
      if (active && info?.memory_refreshed) setMemoryRefreshed(true);
    });
    return () => { active = false; };
  }, [estimatingUnloaded]);
  const freeMemoryStale = estimatingUnloaded && !memoryRefreshed;
  // Session configuration can survive an unload; the picker follows residency.
  const pickerSelected =
    configuration?.provider === "studio-local" && !localLoaded && !localLoading
      ? undefined
      : selected;
  const preserveDefault = pickerSelected?.model.preserve_thinking;
  const identity =
    configuration?.provider === "studio-local"
      ? localLoaded || localLoading
        ? localChoice?.group
        : undefined
      : configuration?.provider && configuration.model
        ? modelIdentity(configuration.provider, configuration.model)
        : undefined;
  const levels =
    pickerSelected && pickerSelected.model.reasoning !== "unsupported"
      ? pickerSelected.model.reasoning.levels
      : [];
  const reasoningValue = pickerSelected
    ? (configuration?.reasoning ?? pickerSelected.model.default_reasoning ?? "")
    : "";
  const reasoningOn = enabledReasoning(pickerSelected?.model);
  const thinkingToggle = Boolean(
    localLoaded &&
      local.status?.supports_reasoning &&
      (local.status.reasoning_always_on ||
        local.status.reasoning_style === "enable_thinking"),
  );
  const catalogPending = result.loading && !result.ready;
  const blocked = disabled || configuring || applying || catalogPending;
  // A staged download leaves the existing route in place. Once a local
  // lookup starts, keep Send off that route until the new pick settles.
  const route = modelIdentity(configuration?.provider ?? "", configuration?.model ?? "");
  const sendBlocked = resolving !== null || applying || awaitingRoute === route
    ? "Waiting for the model change."
    : catalogPending
      ? "Waiting for models."
      : configuration?.model && !selected
        ? "The selected model is unavailable. Choose another model."
        : null;
  useEffect(() => {
    onSendBlockedChange?.(sendBlocked);
  }, [onSendBlockedChange, sendBlocked]);
  const adoptedResident = useRef<string | null>(null);
  useEffect(() => {
    adoptedResident.current = null;
    setAwaitingRoute(null);
    setProblem(null);
  }, [configuration?.provider, configuration?.model]);
  useEffect(() => {
    if (
      !adoptResident ||
      resolving !== null ||
      pendingDownload !== null ||
      local.error ||
      blocked ||
      !result.ready ||
      local.residency.state !== "unloaded" ||
      localLoading ||
      local.unloading ||
      (configuration?.provider && configuration.provider !== "studio-local")
    )
      return;
    const choice = findResidentLocalChoice(local.models, local.loadedModels);
    if (!choice) {
      adoptedResident.current = null;
      return;
    }
    if (
      !findCodingModel(result.catalog, {
        provider: "studio-local",
        model: choice.id,
      }) ||
      choice.id === configuration?.model ||
      adoptedResident.current === choice.id
    )
      return;
    adoptedResident.current = choice.id;
    // Automatic adoption is not a user action: on refusal the picker simply
    // stays unselected, with nothing announced.
    void configure({ provider: "studio-local", model: choice.id }).catch(
      () => {},
    );
  }, [
    adoptResident,
    resolving,
    pendingDownload,
    local.error,
    blocked,
    result.ready,
    result.catalog,
    local.residency.state,
    localLoading,
    local.unloading,
    local.models,
    local.loadedModels,
    configuration?.provider,
    configuration?.model,
    configure,
  ]);
  async function apply(
    change: CodingConfigurationChange,
    options: LocalModelLoadOptions = {},
  ) {
    if (blocked) return;
    setProblem(null);
    setApplying(true);
    try {
      await configure(change);
      // The HTTP acknowledgement can precede the ordered native state.
      // Keep the old route gated until the picker reflects the change.
      if (change.provider && change.model)
        setAwaitingRoute(modelIdentity(change.provider, change.model) === route ? null : route);
      if (change.provider === "studio-local" && change.model) {
        const inventory = local.models.filter(
          (model) => model.id === change.model,
        );
        const alreadyLoaded = findResidentLocalChoice(
          inventory,
          local.loadedModels,
        );
        if (!alreadyLoaded || options.forceReload || options.config != null)
          local.preload(change.model, options);
      }
    } catch (reason) {
      fail(
        reason instanceof Error
          ? reason.message
          : "The model selection was not confirmed.",
      );
    } finally {
      setApplying(false);
    }
  }

  async function pickLocal(
    id: string,
    meta: ModelSelectorChangeMeta,
    generation: number,
  ) {
    const signal = lifetime.current?.signal;
    const origin = currentConfiguration.current;
    const isCurrent = () =>
      generation === intent.current &&
      currentConfiguration.current?.provider === origin?.provider &&
      currentConfiguration.current?.model === origin?.model;
    if (!signal || signal.aborted || !isCurrent()) return;
    try {
      let choice = findLocalPickerChoice(local.models, id, meta);
      let catalog = result.catalog;
      if (
        !choice ||
        !findCodingModel(catalog, {
          provider: "studio-local",
          model: choice.id,
        })
      ) {
        setResolving(generation);
        const inventory = await local.refresh(signal);
        if (signal.aborted || !isCurrent()) return;
        choice = findLocalPickerChoice(inventory, id, meta);
        const revision = ++catalogRead.current;
        catalog = await read.current(true, signal);
        if (signal.aborted || !isCurrent()) return;
        if (revision !== catalogRead.current)
          throw new Error("The model catalog changed. Choose the model again.");
        setResult({ catalog, ready: true, loading: false });
      }
      if (!choice)
        throw new Error(
          "This model is not yet available in the local inventory. Refresh models once its download finishes.",
        );
      if (signal.aborted || !isCurrent()) return;
      if (
        !findCodingModel(catalog, {
          provider: "studio-local",
          model: choice.id,
        })
      ) {
        throw new Error(
          "This model is not available to Code in this project.",
        );
      }
      await apply({ provider: "studio-local", model: choice.id }, meta);
    } catch (reason) {
      if (!signal.aborted && isCurrent()) {
        fail(
          reason instanceof Error
            ? reason.message
            : "The model selection failed.",
        );
      }
    } finally {
      setResolving((current) => current === generation ? null : current);
    }
  }

  function pick(id: string, meta: ModelSelectorChangeMeta) {
    if (blocked) return;
    setProblem(null);
    const generation = ++intent.current;
    setResolving(null);
    setPendingDownload(null);
    if (meta.source === "external") {
      const choice = selectionCatalog.get(id);
      if (choice)
        void apply({ provider: choice.provider, model: choice.model });
    } else if (wantsDownloadManagerStaging({ id, ...meta })) {
      const origin = currentConfiguration.current;
      setPendingDownload({
        id,
        meta,
        originModel: String(generation),
        isCurrent: () =>
          generation === intent.current &&
          currentConfiguration.current?.provider === origin?.provider &&
          currentConfiguration.current?.model === origin?.model,
      });
    } else {
      void pickLocal(id, meta, generation);
    }
  }

  useLoadAfterDownload(
    pendingDownload,
    setPendingDownload,
    String(intent.current),
    (id, meta) => {
      if (pendingDownload?.isCurrent?.() !== true) return;
      void pickLocal(id, meta, Number(pendingDownload.originModel));
    },
    fail,
  );

  function unload(id?: string) {
    if (!localChoice && id === undefined) return;
    if (
      id !== undefined &&
      id !== localChoice?.group &&
      !local.loadedModels.some((model) => (model.checkpoint ?? model.id) === id)
    )
      return;
    ++intent.current;
    setResolving(null);
    setPendingDownload(null);
    setProblem(null);
    void local.unload(id === localChoice?.group ? undefined : id);
  }
  const modelInfoRepoId = localChoice ? hubRepoIdFor(localChoice.group) : null;
  const loadedConfig = useMemo(
    () => (local.status ? residentModelConfig(local.status) : null),
    [local.status],
  );
  const resident = useMemo(
    () => ({
      status: local.status,
      loading: local.residency.state === "loading",
      freeMemoryStale,
    }),
    [local.status, local.residency.state, freeMemoryStale],
  );
  const source: ComposerModelPickerSource = {
    feedback,
    resident,
    loadedModels: local.loadedModels,
    models: discoverModels,
    loraModels: [],
    externalModels: models,
    externalConnections: [],
    connectionSettingsId: (provider) => savedConnection(provider)?.id ?? null,
    onPick: pick,
    eject: unload,
    ejectAll: () => {
      ++intent.current;
      setResolving(null);
      setPendingDownload(null);
      setProblem(null);
      void local.unloadAll();
    },
    open: open && !disabled,
    onOpenChange: (next) => {
      setOpen(next && !blocked);
      if (!next) setProblem((previous) => previous?.catalog ? null : previous);
      // A reread with choices on hand stays quiet; an empty picker explains itself.
      if (next && !open && !blocked)
        requestCatalog.current(false, !result.ready);
    },
    configRequest: null,
    onConfigRequestAdopted: () => undefined,
    onFoldersChange: () => requestCatalog.current(true),
    onModelsChange: () => requestCatalog.current(true),
    deleteDisabled: blocked || localLoading || local.unloading,
    activeModelConfig: loadedConfig,
    loadedContextLength: local.status?.context_length ?? null,
    loaded: localLoaded,
    selection: {
      id: identity ?? "",
      ggufVariant: identity ? (localChoice?.quant ?? null) : null,
      loaded: localLoaded,
      placeholder: pickerSelected?.model.name ??
        (!adoptResident && localChoice && local.residency.state === "unloaded"
          ? selected?.model.name ?? "Select model"
          : "Select model"),
      config: loadedConfig,
      operation: catalogPending
        ? "catalog"
        : local.unloading
          ? "unloading"
          : localLoading
            ? "loading"
            : undefined,
    },
    runtimeControls: {
      disabled: blocked,
      openModelSettings: hosts.settingsPanel && !blocked ? (id) => {
        const current = currentConfiguration.current;
        if (
          lifetime.current?.signal.aborted ||
          !current?.provider || !current.model ||
          id !== modelIdentity(current.provider, current.model) ||
          !selectionCatalog.has(id)
        ) return;
        setOpen(false);
        setSettingsOpen(true);
      } : undefined,
      cancelLoad: localLoading ? local.cancelLoad ?? undefined : undefined,
      preserveThinking:
        preserveDefault != null
          ? {
              value: configuration?.preserve_thinking ?? preserveDefault,
              onChange: (preserve_thinking) => {
                void apply({
                  preserve_thinking,
                  ...(preserve_thinking &&
                  configuration?.provider === "studio-local" &&
                  reasoningValue === "off" &&
                  reasoningOn
                    ? { reasoning: reasoningOn }
                    : {}),
                });
              },
            }
          : undefined,
      reasoning: {
        thinking: thinkingToggle
          ? {
              enabled:
                local.status?.reasoning_always_on === true ||
                reasoningValue !== "off",
              lockedOn: local.status?.reasoning_always_on === true,
              onChange: (enabled) => {
                if (local.status?.reasoning_always_on || !reasoningOn) return;
                void apply({
                  reasoning: enabled ? reasoningOn : "off",
                  ...(!enabled && preserveDefault != null ? { preserve_thinking: false } : {}),
                });
              },
            }
          : undefined,
        levels: thinkingToggle ? [] : levels,
        value: reasoningValue,
        onChange: (reasoning) => {
          void apply({
            reasoning,
            ...(reasoning === "off" && preserveDefault != null &&
            configuration?.provider === "studio-local"
              ? { preserve_thinking: false }
              : {}),
          });
        },
      },
    },
  };
  const settingsModel = localChoice ? (
    <SidebarModelConfig
      resident={resident}
      modelId={localChoice.group}
      ggufVariant={localChoice.quant}
      isGguf={localChoice.is_gguf}
      isLora={localChoice.is_lora}
      isDiffusion={false}
      nativeContextLength={local.status?.native_context_length ?? null}
      loadedContextLength={local.status?.context_length ?? null}
      loadedConfig={loadedConfig}
      runDisabled={blocked || localLoading || local.unloading || local.residency.state === "checking"}
      onRun={(config) => {
        setProblem(null);
        local.preload(localChoice.id, { config, forceReload: localLoaded });
      }}
    />
  ) : selected ? (
    <div className="space-y-3 text-ui-13">
      <div>
        <div className="font-medium">{selected.model.name}</div>
        <div className="text-muted-foreground">{selected.provider.name}</div>
      </div>
      <ModelFacts facts={[
        ["Context window", selected.model.context_window?.toLocaleString() ?? "Not reported"],
        ["Max output tokens", selected.model.max_output_tokens?.toLocaleString() ?? "Not reported"],
      ]} />
      {connection && !connection.sharedByOwner && (
        <Button size="sm" variant="outline" onClick={() => useSettingsDialogStore.getState().openConnectionSettings(connection.id)}>
          Manage connection
        </Button>
      )}
    </div>
  ) : null;
  return (
    <>
      {!source.open && feedback && !problem?.catalog && feedbackHost &&
        createPortal(feedback, feedbackHost)}
      {hosts.settingsTrigger && (!settingsOpen || dockSlot) &&
        createPortal(
          <RunSettingsToggle
            pressed={settingsOpen}
            onOpen={() => setSettingsOpen(!settingsOpen)}
          />,
          hosts.settingsTrigger,
        )}
      {hosts.settingsPanel && settings !== "unopened" &&
        createPortal(
          <RunSettingsPanel
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            dockSlot={dockSlot}
          >
            <RunSettingsBody model={settingsModel}>
              {local.error ? (
                <p role="alert" className="py-3 text-ui-13 text-destructive">
                  {local.error}
                </p>
              ) : !localChoice && !selected ? (
                <p className="py-3 text-ui-13 text-muted-foreground">
                  Choose a model to see its settings.
                </p>
              ) : null}
              {modelInfoRepoId && (
                <RunSettingsSection label="Information">
                  <ModelInfo repoId={modelInfoRepoId} />
                </RunSettingsSection>
              )}
            </RunSettingsBody>
          </RunSettingsPanel>,
          hosts.settingsPanel,
        )}
      <ComposerModelPickerContext.Provider value={source}>
        <ComposerModelPicker side={side} />
      </ComposerModelPickerContext.Provider>
    </>
  );
}
