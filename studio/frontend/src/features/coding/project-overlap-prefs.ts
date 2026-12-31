// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { browserMemory, isProject, recall, type Memory } from "./new-conversation-memory.ts";

export const OVERLAP_KEY = "unsloth_coding_overlap";
type Preferences = { warn: boolean; projects: string[] };

export function readOverlap(memory = browserMemory()): Preferences {
  return recall(memory, OVERLAP_KEY, (v): v is Preferences =>
    typeof v === "object" && v !== null &&
    "warn" in v && typeof v.warn === "boolean" &&
    "projects" in v && Array.isArray(v.projects) && v.projects.every(isProject),
  ) ?? { warn: true, projects: [] };
}

export function overlapAllowed(cwd: string, memory = browserMemory()) {
  const { warn, projects } = readOverlap(memory);
  return isProject(cwd) && (!warn || projects.includes(cwd));
}

export function updateOverlap(
  change: Partial<Preferences> | string,
  memory: Memory | null = browserMemory(),
) {
  if (!memory) return false;
  const current = readOverlap(memory);
  const next = typeof change === "string"
    ? { ...current, projects: [...new Set([...current.projects, change])] }
    : { ...current, ...change };
  try {
    memory.setItem(OVERLAP_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}
