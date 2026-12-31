// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { documentKind } from "../../components/file-viewer/kind";
import {
  decodeHtmlAttachmentBytes,
  extractDocxAttachmentText,
  extractHtmlAttachmentText,
  extractOfficeAttachmentText,
  assertDocumentAttachmentSize,
  isHtmlAttachment,
  isTextAttachment,
} from "../chat/attachment-content";
import { MAX_OPEN_DOCUMENT_ARCHIVE_BYTES, isServerReadAttachmentName } from "../chat/open-document-accept";
import { readableText } from "../chat/readable-text";
import { readPdf } from "../chat/read-pdf";
import {
  MAX_TEXT_ATTACHMENT_BYTES,
  isBinaryOfficeTemplate,
  isTextAttachmentName,
  readTextAttachment,
} from "../chat/text-attachment-accept";

export async function readCodingDocument(file: File, signal: AbortSignal): Promise<string> {
  const { name, type } = file;
  const serverRead = async () => {
    const { extractServerDocumentText } = await import("../chat/server-document");
    signal.throwIfAborted();
    return extractServerDocumentText(file);
  };
  if (isServerReadAttachmentName(name) || await isBinaryOfficeTemplate(file)) return serverRead();
  signal.throwIfAborted();
  const text = isTextAttachment(name, type) || isTextAttachmentName(name);
  if (text || type.startsWith("text/") || isHtmlAttachment(name, type)) {
    if (file.size > MAX_TEXT_ATTACHMENT_BYTES) throw new Error(`${name}: choose a text file up to 20 MiB.`);
    if (text || !isHtmlAttachment(name, type)) return readableText(name, await readTextAttachment(file));
    return extractHtmlAttachmentText(decodeHtmlAttachmentBytes(new Uint8Array(await file.arrayBuffer())));
  }
  const kind = documentKind(name, type);
  if (kind === "docx") return extractDocxAttachmentText(file, signal);
  if (kind === "pdf") {
    // The server's scan fallback can invoke a vision model before Send.
    assertDocumentAttachmentSize(file, "PDF");
    const { text, notes, hasScannedPage } = await readPdf(file, undefined, signal);
    if (!text && hasScannedPage)
      throw new Error(`${name}: attach a text version or add the scanned pages as images.`);
    const warning = hasScannedPage ? "[Scanned pages omitted. Attach a text version or add those pages as images.]" : "";
    return [text, notes, warning].filter(Boolean).join("\n\n");
  }
  if (kind === "sheet" || kind === "slides") {
    if (file.size > MAX_OPEN_DOCUMENT_ARCHIVE_BYTES && /\.(xlsx|xlsm|pptx)$/i.test(name)) return serverRead();
    return extractOfficeAttachmentText(file, kind === "sheet" ? "XLSX" : "PPTX");
  }
  throw new Error(`${name}: attach text, code, a readable document or a PNG, JPEG, WebP or GIF image.`);
}
