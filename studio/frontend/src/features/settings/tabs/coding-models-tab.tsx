// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import "@/i18n/en/surfaces";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useChatPreferencesStore, useExternalProvidersStore } from "@/features/chat";
import {
  exactTargetName,
  enabledReasoning,
  findCodingModel,
  ModelTargetPicker,
  readCodingCatalog,
  readCodingProfile,
  saveCodingProfile,
  type CodingProfile,
  type CodingProfilePatch,
  type CodingSelection,
  readSummaryTarget,
  sameTarget,
  saveSummaryTarget,
  studioConnectionBlockedReason,
  type CodingProviderChoice,
  type SummaryTarget,
} from "@/features/coding";
import { PERMISSION_MODE_OPTIONS } from "@/features/chat/permission-mode-select";
import { codingMaintenance, codingSession } from "@/features/coding/shared-session";
import { useT } from "@/i18n";
import { ChevronDown } from "lucide-react";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { SettingsPageHeader } from "../coding-agent/coding-reach-view";
import { FollowUpSettingsRow } from "../components/composer-settings";
import { SettingsRow } from "../components/settings-row";
import { SettingsSection } from "../components/settings-section";
import { settingsLeaveGuardRef } from "../settings-leave-guard";

type SaveState = { saving: boolean; setSaving: (saving: boolean) => void };

export function CodingModelsTab() {
  const t = useT();
  const startingMode = useChatPreferencesStore((s) => s.codingStartingMode);
  const setStartingMode = useChatPreferencesStore((s) => s.setCodingStartingMode);
  const [attempt, retry] = useState(0);
  const [saving, setSaving] = useState(false);
  const catalog = useCatalog(null, attempt);
  const reload = () => retry(attempt + 1);
  useEffect(() => {
    if (!saving) return;
    const waitForReadback = () => {};
    settingsLeaveGuardRef.current = waitForReadback;
    return () => {
      if (settingsLeaveGuardRef.current === waitForReadback)
        settingsLeaveGuardRef.current = null;
    };
  }, [saving]);
  return (
    <div className="settings-page">
      <SettingsPageHeader
        title={t("settings.codingAgent.models.title")}
        description={t("settings.codingAgent.models.description")}
      />
      <SettingsSection title={t("settings.codingAgent.models.general")}>
        <PreferredModelRow catalog={catalog} attempt={attempt} retry={reload} saving={saving} />
        <SettingsRow label={t("settings.codingAgent.models.startingMode")}>
          <Select value={startingMode} onValueChange={(value) => {
            if (value === "build" || value === "plan") setStartingMode(value);
          }}>
            <SelectTrigger size="sm" aria-label={t("settings.codingAgent.models.startingMode")}><SelectValue /></SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="build">{t("settings.codingAgent.models.build")}</SelectItem>
              <SelectItem value="plan">{t("settings.codingAgent.models.plan")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
        <FollowUpSettingsRow description={t("settings.codingAgent.models.followUpScope")} />
      </SettingsSection>
      <SettingsSection
        title={t("settings.codingAgent.profile.title")}
        description={t("settings.codingAgent.profile.scope")}
      >
        <ProfileRows saving={saving} setSaving={setSaving} />
      </SettingsSection>
      <ProjectPermissionDefaults />
      <SettingsSection title={t("settings.codingAgent.models.section")}>
        <SummaryModelRow key={attempt} catalog={catalog} retry={reload} saving={saving} setSaving={setSaving} />
      </SettingsSection>
    </div>
  );
}

function ProjectPermissionDefaults() {
  const t = useT();
  const { projectPermissions, pending } = useSyncExternalStore(codingSession.subscribe, codingSession.getSnapshot);
  const { status } = useSyncExternalStore(codingMaintenance.subscribe, codingMaintenance.getSnapshot);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void codingMaintenance.refresh();
  }, []);
  useEffect(() => {
    if (status?.setup?.state === "checking") return codingMaintenance.poll({ ready: false });
  }, [status?.setup?.state]);
  const disabled = pending?.operation === "create";
  const save = (change: Partial<typeof projectPermissions>) => {
    setFailed(!codingSession.saveProjectPermissions(change));
  };
  const terminal = t("settings.codingAgent.permissions.terminal");
  const edits = t("settings.codingAgent.permissions.edits");
  return (
    <SettingsSection
      title={t("settings.codingAgent.permissions.title")}
      description={t("settings.codingAgent.permissions.description")}
    >
      <SettingsRow label={terminal} description={t("settings.codingAgent.permissions.scope")}>
        <Select
          value={projectPermissions.terminalMode}
          disabled={disabled || status?.terminal_permissions !== "available"}
          onValueChange={(terminalMode) => {
            if (terminalMode === "ask" || terminalMode === "auto" || terminalMode === "off") save({ terminalMode });
          }}
        >
          <SelectTrigger aria-label={terminal} size="sm"><SelectValue /></SelectTrigger>
          <SelectContent align="end">
            {PERMISSION_MODE_OPTIONS.filter(({ value }) => value !== "full" &&
              (value !== "off" || status?.terminal_sandbox || projectPermissions.terminalMode === "off"),
            ).map(({ value, labelKey }) => (
              <SelectItem key={value} value={value}>{t(labelKey)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow label={edits} description={t("settings.codingAgent.permissions.editsHint")}>
        <Switch aria-label={edits} disabled={disabled} checked={projectPermissions.askBeforeEdits}
          onCheckedChange={(askBeforeEdits) => save({ askBeforeEdits })} />
      </SettingsRow>
      {failed && <p role="alert" className="text-sm text-destructive">Couldn’t save your project defaults.</p>}
    </SettingsSection>
  );
}

function ProfileRows({ saving, setSaving }: SaveState) {
  const t = useT();
  const [profile, setProfile] = useState<CodingProfile>();
  const [error, setError] = useState<string>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    readCodingProfile(controller.signal).then(setProfile, (reason) => {
      if (!controller.signal.aborted) setError(String(reason));
    });
    return () => controller.abort();
  }, [attempt]);

  async function save(patch: CodingProfilePatch) {
    if (saving) return;
    setSaving(true);
    try {
      setProfile(await saveCodingProfile(patch));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  if (error) return (
    <div className="flex items-center justify-between gap-2">
      <p role="alert" className="break-words text-xs text-destructive">
        {t("settings.codingAgent.profile.error")} {error}
      </p>
      <Button variant="ghost" size="sm" onClick={() => {
        setError(undefined);
        setProfile(undefined);
        retry(attempt + 1);
      }}>{t("picker.retry")}</Button>
    </div>
  );
  if (!profile) return <p role="status" className="text-xs">{t("settings.codingAgent.profile.loading")}</p>;
  const { subagents, runtime } = profile;
  const limits = [...new Set([1, 2, 4, 8, 16, subagents.maxConcurrent])].sort((a, b) => a - b);
  const agentLabel = t("settings.codingAgent.profile.subagents");
  const limitLabel = t("settings.codingAgent.profile.limit");
  const webLabel = t("settings.codingAgent.profile.webTools");
  const providerLabel = t("settings.codingAgent.profile.provider");
  return (
    <>
      <SettingsRow label={agentLabel} description={t("settings.codingAgent.profile.delegate")}>
        <Switch
          aria-label={agentLabel}
          checked={subagents.enabled}
          disabled={saving}
          onCheckedChange={(enabled) => void save({ subagents: { enabled } })}
        />
      </SettingsRow>
      <SettingsRow label={limitLabel}>
        <Select
          disabled={saving || !subagents.enabled}
          value={String(subagents.maxConcurrent)}
          onValueChange={(value) => void save({ subagents: { maxConcurrent: Number(value) } })}
        >
          <SelectTrigger size="sm" aria-label={limitLabel}><SelectValue /></SelectTrigger>
          <SelectContent align="end">
            {limits.map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow label={webLabel} description={t("settings.codingAgent.profile.webAccess")}>
        <Switch
          aria-label={webLabel}
          checked={runtime.webTools}
          disabled={saving}
          onCheckedChange={(webTools) => void save({ runtime: { webTools } })}
        />
      </SettingsRow>
      <SettingsRow label={providerLabel} description={t("settings.codingAgent.profile.keys")}>
        <Select
          disabled={saving || !runtime.webTools}
          value={runtime.webSearchProvider}
          onValueChange={(webSearchProvider) => {
            if (webSearchProvider === "parallel" || webSearchProvider === "exa" || webSearchProvider === "firecrawl")
              void save({ runtime: { webSearchProvider } });
          }}
        >
          <SelectTrigger size="sm" aria-label={providerLabel}><SelectValue /></SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="parallel">Parallel</SelectItem>
            <SelectItem value="exa">Exa</SelectItem>
            <SelectItem value="firecrawl">Firecrawl</SelectItem>
          </SelectContent>
        </Select>
      </SettingsRow>
      {saving && <span role="status" className="sr-only">{t("settings.codingAgent.profile.saving")}</span>}
    </>
  );
}

type Catalog = { data?: CodingProviderChoice[]; error?: string };

function useCatalog(project: string | null | undefined, attempt: number): Catalog {
  const [loaded, setLoaded] = useState<Catalog & { project: string | null; attempt: number }>();
  useEffect(() => {
    if (project === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readCodingCatalog(project, signal).then(
      (data) => {
        if (!signal.aborted) setLoaded({ project, attempt, data });
      },
      (error: unknown) => {
        if (!signal.aborted) setLoaded({ project, attempt, error: String(error) });
      },
    );
    return () => controller.abort();
  }, [project, attempt]);
  return loaded && loaded.project === project && loaded.attempt === attempt ? loaded : {};
}

type CatalogProps = { catalog: Catalog; retry: () => void };

function PreferredModelRow({ catalog, attempt, retry, saving }: CatalogProps & { attempt: number; saving: boolean }) {
  const { preferredModel, active, project, pending } = useSyncExternalStore(
    codingSession.subscribe, codingSession.getSnapshot,
  );
  const cwd = active ? active.cwd : project;
  const folder = useCatalog(cwd ?? undefined, attempt);
  return (
    <ModelFields
      catalog={cwd ? folder : catalog}
      retry={retry}
      saving={saving || pending !== null}
      saved={preferredModel}
      onChange={codingSession.setPreferredModel}
    />
  );
}

function SummaryModelRow({ catalog, retry, saving, setSaving }: SaveState & CatalogProps) {
  const [saved, setSaved] = useState<SummaryTarget>();
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    void readSummaryTarget(signal).then(
      (target) => {
        if (!signal.aborted) setSaved(target);
      },
      (error: unknown) => {
        if (!signal.aborted) {
          setSaveError(error instanceof Error ? error.message : "");
        }
      },
    );
    return () => abort.abort();
  }, []);

  async function save(next: SummaryTarget) {
    if (saving || saved === undefined) return;
    setSaving(true);
    setSaveError(null);
    try {
      const actual = await saveSummaryTarget(next);
      setSaved(actual);
      if (
        actual?.provider !== next?.provider ||
        actual?.model !== next?.model ||
        actual?.thinking_effort !== next?.thinking_effort
      )
        setSaveError("");
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "");
      // A transport failure can follow a committed write. Retry only the read.
      setSaved(await readSummaryTarget().catch(() => undefined));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModelFields
      summary
      catalog={catalog}
      retry={retry}
      saving={saving}
      saveError={saveError}
      saved={saved && { provider: saved.provider, model: saved.model, reasoning: saved.thinking_effort }}
      onChange={(target) => void save(target && {
        provider: target.provider,
        model: target.model,
        ...(target.reasoning && { thinking_effort: target.reasoning }),
      })}
    />
  );
}

function ModelFields({
  catalog, retry, saved, saving, saveError = null, summary = false, onChange,
}: CatalogProps & {
  saved: CodingSelection | null | undefined;
  saving: boolean;
  saveError?: string | null;
  summary?: boolean;
  onChange: (selection: CodingSelection | null) => void;
}) {
  const t = useT();
  const disclosure = useId();
  const [open, setOpen] = useState(false);
  const disabledProviders = useExternalProvidersStore((s) => s.disabledProviders);
  const catalogError = catalog.error;
  const providers = (catalog.data ?? []).filter(
    (p) =>
      (!summary || p.id !== "studio-local") && !studioConnectionBlockedReason(p.id, disabledProviders),
  );
  const match = findCodingModel(providers, saved ?? null);
  const value = saved
    ? {
        ...saved,
        name: match?.model.name ?? saved.model,
        providerName: match?.provider.name ?? saved.provider,
      }
    : null;
  const levels =
    match && match.model.reasoning !== "unsupported"
      ? match.model.reasoning.levels
      : [];
  const inherit = t(summary ? "settings.codingAgent.models.inherit" : "settings.codingAgent.models.recent");
  const label = t(summary ? "settings.codingAgent.models.summary" : "settings.codingAgent.models.preferred");
  const effortLabel = t(summary ? "settings.codingAgent.models.effort" : "settings.codingAgent.models.thinking");
  const local = saved?.provider === "studio-local";
  const preserve = match?.model.preserve_thinking;
  const shown =
    saved === undefined
      ? t(saveError !== null ? "common.error" : "common.loading")
      : value
        ? exactTargetName(value)
        : inherit;

  return (
    <>
      <SettingsRow
        label={label}
        description={
          <span id={disclosure}>{t(summary ? "settings.codingAgent.models.cloud" : "settings.codingAgent.models.preferredHint")}</span>
        }
      >
        <ModelTargetPicker
          targets={{
            providers,
            loaded: !!catalog.data,
            error: catalog.error ?? null,
            originName: inherit,
          }}
          origin={null}
          includeOrigin={true}
          originLabel={inherit}
          label={label}
          align="end"
          open={open}
          onOpenChange={setOpen}
          value={value}
          onChange={(target) => {
            if (target !== saved && !sameTarget(saved, target)) {
              onChange(target && { provider: target.provider, model: target.model });
            }
          }}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-w-full"
            disabled={saving || saved === undefined}
            aria-label={`${label}: ${shown}`}
            aria-describedby={disclosure}
            title={shown}
          >
            <span className="min-w-0 truncate">{shown}</span>
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
          </Button>
        </ModelTargetPicker>
      </SettingsRow>
      {saved && catalog.data && !match && (
        <p className="text-xs text-muted-foreground">
          {t(
            studioConnectionBlockedReason(saved.provider, disabledProviders)
              ? "picker.modelDisabledByProvider"
              : "picker.modelDroppedByProvider",
            { provider: value?.providerName ?? saved.provider },
          )}
        </p>
      )}
      {saved && levels.length > 0 && (
        <SettingsRow label={effortLabel}>
          <Select
            value={saved.reasoning ?? "default"}
            disabled={saving}
            onValueChange={(effort) => {
              const reasoning = effort === "default" ? undefined : effort;
              onChange({
                ...saved,
                reasoning,
                ...(local && preserve != null && (reasoning ?? match?.model.default_reasoning) === "off"
                  ? { preserve_thinking: false } : {}),
              });
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={effortLabel}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">
                {t("managedEngines.precisionAuto")}
              </SelectItem>
              {saved.reasoning &&
                !levels.includes(saved.reasoning) && (
                  <SelectItem value={saved.reasoning} disabled>
                    {saved.reasoning}
                  </SelectItem>
                )}
              {levels.map((level) => (
                <SelectItem key={level} value={level}>
                  {level}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      )}
      {!summary && saved && preserve != null && (
        <SettingsRow
          label={t("composerModelPicker.foot.preserveThinking")}
          description={t("settings.codingAgent.models.preserveHint")}
        >
          <Switch
            aria-label={t("composerModelPicker.foot.preserveThinking")}
            checked={saved.preserve_thinking ?? preserve}
            disabled={saving}
            onCheckedChange={(enabled) => {
              const reasoning = saved.reasoning ?? match?.model.default_reasoning;
              const on = enabledReasoning(match?.model);
              onChange({
                ...saved,
                preserve_thinking: enabled,
                ...(enabled && local && reasoning === "off" && on ? { reasoning: on } : {}),
              });
            }}
          />
        </SettingsRow>
      )}
      {(saveError !== null || catalogError) && (
        <div className="flex items-center justify-between gap-2">
          <p
            role="alert"
            className="min-w-0 break-words text-xs text-destructive"
          >
            {saveError !== null
              ? `${t("settings.codingAgent.models.unconfirmed")} ${saveError}`
              : catalogError}
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={retry}
            disabled={saving}
          >
            {t("picker.retry")}
          </Button>
        </div>
      )}
    </>
  );
}
