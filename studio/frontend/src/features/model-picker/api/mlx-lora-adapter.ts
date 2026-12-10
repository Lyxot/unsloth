// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { authFetch } from "@/features/auth";
import { type MlxLoraAdapter, mlxLoraAdapterList } from "../model-config/mlx-lora-adapter";

let adapterChange: Promise<unknown> = Promise.resolve();

/** A load waits for this, so it snapshots the adapters the change left attached. */
export function trackMlxLoraAdapterChange<T>(change: Promise<T>): Promise<T> {
  adapterChange = change.catch(() => undefined);
  return change;
}

export const mlxLoraAdapterChangeSettled = () => adapterChange;

export interface MlxLoraAdapterResult {
  adapters: MlxLoraAdapter[];
  note: string | null;
}

/** Attach `adapters` to the loaded MLX base in place, replacing the attached ones; an empty list detaches. */
export async function setMlxLoraAdapters(
  modelPath: string,
  adapters: readonly MlxLoraAdapter[],
): Promise<MlxLoraAdapterResult> {
  const response = await authFetch("/api/inference/mlx-lora-adapter", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model_path: modelPath,
      adapters: adapters.map((a) => a.path),
      scales: adapters.map((a) => a.scale),
    }),
  });
  const body = (await response.json().catch(() => null)) as {
    detail?: unknown;
    mlx_lora_adapters?: string[] | null;
    mlx_lora_adapter_scales?: number[] | null;
    mlx_lora_adapter_note?: string | null;
  } | null;
  if (!response.ok) {
    const detail = body?.detail;
    throw new Error(
      typeof detail === "string" ? detail : `Could not change the LoRA adapters (${response.status}).`,
    );
  }
  return {
    adapters: mlxLoraAdapterList(body?.mlx_lora_adapters, body?.mlx_lora_adapter_scales),
    note: body?.mlx_lora_adapter_note ?? null,
  };
}
