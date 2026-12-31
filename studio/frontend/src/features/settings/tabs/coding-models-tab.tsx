// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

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
  findCodingModel,
  ModelTargetPicker,
  readCodingCatalog,
  readCodingProfile,
  saveCodingProfile,
  type CodingProfile,
  type CodingProfilePatch,
  readSummaryTarget,
  sameTarget,
  saveSummaryTarget,
  studioConnectionBlockedReason,
  type CodingProviderChoice,
  type SummaryTarget,
} from "@/features/coding";
import { useT } from "@/i18n";
import { ChevronDown } from "lucide-react";
import { useEffect, useId, useState } from "react";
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
      <SettingsSection title={t("settings.codingAgent.models.section")}>
        <SummaryModelRow key={attempt} retry={() => retry(attempt + 1)} saving={saving} setSaving={setSaving} />
      </SettingsSection>
    </div>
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

function SummaryModelRow({ retry, saving, setSaving }: SaveState & { retry: () => void }) {
  const t = useT();
  const disclosure = useId();
  const [catalog, setCatalog] = useState<CodingProviderChoice[]>();
  const [catalogError, setCatalogError] = useState<string>();
  const [saved, setSaved] = useState<SummaryTarget>();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const disabledProviders = useExternalProvidersStore((s) => s.disabledProviders);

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
    void readCodingCatalog(null, signal).then(
      (data) => {
        if (!signal.aborted) setCatalog(data);
      },
      (error: unknown) => {
        if (!signal.aborted)
          setCatalogError(
            error instanceof Error ? error.message : String(error),
          );
      },
    );
    return () => abort.abort();
  }, []);

  const providers = (catalog ?? []).filter(
    (p) =>
      p.id !== "studio-local" && !studioConnectionBlockedReason(p.id, disabledProviders),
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
  const inherit = t("settings.codingAgent.models.inherit");
  const label = t("settings.codingAgent.models.summary");
  const shown =
    saved === undefined
      ? t(saveError !== null ? "common.error" : "common.loading")
      : value
        ? exactTargetName(value)
        : inherit;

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
    <>
      <SettingsRow
        label={label}
        description={
          <span id={disclosure}>{t("settings.codingAgent.models.cloud")}</span>
        }
      >
        <ModelTargetPicker
          targets={{
            providers,
            loaded: !!catalog,
            error: catalogError ?? null,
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
              void save(
                target && { provider: target.provider, model: target.model },
              );
            }
          }}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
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
      {saved && catalog && !match && (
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
        <SettingsRow label={t("settings.codingAgent.models.effort")}>
          <Select
            value={saved.thinking_effort ?? "default"}
            disabled={saving}
            onValueChange={(effort) => {
              void save({
                provider: saved.provider,
                model: saved.model,
                ...(effort !== "default" && { thinking_effort: effort }),
              });
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={t("settings.codingAgent.models.effort")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">
                {t("managedEngines.precisionAuto")}
              </SelectItem>
              {saved.thinking_effort &&
                !levels.includes(saved.thinking_effort) && (
                  <SelectItem value={saved.thinking_effort} disabled>
                    {saved.thinking_effort}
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
