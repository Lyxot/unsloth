// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useState } from "react";
import { X } from "lucide-react";
import {
  AttachmentCardRow, CARD_EDGE, CARD_REMOVE, CARD_SIZE, CARD_SLOT, CARD_SURFACE, FileCardBody,
} from "@/components/assistant-ui/attachment";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { attachmentFileKind } from "@/features/chat/lib/attachment-file-kind";
import { isTextAttachmentName } from "@/features/chat/text-attachment-accept";
import { cn } from "@/lib/utils";
import type { CodingInputDraft, DraftDocument, DraftImage, InputDraft } from "./input";

const imageSrc = (image: DraftImage) => `data:${image.mime_type};base64,${image.data}`;

export function CodingAttachments({ draft, model, disabled, focus }: {
  draft: CodingInputDraft;
  model: InputDraft;
  disabled: boolean;
  focus: () => void;
}) {
  const [preview, setPreview] = useState<DraftImage | DraftDocument | null>(null);
  const [error, setError] = useState("");
  const items = [...model.images, ...model.documents, ...model.reading]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!items.length) return null;
  const label = model.documents.length || model.reading.length ? "Attached files" : "Attached images";
  return (
    <>
      <AttachmentCardRow count={items.length} maxRows={1} label={label}>
        {items.map((item) => {
          const { id, filename } = item;
          const ready = "data" in item || "text" in item;
          const type = "type" in item && !isTextAttachmentName(filename) ? item.type : "";
          return (
            <div key={id} role="listitem" className={cn("aui-attachment-card group/attachment-card relative", CARD_SLOT)}>
              <button
                className={cn("flex overflow-hidden rounded-[14px] text-left transition-colors", CARD_SIZE, CARD_EDGE, CARD_SURFACE)}
                type="button"
                title={filename}
                disabled={!ready}
                aria-busy={!ready}
                aria-label={ready ? `Inspect ${filename}` : `Reading ${filename}`}
                onClick={() => { if (ready) { setError(""); setPreview(item); } }}
              >
                <FileCardBody
                  name={filename}
                  kind={"data" in item ? "image" : attachmentFileKind(filename, type)}
                  preview={"data" in item ? (
                    <img src={imageSrc(item)} alt="" className="size-full bg-muted/50 object-contain" />
                  ) : "text" in item ? (
                    <span aria-hidden className="block whitespace-pre-wrap break-words px-3 pt-2 font-mono text-[9px] leading-snug">{item.text.slice(0, 400)}</span>
                  ) : <Spinner className="mx-auto mt-7 size-5" />}
                />
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={CARD_REMOVE}
                aria-label={`Remove ${filename}`}
                disabled={disabled}
                onClick={() => { draft.removeAttachment(id); focus(); }}
              >
                <X className="size-3" aria-hidden="true" />
              </Button>
            </div>
          );
        })}
      </AttachmentCardRow>
      {preview && items.some((item) => item.id === preview.id) && (
        <Dialog open onOpenChange={(open) => { if (!open) setPreview(null); }}>
          <DialogContent
            className="flex flex-col"
            data-reload-snapshot-sensitive
            onCloseAutoFocus={(event) => { event.preventDefault(); focus(); }}
          >
            <DialogTitle className="break-all pr-5">{preview.filename}</DialogTitle>
            {"text" in preview ? (
              <>
                <DialogDescription>Edit the text included with this prompt. The original file stays unchanged.</DialogDescription>
                <textarea
                  aria-label="Attachment text"
                  className="h-64 min-h-24 w-full resize-y rounded-xl border p-3 font-mono text-sm max-sm:flex-1 sm:max-h-[45dvh]"
                  value={preview.text}
                  disabled={disabled}
                  onChange={(event) => { setError(""); setPreview({ ...preview, text: event.currentTarget.value }); }}
                />
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <Button
                  type="button"
                  className="self-end"
                  disabled={disabled}
                  onClick={() => {
                    try {
                      draft.editDocument(preview.id, preview.text);
                      setPreview(null);
                    } catch (cause) {
                      setError(cause instanceof Error ? cause.message : String(cause));
                    }
                  }}
                >
                  Save changes
                </Button>
              </>
            ) : (
              <>
                <DialogDescription>Attachment preview</DialogDescription>
                <img src={imageSrc(preview)} alt={preview.filename} className="max-h-[60dvh] w-full object-contain" />
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
