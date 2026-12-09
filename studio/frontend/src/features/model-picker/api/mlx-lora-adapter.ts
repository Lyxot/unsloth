// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { authFetch } from "@/features/auth";

export interface MlxLoraAdapterResult {
  adapter: string | null;
  note: string | null;
}

/** Attach `adapterPath` to the loaded MLX base in place (replacing any attached one), or detach with null. */
export async function setMlxLoraAdapter(
  modelPath: string,
  adapterPath: string | null,
): Promise<MlxLoraAdapterResult> {
  const response = await authFetch("/api/inference/mlx-lora-adapter", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_path: modelPath, adapter_path: adapterPath }),
  });
  const body = (await response.json().catch(() => null)) as {
    detail?: unknown;
    mlx_lora_adapter?: string | null;
    mlx_lora_adapter_note?: string | null;
  } | null;
  if (!response.ok) {
    const detail = body?.detail;
    throw new Error(
      typeof detail === "string" ? detail : `Could not change the LoRA adapter (${response.status}).`,
    );
  }
  return { adapter: body?.mlx_lora_adapter ?? null, note: body?.mlx_lora_adapter_note ?? null };
}
