// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

/** Browser preferences for new Code conversations. Never conversation content. */
import type { CodingConfigurationChange } from "./model-selection.ts";

export type ProjectPermissions = {
  terminalMode: "ask" | "auto" | "off";
  askBeforeEdits: boolean;
};
export const PERMISSIONS_KEY = "unsloth_coding_project_permissions";
export function isProjectPermissions(value: unknown): value is ProjectPermissions {
  return typeof value === "object" && value !== null &&
    "terminalMode" in value && (value.terminalMode === "ask" || value.terminalMode === "auto" || value.terminalMode === "off") &&
    "askBeforeEdits" in value && typeof value.askBeforeEdits === "boolean";
}
export const PROJECT_KEY = "unsloth_coding_project";
export const MODEL_KEY = "unsloth_coding_model";
export const DEFAULT_MODEL_KEY = "unsloth_coding_default_model";
export type CodingSelection = CodingConfigurationChange & { provider: string; model: string };
export type Memory = Pick<Storage, "getItem" | "setItem">;
export const browserMemory = (): Memory | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};
export function recall<T>(memory: Memory | null, key: string, valid: (v: unknown) => v is T) {
  try {
    const value: unknown = JSON.parse(memory?.getItem(key) ?? "null");
    return valid(value) ? value : null;
  } catch {
    return null;
  }
}
const text = (value: unknown) =>
  typeof value === "string" && value.length > 0;
export const isProject = (value: unknown): value is string => text(value);
export const isSelection = (value: unknown): value is CodingSelection =>
  typeof value === "object" &&
  value !== null &&
  text((value as CodingConfigurationChange).provider) &&
  text((value as CodingConfigurationChange).model) &&
  ["undefined", "string"].includes(
    typeof (value as CodingConfigurationChange).reasoning,
  ) && ["undefined", "boolean"].includes(
    typeof (value as CodingConfigurationChange).preserve_thinking,
  );
