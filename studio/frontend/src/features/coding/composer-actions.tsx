// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useId, useMemo, useRef, useState } from "react";
import { AtSign, BookOpen, FileText, ImagePlus, Library, Plus } from "lucide-react";
import { LibraryAttachmentPicker } from "@/components/assistant-ui/library-attachment-picker";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuShortcut, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PromptStorageDialog } from "@/features/chat/prompt-storage/prompt-storage-dialog";
import { savedPromptInsertion } from "@/features/chat/prompt-storage/insert-prompt";
import { LibraryAttachmentTargetContext, type LibraryItem } from "@/features/library";
import { libraryFileName, libraryFileType } from "@/features/library/file-name";
import {
  COMPOSER_INPUT_SELECTOR, isSurfaceInForeground, useShortcut, useShortcutLabel,
} from "@/features/settings";
import { type CodingInputDraft, IMAGE_LIMITS, IMAGE_TYPES, MAX_IMAGE_BYTES } from "./input";

type View = "menu" | "prompts" | "library";

export function ComposerActions({
  draft, disabled, canMention, input, attach, mention, commitText,
}: {
  draft: CodingInputDraft;
  disabled: boolean;
  canMention: boolean;
  input: React.RefObject<HTMLTextAreaElement | null>;
  attach: () => void;
  mention: () => void;
  commitText: (text: string, cursor: number) => void;
}) {
  const target = useId();
  const [active, setActive] = useState<{ draft: CodingInputDraft; view: View } | null>(null);
  if (active && (active.draft !== draft || disabled)) setActive(null);
  const open = (view: View) => setActive({ draft, view });
  const menu = active?.view === "menu";
  const restore = useRef(false);
  const textFiles = useRef<HTMLInputElement>(null);
  const fileDraft = useRef<CodingInputDraft | null>(null);
  const toggleMenu = (show: boolean) => {
    if (show && !disabled) open("menu");
    else setActive((old) => old?.view === "menu" ? null : old);
  };
  const shortcut = useShortcutLabel("openComposerMenu");
  const fileShortcut = useShortcutLabel("attachFiles");
  const enabled = !disabled && (!active || menu);
  const foreground = () => isSurfaceInForeground(COMPOSER_INPUT_SELECTOR);
  useShortcut("attachFiles", attach, { enabled: enabled && !menu, claims: foreground });
  useShortcut("openComposerMenu", () => {
    restore.current = menu;
    toggleMenu(!menu);
  }, { enabled, claims: () => menu || foreground() });

  const images = useMemo(() => ({
    accepts: (item: LibraryItem) => !item.textOnly &&
      IMAGE_TYPES.includes(libraryFileType(libraryFileName(item), item.contentType)),
    maxBytes: MAX_IMAGE_BYTES,
    add: async (file: File) => {
      await draft.attach([file]);
      const errors = draft.getSnapshot().attachmentErrors;
      if (errors.length) throw new Error(errors.join(" "));
    },
  }), [draft]);
  const close = () => setActive(null);
  const focusPrompt = (event: Event) => {
    if (disabled) return;
    event.preventDefault();
    input.current?.focus({ preventScroll: true });
  };
  const insert = (text: string) => {
    const node = input.current;
    if (!node || disabled) return;
    const { selectionStart: start, selectionEnd: end, value } = node;
    const addition = savedPromptInsertion(value, start, end, text);
    const next = value.slice(0, start) + addition + value.slice(end);
    draft.syncText(next, { start, end });
    commitText(next, start + addition.length);
  };

  return (
    <>
      <DropdownMenu modal={false} open={menu} onOpenChange={toggleMenu}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Add context"
            title={shortcut ? `Add context (${shortcut})` : "Add context"}
            className="unsloth-composer-plus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            disabled={disabled}
          >
            <Plus className="size-5" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        {/* An exiting menu can take focus back from mention search. */}
        {menu && <DropdownMenuContent
          side="top" align="start" className="w-64"
          onEscapeKeyDown={() => { restore.current = true; }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restore.current) input.current?.focus({ preventScroll: true });
            restore.current = false;
          }}
        >
          <DropdownMenuItem onSelect={() => { restore.current = true; attach(); }} title={IMAGE_LIMITS}>
            <ImagePlus /> Attach images <DropdownMenuShortcut>{fileShortcut}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => { restore.current = true; fileDraft.current = draft; textFiles.current?.click(); }}
            title="Insert UTF-8 text or source files into the prompt (64 KiB total)"
          >
            <FileText /> Attach files <DropdownMenuShortcut>Text &amp; code</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => open("library")} title={IMAGE_LIMITS}>
            <Library /> Add from Library <DropdownMenuShortcut>Images</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => open("prompts")}>
            <BookOpen /> Saved prompts
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!canMention} onSelect={mention}>
            <AtSign /> {canMention ? "Mention files, skills or agents" : "Mentions need an open chat"}
          </DropdownMenuItem>
        </DropdownMenuContent>}
      </DropdownMenu>
      <input
        ref={textFiles}
        type="file"
        hidden
        multiple
        disabled={disabled}
        aria-label="Text and source files"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (!disabled && fileDraft.current === draft) void draft.attachText(files);
          fileDraft.current = null;
        }}
      />
      <PromptStorageDialog
        open={active?.view === "prompts"}
        onOpenChange={(show) => { if (!show) close(); }}
        onCloseAutoFocus={focusPrompt}
        onUse={insert}
        showPins={false}
      />
      {active?.view === "library" && (
        <LibraryAttachmentTargetContext.Provider value={target}>
          <LibraryAttachmentPicker onClose={close} images={images} onCloseAutoFocus={focusPrompt} />
        </LibraryAttachmentTargetContext.Provider>
      )}
    </>
  );
}
