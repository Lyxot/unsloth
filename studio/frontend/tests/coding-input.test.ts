// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import { CodingHttpError } from "../src/features/coding/errors.ts";
import {
  type CodingInputDraft,
  type CodingSkill,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  createInputDraft,
  editMentions,
  imageSignature,
  planImageAttachments,
  readCodingImage,
} from "../src/features/coding/input.ts";
import { codingRunAdapter } from "../src/features/coding/run-runtime.ts";
import { createCodingRun } from "../src/features/coding/run-session.ts";
import type { RunApi } from "../src/features/coding/run-types.ts";
import {
  memoryImageStorage,
  memorySubmissionStorage,
} from "./coding-storage-fixture.ts";

const selectSkill = (
  draft: CodingInputDraft,
  skill: CodingSkill,
  start: number,
  end: number,
) => draft.selectMention({ kind: "skill", skill }, start, end);
const skill = {
  name: "review",
  qualified_name: "plugin:alpha:review",
  description: "Review A",
};
test("qualified-name collisions stay distinct, edits track exact mentions and Unicode native ranges", () => {
  const draft = createInputDraft();
  draft.syncText("Please ");
  selectSkill(draft, skill, 7, 7);
  let text = draft.getSnapshot().text;
  selectSkill(
    draft,
    { ...skill, qualified_name: "plugin:beta:review" },
    text.length,
    text.length,
  );
  text = draft.getSnapshot().text;
  draft.syncText(`😀 ${text}`);
  const value = draft.input(`😀 ${text}`);
  assert.deepEqual(
    value.skill_mentions?.map(({ name }) => name),
    ["plugin:alpha:review", "plugin:beta:review"],
  );
  assert.equal(value.skill_mentions?.[0].start, 12); // 5 UTF-8 emoji/space bytes + 7 ASCII bytes
  assert.equal(value.skill_mentions?.[0].end, 32);
  const changed = draft
    .getSnapshot()
    .text.replace("alpha:review", "alpha:reviews");
  draft.syncText(changed);
  assert.deepEqual(
    draft.input(changed).skill_mentions?.map(({ name }) => name),
    ["plugin:beta:review"],
  );
  draft.syncText("replaced everything");
  assert.deepEqual(draft.input("replaced everything"), {});
});
test("disk skill input preserves its exact native descriptor path, including restored Unicode ranges", () => {
  const draft = createInputDraft();
  draft.syncText("😀 ");
  const selected = selectSkill(
    draft,
    {
      name: "review",
      qualified_name: "review",
      description: "Disk skill",
      path: "/effective/project/.agents/skills/review/SKILL.md",
    },
    3,
    3,
  );
  const extras = draft.input(selected.text);
  assert.deepEqual(extras.skill_mentions, [
    {
      name: "review",
      path: "/effective/project/.agents/skills/review/SKILL.md",
      start: 5,
      end: 12,
    },
  ]);
  const restored = createInputDraft();
  restored.restore({ text: selected.text, ...extras });
  assert.deepEqual(restored.input(selected.text), extras);
});

test("repeated selected skill insertion and replacement use explicit editing ranges without overlaps", () => {
  const draft = createInputDraft();
  const disk = {
    name: "review",
    qualified_name: "review",
    description: "Disk skill",
    path: "/project/review/SKILL.md",
  };
  selectSkill(draft, disk, 0, 0);
  selectSkill(draft, disk, 0, 0);
  let text = draft.getSnapshot().text;
  assert.equal(text, "@review @review ");
  assert.deepEqual(draft.input(text).skill_mentions, [
    { name: "review", path: disk.path, start: 0, end: 7 },
    { name: "review", path: disk.path, start: 8, end: 15 },
  ]);
  selectSkill(draft, disk, 0, 7);
  text = draft.getSnapshot().text;
  assert.equal(draft.input(text).skill_mentions?.length, 2);
  const length = text.length;
  selectSkill(draft, disk, length, length);
  assert.equal(draft.input(draft.getSnapshot().text).skill_mentions?.length, 3);
});

test("deleting selected versus literal repeated text respects the actual edit range", () => {
  const disk = {
    ...skill,
    qualified_name: "review",
    path: "/project/review/SKILL.md",
  };
  const selected = createInputDraft();
  selectSkill(selected, disk, 0, 0);
  selected.syncText("@review @review ", { start: 8, end: 8 });
  selected.syncText("@review ", { start: 0, end: 8 });
  assert.deepEqual(selected.input("@review "), {});

  const literal = createInputDraft();
  selectSkill(literal, disk, 0, 0);
  literal.syncText("@review @review ", { start: 8, end: 8 });
  literal.syncText("@review ", { start: 8, end: 16 });
  assert.deepEqual(literal.input("@review ").skill_mentions, [
    { name: "review", path: disk.path, start: 0, end: 7 },
  ]);
  // Replacing the selected occurrence with equal literal bytes still removes it.
  literal.syncText("@review ", { start: 0, end: 7 });
  assert.deepEqual(literal.input("@review "), {});

  const uncertain = createInputDraft();
  selectSkill(uncertain, disk, 0, 0);
  uncertain.syncText("@review @review ");
  assert.deepEqual(uncertain.input("@review @review "), {});
});

test("insertions at mention boundaries preserve the token; insertions inside invalidate it", () => {
  const mention = { name: "qualified", start: 0, end: 10, token: "@qualified" };
  assert.deepEqual(editMentions("@qualified", "x@qualified", [mention]), [
    { ...mention, start: 1, end: 11 },
  ]);
  assert.deepEqual(editMentions("@qualified", "@qualified ", [mention]), [
    mention,
  ]);
  assert.deepEqual(editMentions("@qualified", "@qualifiedx", [mention]), []);
  assert.deepEqual(editMentions("@qualified", "@quxalified", [mention]), []);
  assert.deepEqual(editMentions("@qualified", "", [mention]), []);
});
const png = (size: number) => {
  const bytes = new Uint8Array(size);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  return bytes;
};
const decoded =
  (width = 64, height = 64) =>
  async () => ({ width, height });

test("image attachment contract rejects unsupported, empty, oversized and spoofed images without silently adding them", async () => {
  await assert.rejects(
    readCodingImage(
      new File(["<svg/>"], "script.svg", { type: "image/svg+xml" }),
    ),
    /supported images/,
  );
  await assert.rejects(
    readCodingImage(new File([], "empty.png", { type: "image/png" })),
    /nonempty/,
  );
  await assert.rejects(
    readCodingImage(
      new File([png(MAX_IMAGE_BYTES + 1)], "big.png", { type: "image/png" }),
      decoded(),
    ),
    /at most 10 MiB/,
  );
  await assert.rejects(
    readCodingImage(new File(["not a PNG"], "fake.png", { type: "image/png" })),
    /do not match/,
  );
  await assert.rejects(
    readCodingImage(
      new File([png(64)], "huge.png", { type: "image/png" }),
      decoded(4097, 10),
    ),
    /4096 × 4096/,
  );
  await assert.rejects(
    readCodingImage(
      new File([png(64)], "broken.png", { type: "image/png" }),
      async () => {
        throw new Error("decode");
      },
    ),
    /cannot be decoded/,
  );
  assert.equal(
    imageSignature(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])),
    "image/png",
  );
  assert.equal(imageSignature(new Uint8Array([255, 216, 255])), "image/jpeg");
});

test("images above the old 512 KiB cap are accepted up to exactly 10 MiB, with exact base64 bytes", async () => {
  // The baseline rejected this 662,321-byte screenshot size.
  const medium = await readCodingImage(
    new File([png(662_321)], "screenshot.png", { type: "image/png" }),
    decoded(),
  );
  assert.equal(medium.bytes, 662_321);
  assert.deepEqual(
    Buffer.from(medium.data, "base64"),
    Buffer.from(png(662_321)),
  );
  const boundary = await readCodingImage(
    new File([png(MAX_IMAGE_BYTES)], "boundary.png", { type: "image/png" }),
    decoded(4096, 4096),
  );
  assert.equal(boundary.bytes, MAX_IMAGE_BYTES);
  assert.equal(boundary.data.length, Math.ceil(MAX_IMAGE_BYTES / 3) * 4);
});

test("count and 20 MiB total bounds are enforced before reading and on add", () => {
  const draft = createInputDraft();
  const image = {
    id: "image",
    filename: "visual.png",
    mime_type: "image/png",
    data: "AA==",
    bytes: MAX_IMAGE_BYTES,
  };
  draft.addImages([image, { ...image, id: "second" }]);
  assert.equal(MAX_TOTAL_IMAGE_BYTES, 2 * MAX_IMAGE_BYTES);
  assert.throws(
    () => draft.addImages([{ ...image, id: "extra", bytes: 1 }]),
    /total at most 20 MiB/,
  );
  assert.equal(draft.getSnapshot().images.length, 2);
  draft.removeAttachment("image");
  assert.deepEqual(draft.getSnapshot().images.map(({ id }) => id), ["second"]);
  draft.removeAttachment("second");
  assert.deepEqual(draft.getSnapshot().images, []);
  assert.throws(
    () =>
      draft.addImages(
        Array.from({ length: 5 }, (_, index) => ({
          ...image,
          id: String(index),
          bytes: 1,
        })),
      ),
    /at most 4/,
  );
  const file = (name: string, size: number, type = "image/png") => ({
    name,
    size,
    type,
  });
  const planned = planImageAttachments(
    [{ bytes: 6 * 1024 * 1024 }],
    [{ bytes: 6 * 1024 * 1024 }],
    [
      file("ok.png", 8 * 1024 * 1024),
      file("over-total.png", 1024),
      file("notes.pdf", 10, "application/pdf"),
      file("too-big.png", MAX_IMAGE_BYTES + 1),
      file("empty.png", 0),
      file("small.png", 1),
    ],
  );
  assert.deepEqual(
    planned.accepted.map((item) => item.name),
    ["ok.png"],
    "current + pending + new stays within 20 MiB",
  );
  assert.deepEqual(
    planned.errors.map((error) => error.split(":")[0]),
    ["over-total.png", "notes.pdf", "too-big.png", "empty.png", "small.png"],
  );
  assert.match(planned.errors[0], /total at most 20 MiB/);
  assert.match(planned.errors[1], /PNG, JPEG, WebP or GIF/);
  const counted = planImageAttachments(
    [{ bytes: 1 }, { bytes: 1 }, { bytes: 1 }],
    [],
    [file("fourth.png", 1), file("fifth.png", 1)],
  );
  assert.deepEqual(
    counted.accepted.map((item) => item.name),
    ["fourth.png"],
  );
  assert.match(counted.errors[0], /fifth.png: attach at most 4 images/);
});

async function harness(
  storage = memorySubmissionStorage(),
  images = memoryImageStorage(),
) {
  const calls: unknown[] = [];
  let deliver!: (value: unknown) => Promise<void>;
  let failure: Error | null = null;
  const api: RunApi = {
    async setMode() {
      throw new Error("Rich input must not change coding mode");
    },
    async decidePlan() {
      throw new Error("Rich input must not decide a native plan");
    },
    async answer() {
      throw new Error("Input tests must not answer a question");
    },
    async configure() {
      throw new Error("Unexpected configuration change in rich-input test");
    },
    async checkOverlap() {
      return { cwd: "/project", conversations: [] };
    },
    async readChild() {
      throw new Error("Input submission must not inspect child attempts");
    },
    async submit(id, key, text, extras) {
      calls.push(structuredClone({ id, key, text, ...extras }));
      if (failure) throw failure;
      return {
        conversation_id: id,
        submission_key: key,
        request_id: "native-request",
      };
    },
    async cancel(id, requestId) {
      return {
        conversation_id: id,
        request_id: requestId,
        cancel_requested: true,
      };
    },
    async readPublicEntry() {
      throw new Error("No referenced entry expected in this fixture.");
    },
    async readEntries(_id, cut) {
      return {
        cut,
        rows: [],
        older: false,
        newer: false,
        first_id: null,
        last_id: null,
      };
    },
    async watch(_id, signal, _connected, onView) {
      deliver = onView;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  };
  const run = createCodingRun("conversation", api, () => "submission-exact", {
    storage: () => storage,
    imageStorage: () => images,
  });
  run.connect();
  await deliver({
    subscription: "view",
    position: 1,
    event: {
      type: "start",
      root: { cut: { journal: "root", leaf: null }, live_invocations: [] },
      state: {
        info: { id: "conversation", cwd: "/project" },
        configuration: {
          provider: "external",
          model: "vision",
          mode: "build",
          reasoning: null,
        },
        active_request: null,
        requests: [],
        user_requests: [],
      },
    },
  });
  return {
    run,
    calls,
    fail(reason: Error | null) {
      failure = reason;
    },
  };
}
test("reopening preserves the full rich-input payload and retries its original identity", async () => {
  const storage = memorySubmissionStorage();
  // One image store across both runs stands in for IndexedDB surviving reload.
  const images = memoryImageStorage();
  const first = await harness(storage, images);
  first.fail(new Error("Lost response"));
  const extras = {
    skill_mentions: [
      { name: "review", path: "/project/skill.md", start: 0, end: 7 },
    ],
    images: [{ mime_type: "image/png", data: "original-image-bytes" }],
  };
  await first.run.send("@review inspect", extras);
  const expected = structuredClone(first.calls[0]);
  first.run.detach();
  extras.images[0].data = "changed after send";
  const reopened = await harness(storage, images);
  assert.equal(
    reopened.calls.length,
    0,
    "reopen must not replay automatically",
  );
  const restored = reopened.run.getSnapshot().uncertainSubmission;
  assert.equal(
    restored?.images,
    undefined,
    "image bytes are not kept in the small localStorage record",
  );
  assert.equal(restored?.image_manifest?.length, 1);
  assert.equal(restored?.image_manifest?.[0].mime_type, "image/png");
  assert.equal(await reopened.run.retrySubmission(), true);
  assert.deepEqual(reopened.calls, [expected]);
  assert.equal(reopened.run.getSnapshot().uncertainSubmission, null);
  reopened.run.detach();
});

test("uncertain delivery retains the exact text/skill/image snapshot and retries the same key, with no accepted local row", async () => {
  const h = await harness();
  h.fail(new Error("Lost response"));
  const input = {
    skill_mentions: [{ name: skill.qualified_name, start: 0, end: 20 }],
    images: [{ mime_type: "image/png", data: "exact-image-bytes" }],
  };
  await h.run.send("@plugin:alpha:review", input);
  input.images[0].data = "later edit";
  input.skill_mentions[0].name = "other";
  assert.equal(
    h.run.getSnapshot().uncertainSubmission?.images?.[0].data,
    "exact-image-bytes",
  );
  assert.deepEqual(h.run.getSnapshot().rows, []);
  h.fail(null);
  await h.run.retrySubmission();
  assert.deepEqual(h.calls[0], h.calls[1]);
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  h.run.detach();
});
test("native rejection retains actionable rich input for restoration; adapter never marks it accepted", async () => {
  const h = await harness();
  h.fail(new CodingHttpError(422, "Provider does not support images"));
  const draft = createInputDraft();
  draft.syncText("@plugin:alpha:review ");
  selectSkill(draft, skill, 0, draft.getSnapshot().text.length);
  draft.addImages([
    {
      id: "visual",
      filename: "visual.png",
      mime_type: "image/png",
      data: "AA==",
      bytes: 1,
    },
  ]);
  const text = draft.getSnapshot().text;
  const onNew = codingRunAdapter(h.run.getSnapshot(), h.run, draft).onNew;
  assert.ok(onNew);
  await onNew({
    parentId: null,
    sourceId: null,
    role: "user",
    content: [{ type: "text", text }],
    attachments: [],
    createdAt: new Date(),
    metadata: { custom: {} },
    runConfig: {},
  });
  const rejected = h.run.getSnapshot().rejectedSubmission;
  assert.ok(rejected);
  assert.equal(rejected.text, text);
  assert.equal(rejected.images?.length, 1);
  assert.equal(
    draft.getSnapshot().images.length,
    0,
    "the sent message consumed its input; the rejection retains it",
  );
  draft.restore(rejected);
  assert.equal(
    draft.getSnapshot().images.length,
    1,
    "Restore input brings it back",
  );
  assert.equal(h.run.getSnapshot().uncertainSubmission, null);
  assert.deepEqual(h.run.getSnapshot().rows, []);
  const restored = createInputDraft();
  restored.restore(rejected);
  assert.deepEqual(restored.input(text), {
    skill_mentions: rejected.skill_mentions,
    images: rejected.images,
  });
  h.run.detach();
});

test("appending review feedback preserves text and mentions and publishes an external edit", () => {
  const draft = createInputDraft();
  draft.syncText("Use ");
  selectSkill(draft, skill, 4, 4);
  const previous = draft.getSnapshot();
  const originalMentions = draft.input(previous.text).skill_mentions;
  const insertions: string[] = [];
  const unsubscribe = draft.subscribe(text => {
    if (text !== undefined) insertions.push(text);
  });
  draft.appendText("Please keep the original fallback.");
  const expected = previous.text + "\n\nPlease keep the original fallback.";
  assert.deepEqual(insertions, [expected]);
  const input = draft.input(expected);
  assert.equal(draft.getSnapshot().text, expected);
  assert.deepEqual(input.skill_mentions, originalMentions);
  assert.equal(input.skill_mentions?.length, 1);
  unsubscribe();
});
