// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  ggufVariantsMatch,
  modelIdsMatch,
  withoutNamedQuant,
} from "../hub/lib/model-identity.ts";

/** Native catalog data only. Labels and API names are never selection identities. */
export interface CodingModelChoice {
  id: string;
  name: string;
  api_model: string;
  context_window?: number | null;
  max_output_tokens?: number | null;
  default_reasoning: string | null;
  preserve_thinking?: boolean | null;
  reasoning: "unsupported" | { levels: string[] };
}
export interface CodingProviderChoice {
  id: string;
  name: string;
  models: CodingModelChoice[];
}
export interface CodingConfiguration {
  provider: string | null;
  model: string | null;
  reasoning: string | null;
  mode: string;
  preserve_thinking?: boolean | null;
}
export interface CodingConfigurationChange {
  provider?: string;
  model?: string;
  reasoning?: string;
  preserve_thinking?: boolean;
}
export interface CodingModelApi {
  /** The retained controller's inventory, not a separately loaded folder catalog. */
  catalog(id: string, signal: AbortSignal): Promise<CodingProviderChoice[]>;
  refresh(id: string, signal: AbortSignal): Promise<CodingProviderChoice[]>;
}

export const modelIdentity = (provider: string, model: string) =>
  JSON.stringify([provider, model]);

export function studioConnectionBlockedReason(
  provider: string | null | undefined,
  disabledProviders: readonly { id: string }[] = [],
): string | null {
  return disabledProviders.some(({ id }) => provider === `studio-connection-${id}`)
    ? "This connection is disabled. Enable it in Settings or choose another model."
    : null;
}

export function enabledReasoning(model?: CodingModelChoice) {
  if (!model || model.reasoning === "unsupported") return undefined;
  if (model.default_reasoning && model.default_reasoning !== "off") return model.default_reasoning;
  return model.reasoning.levels.find((level) => level !== "off");
}

export function findCodingModel(
  catalog: CodingProviderChoice[],
  selection: Pick<CodingConfiguration, "provider" | "model"> | null,
) {
  const provider = catalog.find((item) => item.id === selection?.provider);
  const model = provider?.models.find((item) => item.id === selection?.model);
  return provider && model ? { provider, model } : null;
}

/** `providerType` picks the row's logo: a Studio connection's comes from its saved connection. */
export function codingSelectionCatalog(
  catalog: CodingProviderChoice[],
  providerType: (provider: string) => string = (provider) => provider,
) {
  return new Map(
    catalog.flatMap((provider) =>
      provider.models.map(
        (model) =>
          [
            modelIdentity(provider.id, model.id),
            {
              id: modelIdentity(provider.id, model.id),
              name: model.name,
              description: provider.name,
              searchText: `${provider.id} ${model.id} ${model.api_model}`,
              identity: "opaque",
              runtimeInfo: {
                modelId: model.api_model,
                contextLength: model.context_window,
                maxOutputTokens: model.max_output_tokens,
                reasoningLevels: model.reasoning === "unsupported" ? null : model.reasoning.levels,
              },
              providerId: provider.id,
              providerName: provider.name,
              providerType: providerType(provider.id),
              provider: provider.id,
              model: model.id,
            },
          ] as const,
      ),
    ),
  );
}

export function findLocalPickerChoice<
  T extends { id: string; group: string; quant: string | null },
>(
  inventory: readonly T[],
  id: string,
  selection: { loadId?: string | null; ggufVariant?: string },
): T | undefined {
  const loadId = selection.loadId ?? id;
  const quant = selection.ggufVariant ?? null;
  // The menu names a loose file by its path alone; its row still lists the quant.
  const file = quant === null && loadId.toLowerCase().endsWith(".gguf");
  return inventory.find(
    (model) => model.group === loadId && (file || model.quant === quant),
  );
}

/** Match a resident by its checkpoint and exact quant, never its display name. */
export function findResidentLocalChoice<T extends { id: string; group: string; quant: string | null }>(
  inventory: readonly T[],
  residents: readonly { id: string; checkpoint?: string; quant?: string | null }[],
): T | undefined {
  for (const resident of residents) {
    const checkpoint = withoutNamedQuant(resident.checkpoint ?? resident.id, resident.quant);
    const choice = inventory.find((model) =>
      modelIdsMatch(model.group, checkpoint) && ggufVariantsMatch(model.quant, resident.quant),
    );
    if (choice) return choice;
  }
  return undefined;
}
