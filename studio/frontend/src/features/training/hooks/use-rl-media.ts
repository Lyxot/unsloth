// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { usePlatformStore } from "@/config/env";
import { authFetch } from "@/features/auth";
import { useEffect, useState } from "react";
import { isTextDataset, type RlMedia } from "../lib/training-methods";
import { useTrainingConfigStore } from "../stores/training-config-store";

let pending: Promise<RlMedia> | undefined;

export function useRlMedia(): RlMedia | undefined {
  const mac = usePlatformStore((state) => state.deviceType === "mac");
  const text = useTrainingConfigStore(isTextDataset);
  const [media, setMedia] = useState<RlMedia>();
  useEffect(() => {
    if (!mac || text) return;
    let active = true;
    pending ??= authFetch("/api/train/rl-media").then(async (response) => {
      if (!response.ok) throw new Error("RL media capabilities unavailable");
      return response.json();
    }).finally(() => { pending = undefined; });
    pending.then(
      (data) => { if (active) setMedia(data); },
      () => { if (active) setMedia(undefined); },
    );
    return () => { active = false; };
  }, [mac, text]);
  return mac && !text ? media : undefined;
}
