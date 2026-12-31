// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

export function dockPanelSize(savedWidth: number | null): string {
  return savedWidth === null ? "40%" : `${savedWidth}%`;
}

/** Leave room for the header, edit preview and approval controls on short screens. */
export function stackedPanelDefaultSize(height: number, web = false): string {
  if (height <= 0) return "40%";
  // Leave space for the browser toolbar and approvals without covering the composer.
  if (web) return `${Math.min(50, Math.max(40, (340 / height) * 100))}%`;
  return `${Math.min(40, Math.max(30, 100 - (490 / height) * 100))}%`;
}
