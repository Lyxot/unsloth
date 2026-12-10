// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

export interface MlxLoraAdapterChoice {
  path: string;
  label: string;
  sameBase: boolean;
}

function repoTail(id: string): string {
  return (id.split(/[\\/]/).filter(Boolean).at(-1) ?? id).toLowerCase();
}

export interface MlxLoraAdapter {
  path: string;
  scale: number;
}

export function mlxLoraAdapterList(
  paths: readonly string[] | null | undefined,
  scales: readonly number[] | null | undefined,
): MlxLoraAdapter[] {
  return (paths ?? []).map((path, i) => ({ path, scale: scales?.[i] ?? 1 }));
}

export function mlxLoraAdapterLabel(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** LoRA adapter folders (Unsloth MLX or PEFT) from trained and exported runs; the loaded base's own come first. */
export function mlxLoraAdapterChoices(
  rows: readonly {
    id: string;
    baseModel?: string | null;
    exportType?: string | null;
  }[],
  baseId: string | null,
): MlxLoraAdapterChoice[] {
  const seen = new Set<string>();
  const choices: MlxLoraAdapterChoice[] = [];
  for (const row of rows) {
    if (row.exportType !== "lora" || seen.has(row.id)) {
      continue;
    }
    seen.add(row.id);
    const sameBase =
      baseId != null && row.baseModel != null && repoTail(row.baseModel) === repoTail(baseId);
    // The run folder, not the display name: runs of one base share their display name.
    const folder = mlxLoraAdapterLabel(row.id);
    choices.push({
      path: row.id,
      label: sameBase ? folder : `${folder} (${row.baseModel ?? "unknown base"})`,
      sameBase,
    });
  }
  // Default exports of one checkpoint step share a folder name across runs; name their run too.
  const folders = choices.map((c) => mlxLoraAdapterLabel(c.path));
  for (const [i, choice] of choices.entries()) {
    if (folders.indexOf(folders[i]) !== folders.lastIndexOf(folders[i])) {
      const run = choice.path.split(/[\\/]/).filter(Boolean).at(-2);
      choice.label = run ? `${run}/${choice.label}` : choice.label;
    }
  }
  return choices.sort((a, b) => Number(b.sameBase) - Number(a.sameBase));
}
