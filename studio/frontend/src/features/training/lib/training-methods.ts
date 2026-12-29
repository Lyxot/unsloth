// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type {
  DatasetFormat,
  ModelType,
  TrainingMethod,
} from "@/types/training";
import type { PreferenceMethod } from "@/config/training";
import type { DecisionLayout } from "../api/models-api";
import type { LoraVariant, TrainingConfigState } from "../types/config";

const BACKEND_TRAINING_TYPE: Record<TrainingMethod, string> = {
  qlora: "LoRA/QLoRA",
  lora: "LoRA/QLoRA",
  full: "Full Finetuning",
  cpt: "Continued Pretraining",
  grpo: "GRPO",
  // The request's rl_method names the DPO / ORPO / KTO objective.
  preference: "LoRA/QLoRA",
};

const TRAINING_METHOD_LABELS: Record<TrainingMethod, string> = {
  qlora: "QLoRA",
  lora: "LoRA",
  full: "Full",
  cpt: "CPT",
  grpo: "GRPO",
  preference: "Preference",
};

export function toBackendTrainingType(trainingMethod: TrainingMethod): string {
  return BACKEND_TRAINING_TYPE[trainingMethod];
}

export function getTrainingMethodLabel(
  trainingMethod: TrainingMethod | string,
): string {
  if (
    Object.prototype.hasOwnProperty.call(TRAINING_METHOD_LABELS, trainingMethod)
  ) {
    return TRAINING_METHOD_LABELS[trainingMethod as TrainingMethod];
  }
  return TRAINING_METHOD_LABELS.full;
}

export function isTrainingModelTypeSupportedOnDevice(
  modelType: ModelType | null,
  deviceType?: string,
): boolean {
  return (
    deviceType !== "mac" ||
    (modelType !== "audio" && modelType !== "embeddings")
  );
}

export function isTrainingLoraVariantSupportedOnDevice(
  loraVariant: LoraVariant,
  trainingMethod: TrainingMethod,
  deviceType?: string,
): boolean {
  const usesAdapter =
    trainingMethod === "qlora" ||
    trainingMethod === "lora" ||
    trainingMethod === "cpt" ||
    trainingMethod === "grpo" ||
    trainingMethod === "preference";
  return (
    deviceType !== "mac" ||
    !usesAdapter ||
    (loraVariant !== "loftq" && loraVariant !== "pissa")
  );
}

export function parseBackendTrainingMethod(
  trainingType: unknown,
  loadIn4Bit: unknown,
  rlMethod?: unknown,
): TrainingMethod {
  if (rlMethod === "grpo" || trainingType === "GRPO") {
    return "grpo";
  }
  if (
    isPreferenceMethod(rlMethod) ||
    trainingType === "DPO" ||
    trainingType === "ORPO" ||
    trainingType === "KTO"
  ) {
    return "preference";
  }
  if (trainingType === "Continued Pretraining") {
    return "cpt";
  }
  if (trainingType === "LoRA/QLoRA") {
    return loadIn4Bit ? "qlora" : "lora";
  }
  return "full";
}

export function isGrpoSupported(
  modelType: ModelType | null | undefined,
  flags: { isVisionModel?: boolean; isAudioModel?: boolean; isEmbeddingModel?: boolean } = {},
): boolean {
  return (
    (modelType === "text" || modelType === "vision" || modelType == null) &&
    // Gemma 4 E2B reads images and audio: a vision model here.
    (!flags.isAudioModel || flags.isVisionModel === true) &&
    !flags.isEmbeddingModel
  );
}

export const isPreferenceSupported = isGrpoSupported;

/** A dataset not yet checked passes. */
export function isTextDataset(config: {
  isDatasetImage: boolean | null;
  isDatasetAudio: boolean;
}): boolean {
  return config.isDatasetImage !== true && !config.isDatasetAudio;
}

export function parseSliceValue(value: string | null): number | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) return null;
  return num;
}

export function rlDatasetSelection(config: TrainingConfigState) {
  const range = {
    dataset_slice_start: parseSliceValue(config.datasetSliceStart),
    dataset_slice_end: parseSliceValue(config.datasetSliceEnd),
  };
  if (config.trainingMethod === "grpo") {
    return {
      ...range,
      rl_method: "grpo",
      rl_columns: {
        prompt_column: config.grpo.promptColumn.trim(),
        answer_column: config.grpo.answerColumn.trim(),
      },
    };
  }
  if (config.trainingMethod !== "preference") return undefined;
  const pref = config.preference;
  return {
    ...range,
    rl_method: pref.method,
    rl_columns: {
      prompt_column: pref.promptColumn.trim(),
      chosen_column: pref.chosenColumn.trim(),
      rejected_column: pref.rejectedColumn.trim(),
      ...(pref.method === "kto" && {
        completion_column: pref.completionColumn.trim(),
        label_column: pref.labelColumn.trim(),
      }),
    },
  };
}

export type RlMedia = { image: string[]; audio: string[] };

export function isRlDatasetSupported(
  config: Pick<TrainingConfigState, "isDatasetImage" | "isDatasetAudio">,
  deviceType: string | undefined,
  method: "grpo" | PreferenceMethod,
  media?: RlMedia,
): boolean {
  if (isTextDataset(config)) return true;
  if (deviceType !== "mac") return false;
  // Before discovery, or on older servers, admission still checks the installed trainer.
  if (!media) return true;
  return (
    (!config.isDatasetImage || media.image.includes(method)) &&
    (!config.isDatasetAudio || media.audio.includes(method))
  );
}

export function isPreferenceMethod(value: unknown): value is PreferenceMethod {
  return value === "dpo" || value === "orpo" || value === "kto";
}

export function isRawTextDatasetFormat(datasetFormat: DatasetFormat): boolean {
  return datasetFormat === "raw";
}

export function trainingTakesContextLength(
  modelType: ModelType | null | undefined,
  layout: DecisionLayout | null | undefined,
): boolean {
  return modelType !== "decision" || layout === "clef" || layout === "llm";
}
