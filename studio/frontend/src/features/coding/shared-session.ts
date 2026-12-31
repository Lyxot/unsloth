// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useCodingAccess } from "@/features/auth/coding-access";
import { useExternalProvidersStore } from "../chat/stores/external-providers-store";
import { useChatPreferencesStore } from "../chat/stores/chat-preferences-store";
import { changePermissions } from "./terminal-permissions";
import { codingApi, codingRuntimeApi, createCodingRunApi, readCodingCatalog } from "./api";
import { createRuntimeMaintenance } from "./runtime-maintenance";
import { createCodingSession } from "./session";

// The app sidebar lists the conversations the page opens, and the two are
// siblings in the shell, so they share one session for the life of the tab.
export const codingMaintenance = createRuntimeMaintenance(codingRuntimeApi);

export function inspectFreshRuntime() {
  codingMaintenance.invalidate();
  void codingMaintenance.refresh();
}

export const codingSession = createCodingSession(codingApi, {
  readCatalog: readCodingCatalog,
  onOpened: inspectFreshRuntime,
  disabledProviders: () => useExternalProvidersStore.getState().disabledProviders,
  terminalAvailable: () => codingMaintenance.getSnapshot().status?.terminal_permissions !== "unavailable",
  startingMode: () => useChatPreferencesStore.getState().codingStartingMode,
  async setInitialPermissions(conversation, change) {
    if (!conversation.runtime_generation)
      throw new Error("Reopen this project to check terminal permissions.");
    const confirmed = await changePermissions(
      conversation.id,
      createCodingRunApi(conversation.runtime_generation),
      change,
    );
    return confirmed.notice;
  },
});

useCodingAccess.subscribe(({ enabled }, previous) => {
  if (previous.enabled && !enabled) {
    codingMaintenance.invalidate();
    codingSession.clearAccount();
  }
});
