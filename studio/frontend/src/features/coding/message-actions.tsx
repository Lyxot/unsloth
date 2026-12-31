// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  TimingBadge,
  TimingRow,
  formatTimingMs,
} from "@/components/assistant-ui/message-timing";
import { StudioSpeechSynthesisAdapter } from "@/features/chat/adapters/studio-speech-synthesis-adapter";
import {
  observeStopReadingButton,
  trackedSpeechAdapter,
} from "@/features/chat/voice/active-speech";
import { useVoiceSettingsStore } from "@/features/settings/stores/voice-settings-store";
import { useT } from "@/i18n";
import "@/i18n/en/surfaces";
import { copyToClipboard } from "@/lib/copy-to-clipboard";
import { Check, Copy, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { CodingRow, NativeState } from "./run-types";
import { IconButton } from "./ui";
import { toTurnTiming } from "./workspace-model";

export const messageActionButton =
  "size-8 hover:text-chat-icon-fg-hover [&>svg]:size-[var(--icon-size)]";

export function CopyText({
  text,
  kind,
}: { text: string; kind: "prompt" | "reply" }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = `${copied ? "Copied" : "Copy"} ${kind}`;
  return (
    <IconButton
      label={label}
      title={label}
      className={messageActionButton}
      onClick={async () => {
        const ok = await copyToClipboard(text);
        setCopied(ok);
        if (!ok) {
          toast.error("Couldn’t copy to the clipboard.");
        }
      }}
    >
      {copied ? <Check aria-hidden={true} /> : <Copy aria-hidden={true} />}
    </IconButton>
  );
}

const speech = trackedSpeechAdapter(new StudioSpeechSynthesisAdapter());
type Utterance = ReturnType<typeof speech.speak>;

export function ReadReply({ text }: { text: string }) {
  const t = useT();
  const enabled = useVoiceSettingsStore((s) => s.ttsEnabled);
  const [reading, setReading] = useState<Utterance | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!reading) {
      return;
    }
    const unobserve = ref.current && observeStopReadingButton(ref.current);
    const unsubscribe = reading.subscribe(() => {
      if (reading.status.type === "ended") {
        setReading(null);
      }
    });
    return () => {
      unobserve?.();
      unsubscribe();
      if (reading.status.type !== "ended") {
        reading.cancel();
      }
    };
  }, [reading]);
  if (!(reading || (enabled && StudioSpeechSynthesisAdapter.isSupported()))) {
    return null;
  }
  const label = t(
    reading ? "messageActions.stopReading" : "messageActions.readAloud",
  );
  return (
    <IconButton
      ref={ref}
      label={label}
      title={label}
      className={messageActionButton}
      data-speaking={reading ? true : undefined}
      onClick={() => {
        if (reading) {
          reading.cancel();
        } else {
          setReading(speech.speak(text));
        }
      }}
    >
      {reading ? (
        <VolumeX aria-hidden={true} className="text-destructive" />
      ) : (
        <Volume2 aria-hidden={true} />
      )}
    </IconButton>
  );
}

export function LatestResponseTiming({
  native,
  row,
}: {
  native: NativeState;
  row: CodingRow;
}) {
  const t = useT();
  const { usage } = native;
  const last = native.requests.at(-1);
  const response = usage?.last_response;
  const { tokensPerSecond, durationMs } = toTurnTiming(usage);
  if (
    native.active_request ||
    last?.status !== "completed" ||
    (row.request_id && row.request_id !== last.id) ||
    usage?.stale ||
    !response ||
    response.output_tokens !== row.response_output_tokens ||
    !Number.isSafeInteger(response.output_tokens) ||
    response.output_tokens <= 0 ||
    !Number.isFinite(response.duration_ms) ||
    response.duration_ms <= 0 ||
    tokensPerSecond === null ||
    !Number.isFinite(tokensPerSecond)
  ) {
    return null;
  }
  const speed = `${tokensPerSecond.toFixed(1)} tok/s`;
  return (
    <TimingBadge
      side="top"
      className="h-8 rounded-full px-2"
      badgeText={speed}
    >
      <strong>Latest model response</strong>
      <TimingRow label={t("generationStats.timing.speed")}>{speed}</TimingRow>
      <TimingRow label={t("generationStats.timing.output")}>
        {t(
          response.output_tokens === 1
            ? "generationStats.tokensOne"
            : "generationStats.tokens",
          {
            count: response.output_tokens.toLocaleString(),
          },
        )}
      </TimingRow>
      <TimingRow label={t("generationStats.timing.generation")}>
        {formatTimingMs(response.duration_ms)}
      </TimingRow>
      {durationMs != null && Number.isFinite(durationMs) && durationMs >= 0 && (
        <TimingRow label="Whole turn">{formatTimingMs(durationMs)}</TimingRow>
      )}
    </TimingBadge>
  );
}
