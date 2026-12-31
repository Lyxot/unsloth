// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { SettingsTab } from "./stores/settings-dialog-store";

export const OWNER_ONLY_SETTINGS_TABS: ReadonlySet<SettingsTab> = new Set<SettingsTab>([
  "accounts",
  "resources",
  "remote-lan",
  "agents",
  // Code is restricted to the installation owner.
  "coding-models",
  "coding-workspace",
  "coding-skills",
  "coding-mcp",
  "computer-use",
  "debugging",
]);

export function settingsTabVisible(
  tab: SettingsTab,
  isOwner: boolean,
  codingEnabled = false,
): boolean {
  if (tab.startsWith("coding-")) return isOwner && codingEnabled;
  return isOwner || !OWNER_ONLY_SETTINGS_TABS.has(tab);
}

export function resolveSettingsTab(
  requested: SettingsTab,
  isOwner: boolean,
  codingEnabled = false,
): SettingsTab {
  return settingsTabVisible(requested, isOwner, codingEnabled) ? requested : "general";
}
