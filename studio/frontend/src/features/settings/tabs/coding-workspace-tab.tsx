// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { OVERLAP_KEY, readOverlap, updateOverlap } from "@/features/coding/project-overlap-prefs";
import { toast } from "@/lib/toast";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  SidebarDisplayControls,
  TURN_LIMITS,
  useCodingPanelPrefs,
  useCodingSidebarPrefs,
  useStatusCardPrefs,
} from "@/features/coding";
import { useT } from "@/i18n";
import { SettingsPageHeader } from "../coding-agent/coding-reach-view";
import { ComposerPositionSliderRow } from "../components/appearance-custom-controls";
import { ContextWindowUsageRow } from "../components/composer-settings";
import { SettingsRow } from "../components/settings-row";
import { SettingsSection } from "../components/settings-section";

function ProjectWarnings() {
  const t = useT();
  const label = t("settings.codingAgent.workspace.warn");
  const [{ warn, projects }, setPreferences] = useState(() => readOverlap());
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === OVERLAP_KEY || event.key === null) setPreferences(readOverlap());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  function save(change: Partial<ReturnType<typeof readOverlap>>) {
    if (!updateOverlap(change)) toast.error(t("settings.codingAgent.workspace.saveError"));
    setPreferences(readOverlap());
  }
  return (
    <>
      <SettingsRow label={label} description={t("settings.codingAgent.workspace.warnHint")}>
        <Switch aria-label={label} checked={warn} onCheckedChange={(warn) => save({ warn })} />
      </SettingsRow>
      {projects.length > 0 && (
        <SettingsRow
          label={t("settings.codingAgent.workspace.skipped")}
          description={<span className="block max-h-24 overflow-y-auto break-all whitespace-pre-line">{projects.join("\n")}</span>}
        >
          <Button variant="outline" size="sm" onClick={() => save({ projects: [] })}>
            {t("settings.codingAgent.workspace.clearSkipped")}
          </Button>
        </SettingsRow>
      )}
    </>
  );
}

export function CodingWorkspaceTab() {
  const t = useT();
  const { openAgentsOnStart, setOpenAgentsOnStart, goalTurnLimit, setGoalTurnLimit } = useCodingPanelPrefs();
  const { pinned, setPinned } = useStatusCardPrefs();
  const { display, setDisplay } = useCodingSidebarPrefs();
  const pin = t("settings.codingAgent.workspace.pin");
  const autoOpen = t("settings.codingAgent.profile.autoOpen");
  const limit = t("settings.codingAgent.workspace.limit");
  return (
    <div className="settings-page">
      <SettingsPageHeader
        title={t("settings.codingAgent.workspace.title")}
        description={t("settings.codingAgent.workspace.description")}
      />
      <SettingsSection title={t("settings.codingAgent.workspace.panels")}>
        <ProjectWarnings />
        <SettingsRow label={autoOpen} description={t("settings.codingAgent.profile.autoOpenHint")}>
          <Switch aria-label={autoOpen} checked={openAgentsOnStart} onCheckedChange={setOpenAgentsOnStart} />
        </SettingsRow>
        <SettingsRow label={pin} description={t("settings.codingAgent.workspace.pinHint")}>
          <Switch aria-label={pin} checked={pinned} onCheckedChange={setPinned} />
        </SettingsRow>
        <SettingsRow label={limit} description={t("settings.codingAgent.workspace.limitHint")}>
          <Select
            value={String(goalTurnLimit)}
            onValueChange={(value) => setGoalTurnLimit(value === "null" ? null : Number(value))}
          >
            <SelectTrigger size="sm" aria-label={limit}><SelectValue /></SelectTrigger>
            <SelectContent align="end">
              {TURN_LIMITS.map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
              <SelectItem value="null">{t("settings.codingAgent.workspace.unlimited")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsSection>
      <SettingsSection
        title={t("settings.codingAgent.workspace.sidebar")}
        description={t("settings.codingAgent.workspace.display")}
      >
        <div
          className="flex flex-col gap-3.5"
          data-settings-label={t("settings.codingAgent.workspace.display")}
        >
          <SidebarDisplayControls prefs={display} onChange={setDisplay} />
        </div>
      </SettingsSection>
      <SettingsSection title={t("settings.codingAgent.workspace.shared")}>
        <ContextWindowUsageRow />
        <SettingsRow label={t("settings.chat.composerPosition")} description={t("settings.chat.composerPositionDescription")}>
          <ComposerPositionSliderRow />
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}
