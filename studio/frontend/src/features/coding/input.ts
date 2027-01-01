// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { AUTH_SESSION_CLEARED_EVENT } from "../auth/session-events.ts";
import { libraryFileType } from "../library/file-name.ts";
import { createRequestId } from "../../lib/request-id.ts";

/** Browser feedback bounds. Studio and the plugin validate independently. */
const MAX_PROMPT_BYTES = 65_536;
export const PROMPT_LIMIT = "The prompt must fit in 64 KiB of UTF-8 text. Shorten it or mention a project file with @.";
export const promptTooLong = (text: string) =>
  text.length > MAX_PROMPT_BYTES / 3 && new TextEncoder().encode(text).length > MAX_PROMPT_BYTES;

function documentText(filename: string, text: string) {
  if (promptTooLong(text)) throw new Error(`${filename}: ${PROMPT_LIMIT}`);
  if (!text.trim() || /[\x00-\x08\x0b\x0e-\x1f]/.test(text))
    throw new Error(`${filename}: choose a file containing readable text.`);
  return text.replace(/\r\n?/g, "\n");
}

export function promptWithFiles(prompt: string, documents: DraftDocument[]) {
  if (!documents.length || prompt.trimStart().startsWith("/")) return prompt;
  const blocks = documents.map(({ filename, text }) => {
    const name = filename.replace(/[\r\n`]/g, "_");
    const fence = "`".repeat(Math.max(3, ...(text.match(/`{3,}/g) ?? []).map((run) => run.length + 1)));
    return `File: ${name}\n${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
  });
  return [prompt, ...blocks].filter(Boolean).join("\n\n");
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGES = 4;
export const MAX_IMAGE_DIMENSION = 4096;
/** Native admission accepts at most 64 selected mentions of every kind combined. */
export const MAX_MENTIONS = 64;
export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];
export const IMAGE_LIMITS =
  "PNG, JPEG, WebP or GIF · up to 4 images, 10 MiB each, 20 MiB total";

export interface CodingSkill {
  name: string;
  qualified_name: string;
  description: string;
  path?: string | null;
  bundled?: boolean;
}
/** Native effective subagent identity; selecting one never launches it. */
export interface CodingSubagent {
  name: string;
  description: string;
  plan_eligible: boolean;
}
export interface SkillMention {
  name: string;
  path?: string | null;
  start: number;
  end: number;
}
export interface SubagentMention {
  name: string;
  start: number;
  end: number;
}
/** A host catalog entry: exact project path identity, never file contents. */
export interface CodingFile {
  path: string;
  kind: "file" | "directory";
}
export interface FileMention extends CodingFile {
  start: number;
  end: number;
}
/** The visible native reference for a catalog path: `@path`, or
 * `@"path with spaces"`; directories end in `/`. There are no escapes, so a
 * path the grammar cannot carry (a quote with whitespace, a `#` line suffix,
 * control characters) has no token and cannot be selected. */
export function fileMentionToken(file: CodingFile): string | null {
  const visible =
    file.kind === "directory" ? `${file.path.replace(/\/+$/, "")}/` : file.path;
  if (!file.path || visible.includes("#") || /\p{Cc}/u.test(visible))
    return null;
  if (!/\s/u.test(visible)) return `@${visible}`;
  return visible.includes('"') ? null : `@"${visible}"`;
}
export interface CodingImage {
  mime_type: string;
  data: string;
}
export interface CodingInputExtras {
  skill_mentions?: SkillMention[];
  subagent_mentions?: SubagentMention[];
  file_mentions?: FileMention[];
  images?: CodingImage[];
}
export type FollowUpDelivery = "queue" | "steer";

export interface CodingInput extends CodingInputExtras {
  delivery?: FollowUpDelivery;
  text: string;
}
export type MentionChoice =
  | { kind: "skill"; skill: CodingSkill }
  | { kind: "subagent"; subagent: CodingSubagent }
  | { kind: "file"; file: CodingFile };
/** A selected native identity. The token text alone never authorizes one. */
export type DraftMention =
  | {
      kind: "skill";
      name: string;
      path?: string | null;
      token: string;
      start: number;
      end: number;
    }
  | {
      kind: "subagent";
      name: string;
      token: string;
      start: number;
      end: number;
    }
  | {
      kind: "file";
      path: string;
      fileKind: CodingFile["kind"];
      token: string;
      start: number;
      end: number;
    };
export interface DraftImage extends CodingImage {
  id: string;
  filename: string;
  bytes: number;
  order?: number;
}
export interface DraftDocument {
  id: string;
  filename: string;
  type: string;
  order: number;
  text: string;
}
type OrderedFile = { file: File; order: number };

async function readDocuments(files: OrderedFile[], controller: AbortController) {
  const cancel = () => controller.abort();
  globalThis.addEventListener?.(AUTH_SESSION_CLEARED_EVENT, cancel);
  try {
    const { readCodingDocument } = await import("./document-input.ts");
    const documents: DraftDocument[] = [];
    for (const { file, order } of files) {
      controller.signal.throwIfAborted();
      const text = await readCodingDocument(file, controller.signal);
      documents.push({
        id: createRequestId(),
        filename: file.name,
        type: file.type,
        order,
        text: documentText(file.name, text),
      });
    }
    controller.signal.throwIfAborted();
    return documents;
  } finally {
    globalThis.removeEventListener?.(AUTH_SESSION_CLEARED_EVENT, cancel);
  }
}

export interface ReadingAttachment {
  controller?: AbortController;
  id: string;
  filename: string;
  bytes: number;
  order: number;
}
export interface InputDraft {
  text: string;
  mentions: DraftMention[];
  images: DraftImage[];
  documents: DraftDocument[];
  /** Attachments still being read; Send waits until every one settles. */
  reading: ReadingAttachment[];
  /** Why the latest attachments were refused or failed to read. */
  attachmentErrors: string[];
}
type Ranged = { token: string; start: number; end: number };

export const mentionName = (choice: MentionChoice) =>
  choice.kind === "skill"
    ? choice.skill.qualified_name
    : choice.kind === "subagent"
      ? choice.subagent.name
      : choice.file.path;
const mentionToken = (choice: MentionChoice) =>
  choice.kind === "file"
    ? fileMentionToken(choice.file)
    : `@${mentionName(choice)}`;

/** Preserve selections only when their exact text survives an edit. JS offsets
 * are kept locally; serialize into native UTF-8 byte ranges at submission.
 * `edit` is the browser-reported replacement; without it (undo, unknown input
 * types) the edit is inferred from the common prefix/suffix, and any token that
 * occurs more than once is dropped rather than guessed. */
export function editMentions<M extends Ranged>(
  before: string,
  after: string,
  mentions: M[],
  edit?: { start: number; end: number },
): M[] {
  if (before === after && edit === undefined) return mentions;
  let start = edit?.start ?? 0;
  let oldEnd = edit?.end ?? before.length;
  let newEnd = oldEnd + after.length - before.length;
  if (edit) {
    if (
      start < 0 ||
      oldEnd < start ||
      oldEnd > before.length ||
      newEnd < start ||
      before.slice(0, start) !== after.slice(0, start) ||
      before.slice(oldEnd) !== after.slice(newEnd)
    )
      return [];
  } else {
    while (
      start < before.length &&
      start < after.length &&
      before[start] === after[start]
    )
      start++;
    newEnd = after.length;
    while (
      oldEnd > start &&
      newEnd > start &&
      before[oldEnd - 1] === after[newEnd - 1]
    ) {
      oldEnd--;
      newEnd--;
    }
  }
  const delta = newEnd - oldEnd;
  return mentions.flatMap((mention) => {
    if (
      !edit &&
      [before, after].some((text) => {
        const first = text.indexOf(mention.token);
        return first >= 0 && text.indexOf(mention.token, first + 1) >= 0;
      })
    )
      return [];
    // Inserting strictly inside a mention invalidates it, as does any replacement
    // touching its range. Adjacent insertion only shifts an intact mention.
    if (
      (start < mention.end && oldEnd > mention.start) ||
      (oldEnd === start && start > mention.start && start < mention.end)
    )
      return [];
    const next =
      mention.start >= oldEnd
        ? { ...mention, start: mention.start + delta, end: mention.end + delta }
        : mention;
    const suffix = after[next.end];
    return after.slice(next.start, next.end) === next.token &&
      (!suffix || /[\s.,!?;()[\]{}]/.test(suffix))
      ? [next]
      : [];
  });
}

/** Native extras for exactly the selected identities, as UTF-8 byte ranges. */
export function mentionExtras(
  text: string,
  mentions: DraftMention[],
): Pick<
  CodingInputExtras,
  "skill_mentions" | "subagent_mentions" | "file_mentions"
> {
  const encoder = new TextEncoder();
  const skills: SkillMention[] = [];
  const subagents: SubagentMention[] = [];
  const files: FileMention[] = [];
  for (const mention of mentions) {
    if (text.slice(mention.start, mention.end) !== mention.token)
      throw new Error(
        "A selected mention changed. Select it again before Send.",
      );
    const range = {
      start: encoder.encode(text.slice(0, mention.start)).length,
      end: encoder.encode(text.slice(0, mention.end)).length,
    };
    if (mention.kind === "skill")
      skills.push({
        name: mention.name,
        ...(mention.path !== undefined ? { path: mention.path } : {}),
        ...range,
      });
    else if (mention.kind === "subagent")
      subagents.push({ name: mention.name, ...range });
    else files.push({ path: mention.path, kind: mention.fileKind, ...range });
  }
  return {
    ...(skills.length ? { skill_mentions: skills } : {}),
    ...(subagents.length ? { subagent_mentions: subagents } : {}),
    ...(files.length ? { file_mentions: files } : {}),
  };
}

const imageBytes = (images: readonly { bytes: number }[]) =>
  images.reduce((total, image) => total + image.bytes, 0);
function boundedImages(images: DraftImage[]) {
  if (images.length > MAX_IMAGES)
    throw new Error(`Attach at most ${MAX_IMAGES} images.`);
  if (imageBytes(images) > MAX_TOTAL_IMAGE_BYTES)
    throw new Error("Images must total at most 20 MiB per coding submission.");
  return images;
}

/** Tracks input associations only; assistant-ui retains ownership of the text
 * field. File reads belong to the draft that started them: a draft taken over
 * by a created conversation brings them along, an abandoned one keeps them. */
export function createInputDraft() {
  let nextOrder = 0;
  let state: InputDraft = {
    text: "",
    mentions: [],
    images: [],
    documents: [],
    reading: [],
    attachmentErrors: [],
  };
  const listeners = new Set<(insertedText?: string) => void>();
  const publish = (next: InputDraft, insertedText?: string) => {
    state = next;
    for (const listener of listeners) listener(insertedText);
  };
  const cancelReads = () => {
    for (const item of state.reading) item.controller?.abort();
    return state.reading.filter((item) => !item.controller);
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: (insertedText?: string) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    appendText(addition: string) {
      const text = state.text ? state.text + "\n\n" + addition : addition;
      publish({ ...state, text }, text);
    },
    syncText(text: string, edit?: { start: number; end: number }) {
      publish({
        ...state,
        text,
        mentions: editMentions(state.text, text, state.mentions, edit),
      });
    },
    selectMention(choice: MentionChoice, start: number, end: number) {
      const name = mentionName(choice);
      const token = mentionToken(choice);
      if (!token)
        throw new Error("This path cannot be written as an @ reference.");
      const kept = state.mentions.filter(
        (mention) => mention.end <= start || mention.start >= end,
      );
      if (kept.length >= MAX_MENTIONS)
        throw new Error(`Select at most ${MAX_MENTIONS} mentions per prompt.`);
      const before = state.text.slice(0, start);
      const gap = before && !/[\s([{>]$/.test(before) ? " " : "";
      const after = state.text.slice(end);
      const text = `${before}${gap}${token}${after.startsWith(" ") ? "" : " "}${after}`;
      // A selected insertion supplies the actual replacement range. Inferring
      // edits from equal tokens can misidentify prepend as append and duplicate
      // ranges; shift untouched associations using the explicit edit instead.
      const delta = text.length - state.text.length;
      const mentions = kept.map((mention) =>
        mention.start >= end
          ? {
              ...mention,
              start: mention.start + delta,
              end: mention.end + delta,
            }
          : mention,
      );
      start += gap.length;
      const selected: DraftMention =
        choice.kind === "skill"
          ? {
              kind: "skill",
              name,
              ...(choice.skill.path !== undefined
                ? { path: choice.skill.path }
                : {}),
              token,
              start,
              end: start + token.length,
            }
          : choice.kind === "subagent"
            ? {
                kind: "subagent",
                name,
                token,
                start,
                end: start + token.length,
              }
            : {
                kind: "file",
                path: choice.file.path,
                fileKind: choice.file.kind,
                token,
                start,
                end: start + token.length,
              };
      publish({
        ...state,
        text,
        mentions: [...mentions, selected].sort((a, b) => a.start - b.start),
      });
      return { text, cursor: start + token.length + 1 };
    },
    addImages(images: DraftImage[]) {
      publish({
        ...state,
        images: boundedImages([...state.images, ...images]),
      });
    },
    async attach(
      files: File[] | { names: string[]; files: Promise<File[]> },
      { imagesOnly = false, readImage = readCodingImage } = {},
    ) {
      let order = nextOrder;
      let drop: ReadingAttachment | undefined;
      if (Array.isArray(files)) {
        if (!files.length) return [];
        nextOrder += files.length;
      } else {
        nextOrder += files.names.length;
        const controller = new AbortController();
        drop = { id: createRequestId(), filename: files.names.join(", "), bytes: 0, order, controller };
        publish({ ...state, reading: [...state.reading, drop], attachmentErrors: [] });
        const cancel = () => controller.abort();
        globalThis.addEventListener?.(AUTH_SESSION_CLEARED_EVENT, cancel);
        try {
          files = await files.files;
        } finally {
          globalThis.removeEventListener?.(AUTH_SESSION_CLEARED_EVENT, cancel);
        }
        if (!state.reading.includes(drop)) return [];
        if (controller.signal.aborted) files = [];
      }
      const documents: OrderedFile[] = [];
      const images: (FileLike & OrderedFile)[] = [];
      for (const file of files) {
        const type = libraryFileType(file.name, file.type);
        if (imagesOnly || IMAGE_TYPES.includes(type))
          images.push({ file, order, type, name: file.name, size: file.size });
        else documents.push({ file, order });
        order++;
      }
      const pending = state.reading.filter((item) => !item.controller);
      const { accepted, errors } = planImageAttachments(state.images, pending, images);
      const entries = accepted.map(({ file, type, order }) => ({
        file: type === file.type ? file : new File([file], file.name, { type }),
        reading: { id: createRequestId(), filename: file.name, bytes: file.size, order },
      }));
      if (documents.length > 16) {
        errors.push("Choose at most 16 files at a time.");
        documents.length = 0;
      }
      const selection = documents.length ? {
        id: createRequestId(), filename: documents.map(({ file }) => file.name).join(", "),
        bytes: 0, order: documents[0].order, controller: new AbortController(),
      } : null;
      publish({
        ...state,
        reading: [
          ...state.reading.filter((item) => item !== drop),
          ...entries.map((entry) => entry.reading),
          ...(selection ? [selection] : []),
        ],
        attachmentErrors: [...errors],
      });
      const settle = async (
        reading: ReadingAttachment,
        read: () => Promise<DraftImage | DraftDocument[]>,
      ) => {
        let next: InputDraft;
        try {
          const added = await read();
          if (!state.reading.includes(reading)) return;
          if (Array.isArray(added)) {
            const all = [...state.documents, ...added].sort((a, b) => a.order - b.order);
            if (promptTooLong(promptWithFiles(state.text, all))) throw new Error(PROMPT_LIMIT);
            if (state.text.trimStart().startsWith("/"))
              throw new Error("Start a regular prompt to attach files outside a slash command.");
            next = { ...state, documents: all };
          } else {
            const images = boundedImages([...state.images, { ...added, order: reading.order }]);
            next = { ...state, images: images.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)) };
          }
        } catch (cause) {
          if (!state.reading.includes(reading)) return;
          const error = cause instanceof Error ? cause.message : `${reading.filename}: could not read the file.`;
          errors.push(error);
          next = { ...state, attachmentErrors: [...state.attachmentErrors, error] };
        }
        publish({ ...next, reading: state.reading.filter((item) => item !== reading) });
      };
      const reads = entries.map(({ file, reading }) => settle(reading, () => readImage(file)));
      if (selection) reads.push(settle(selection, () => readDocuments(documents, selection.controller)));
      await Promise.all(reads);
      return errors;
    },
    editDocument(id: string, value: string) {
      const documents = state.documents.map((item) => item.id === id
        ? { ...item, text: documentText(item.filename, value) }
        : item);
      if (promptTooLong(promptWithFiles(state.text, documents))) throw new Error(PROMPT_LIMIT);
      publish({ ...state, documents });
    },
    removeAttachment(id: string) {
      state.reading.find((item) => item.id === id)?.controller?.abort();
      publish({
        ...state,
        documents: state.documents.filter((item) => item.id !== id),
        images: state.images.filter((item) => item.id !== id),
        reading: state.reading.filter((item) => item.id !== id),
      });
    },
    dismissAttachmentErrors() {
      publish({ ...state, attachmentErrors: [] });
    },
    input(text: string): CodingInputExtras {
      const mentions = editMentions(state.text, text, state.mentions);
      return {
        ...mentionExtras(text, mentions),
        ...(state.images.length
          ? {
              images: state.images.map(({ mime_type, data }) => ({
                mime_type,
                data,
              })),
            }
          : {}),
      };
    },
    /** Only image reads carry over to a replacement prompt. */
    clear() {
      publish({ ...state, text: "", mentions: [], images: [], documents: [], reading: cancelReads() });
    },
    restore(input: CodingInput) {
      const decoder = new TextDecoder();
      const bytes = new TextEncoder().encode(input.text);
      const offsets = (mention: { start: number; end: number }) => ({
        start: decoder.decode(bytes.slice(0, mention.start)).length,
        end: decoder.decode(bytes.slice(0, mention.end)).length,
        token: decoder.decode(bytes.slice(mention.start, mention.end)),
      });
      publish({
        ...state,
        text: input.text,
        documents: [],
        reading: cancelReads(),
        mentions: [
          ...(input.skill_mentions ?? []).map(
            (mention): DraftMention => ({
              kind: "skill",
              ...mention,
              ...offsets(mention),
            }),
          ),
          ...(input.subagent_mentions ?? []).map(
            (mention): DraftMention => ({
              kind: "subagent",
              ...mention,
              ...offsets(mention),
            }),
          ),
          ...(input.file_mentions ?? []).map(
            (mention): DraftMention => ({
              kind: "file",
              path: mention.path,
              fileKind: mention.kind,
              ...offsets(mention),
            }),
          ),
        ].sort((a, b) => a.start - b.start),
        images: (input.images ?? []).map((image, index) => ({
          ...image,
          id: createRequestId(),
          filename: `Restored image ${index + 1}`,
          bytes: Math.floor((image.data.length * 3) / 4),
        })),
      }, input.text);
    },
  };
}
export type CodingInputDraft = ReturnType<typeof createInputDraft>;

export function imageSignature(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every(
      (byte, index) => bytes[index] === byte,
    )
  )
    return "image/png";
  if (
    bytes.length >= 3 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255
  )
    return "image/jpeg";
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.slice(start, end));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP")
    return "image/webp";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(0, 6)))
    return "image/gif";
  return null;
}

/** Chunked so multi-megabyte images neither overflow argument limits nor build
 * one rope string per byte. */
export function base64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** The browser's native encoder where present; exact chunked bytes otherwise. */
async function encodeBase64(file: Blob): Promise<string> {
  if (typeof FileReader === "undefined")
    return base64Bytes(new Uint8Array(await file.arrayBuffer()));
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return url.slice(url.indexOf(",") + 1);
}

type FileLike = Pick<File, "name" | "size" | "type">;
/** Count/size feedback before any bytes are read. Rejected files are named. */
export function planImageAttachments<F extends FileLike>(
  current: readonly { bytes: number }[],
  pending: readonly { bytes: number }[],
  files: readonly F[],
): { accepted: F[]; errors: string[] } {
  const accepted: F[] = [];
  const errors: string[] = [];
  let count = current.length + pending.length;
  let total = imageBytes(current) + imageBytes(pending);
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type))
      errors.push(`${file.name}: attach PNG, JPEG, WebP or GIF images only.`);
    else if (!file.size || file.size > MAX_IMAGE_BYTES)
      errors.push(`${file.name}: image must be nonempty and at most 10 MiB.`);
    else if (count >= MAX_IMAGES)
      errors.push(`${file.name}: attach at most ${MAX_IMAGES} images.`);
    else if (total + file.size > MAX_TOTAL_IMAGE_BYTES)
      errors.push(`${file.name}: images must total at most 20 MiB.`);
    else {
      accepted.push(file);
      count++;
      total += file.size;
    }
  }
  return { accepted, errors };
}

export type ImageDecoder = (
  file: Blob,
  mime: string,
  data: string,
) => Promise<{ width: number; height: number }>;
const decodeInBrowser: ImageDecoder = async (file, mime, data) => {
  const image = new Image();
  const url =
    typeof URL.createObjectURL === "function"
      ? URL.createObjectURL(file)
      : `data:${mime};base64,${data}`;
  image.src = url;
  try {
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  } finally {
    if (url.startsWith("blob:")) URL.revokeObjectURL(url);
  }
};

export async function readCodingImage(
  file: File,
  decode: ImageDecoder = decodeInBrowser,
): Promise<DraftImage> {
  if (!IMAGE_TYPES.includes(file.type))
    throw new Error(
      `${file.name}: supported images are PNG, JPEG, WebP and GIF.`,
    );
  if (!file.size || file.size > MAX_IMAGE_BYTES)
    throw new Error(`${file.name}: image must be nonempty and at most 10 MiB.`);
  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (imageSignature(header) !== file.type)
    throw new Error(
      `${file.name}: image bytes do not match its declared type.`,
    );
  const data = await encodeBase64(file);
  // Browser decode is a usability check. The authenticated host/native boundary
  // independently validates bytes; client validation is never authority.
  let size: { width: number; height: number };
  try {
    size = await decode(file, file.type, data);
  } catch {
    throw new Error(`${file.name}: image cannot be decoded.`);
  }
  if (size.width > MAX_IMAGE_DIMENSION || size.height > MAX_IMAGE_DIMENSION)
    throw new Error(
      `${file.name}: image dimensions must be at most 4096 × 4096.`,
    );
  return {
    id: createRequestId(),
    filename: file.name,
    mime_type: file.type,
    data,
    bytes: file.size,
  };
}
