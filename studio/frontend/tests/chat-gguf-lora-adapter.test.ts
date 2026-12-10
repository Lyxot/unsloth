// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attachedLoraAdapters,
  downloadedLoraRows,
  loraAdapterChoices,
  loraAdapterLabel,
  withLoraAdapter,
  withoutLoraAdapter,
} from "../src/features/model-picker/model-config/lora-adapter-args.ts";
import {
  mlxLoraAdapterChoices,
  mlxLoraAdapterLabel,
  mlxLoraAdapterList,
} from "../src/features/model-picker/model-config/mlx-lora-adapter.ts";

import { enText } from "./helpers/en-text.ts";
import { readSrc } from "./helpers/kit.ts";

const A = "/home/me/exports/run/run-adapter-peft/Qwen3-0.6B-lora-q8_0.gguf";
const B = "C:\\Users\\me\\exports\\other-lora-f16.gguf";

test("reads every --lora / --lora-scaled entry llama-server takes", () => {
  const found = attachedLoraAdapters([
    "--top-k",
    "20",
    "--lora",
    A,
    "--lora-scaled",
    `${B}:0.5`,
    "--lora=x.gguf,y.gguf",
    "--lora-scaled",
    "legacy.gguf",
    "0.25",
  ]);
  assert.deepEqual(
    found.map((a) => [a.path, a.scale]),
    [
      [A, null],
      [B, 0.5],
      ["x.gguf", null],
      ["y.gguf", null],
      ["legacy.gguf", 0.25],
    ],
  );
  assert.deepEqual(attachedLoraAdapters(null), []);
  assert.deepEqual(attachedLoraAdapters(["--lora", "--top-k", "20"]), []);
});

test("attaching appends --lora PATH once and keeps the other arguments", () => {
  const once = withLoraAdapter(["--top-k", "20"], ` ${A} `);
  assert.deepEqual(once, ["--top-k", "20", "--lora", A]);
  assert.deepEqual(withLoraAdapter(once, A), once);
  assert.deepEqual(withLoraAdapter(null, B), ["--lora", B]);
  assert.deepEqual(withLoraAdapter(null, "  "), []);
});

test("detaching drops only that adapter and stores null when nothing is left", () => {
  assert.equal(withoutLoraAdapter(["--lora", A], A), null);
  assert.deepEqual(
    withoutLoraAdapter(["--lora", A, "--lora-scaled", `${B}:0.5`], B),
    ["--lora", A],
  );
  assert.deepEqual(
    withoutLoraAdapter(["--lora", "x.gguf,y.gguf", "--seed", "1"], "x.gguf"),
    ["--lora", "y.gguf", "--seed", "1"],
  );
  assert.deepEqual(withoutLoraAdapter(["--lora=x.gguf,y.gguf"], "y.gguf"), [
    "--lora=x.gguf",
  ]);
  assert.deepEqual(
    withoutLoraAdapter(["--lora-scaled", "legacy.gguf", "0.25"], "legacy.gguf"),
    null,
  );
});

test("labels and picker choices come from the scan rows that hold an adapter GGUF", () => {
  assert.equal(loraAdapterLabel(A), "Qwen3-0.6B-lora-q8_0");
  assert.equal(loraAdapterLabel(B), "other-lora-f16");
  const choices = loraAdapterChoices([
    {
      name: "unsloth_Qwen3-0.6B",
      baseModel: "unsloth/Qwen3-0.6B",
      ggufAdapter: A,
    },
    { name: "merged", baseModel: "x", ggufAdapter: null },
    { name: "dupe", ggufAdapter: A },
  ]);
  assert.deepEqual(choices, [
    {
      path: A,
      label: "unsloth_Qwen3-0.6B (Qwen3-0.6B-lora-q8_0)",
      baseModel: "unsloth/Qwen3-0.6B",
    },
  ]);
});

test("Hub downloads join the choices, told apart by repo and folder", () => {
  const downloaded = downloadedLoraRows([
    { repo_id: "org/one", filename: "one-f16.gguf", path: "/hf/one-f16.gguf" },
    { repo_id: "org/styles", filename: "a/lora.gguf", path: "/hf/a/lora.gguf" },
    { repo_id: "org/styles", filename: "b/lora.gguf", path: "/hf/b/lora.gguf" },
  ]);
  assert.deepEqual(
    loraAdapterChoices([{ name: "run", ggufAdapter: A }, ...downloaded]).map(
      (c) => [c.path, c.label],
    ),
    [
      [A, "run (Qwen3-0.6B-lora-q8_0)"],
      ["/hf/one-f16.gguf", "org/one (one-f16)"],
      ["/hf/a/lora.gguf", "org/styles/a (lora)"],
      ["/hf/b/lora.gguf", "org/styles/b (lora)"],
    ],
  );
  const page = readSrc(
    "features/model-picker/components/model-config-page.tsx",
  );
  assert.match(page, /\.\.\.loras, \.\.\.downloadedLoraRows\(downloaded\)/);
});

test("the scan's gguf_adapter reaches the chat store", () => {
  const runtime = readSrc("features/chat/hooks/use-chat-model-runtime.ts");
  assert.match(runtime, /ggufAdapter: lora\.gguf_adapter \?\? null/);
  assert.match(
    readSrc("features/chat/types/api.ts"),
    /gguf_adapter\?: string \| null/,
  );
});

test("GGUF run settings offer a LoRA Adapter row inside Advanced", () => {
  const page = readSrc(
    "features/model-picker/components/model-config-page.tsx",
  );
  assert.match(page, /function LoraAdapterRow\(/);
  const row = page.indexOf("<LoraAdapterRow");
  const toggle = page.lastIndexOf("<AdvancedSettingsToggle", row);
  assert.ok(
    toggle > 0 && row > toggle,
    "the row renders after the Advanced toggle",
  );
  assert.match(
    page,
    /\{showAdvanced && isAccountOwner && !target\.meta\.isLora && !resolvedIsDiffusion && !onManagedEngine && \(\s*<LoraAdapterRow/,
    "managed accounts are refused --lora, so only the owner sees the row",
  );
  assert.match(page, /withLoraAdapter\(config\.llamaExtraArgs/);
  assert.match(page, /withoutLoraAdapter\(config\.llamaExtraArgs/);
});

test("the composer model chip shows an attached adapter", () => {
  const picker = readSrc(
    "components/assistant-ui/composer-model-picker/composer-model-picker.tsx",
  );
  assert.match(picker, /attachedLoraAdapters\(loadedLlamaExtraArgs\)/);
  assert.match(picker, /data-composer-lora-indicator/);
  assert.equal(picker.split("{loraChip}").length - 1, 1, "the chip renders it");
});

test("a --lora-scaled comma list is one adapter per entry, and detaching keeps the others", () => {
  const args = ["--lora-scaled", "/a.gguf:0.5,/b.gguf:0.25"];
  assert.deepEqual(
    attachedLoraAdapters(args).map((a) => [a.path, a.scale]),
    [
      ["/a.gguf", 0.5],
      ["/b.gguf", 0.25],
    ],
  );
  assert.deepEqual(withoutLoraAdapter(args, "/a.gguf"), [
    "--lora-scaled",
    "/b.gguf:0.25",
  ]);
  assert.deepEqual(
    withoutLoraAdapter(["--lora-scaled=/a.gguf:0.5,/b.gguf:0.25"], "/b.gguf"),
    ["--lora-scaled=/a.gguf:0.5"],
  );
});

test("the LoRA row has one control: the dropdown ends in Other path to LoRA, and with nothing to pick it is the path field", () => {
  const page = readSrc(
    "features/model-picker/components/model-config-page.tsx",
  );
  const row = page.slice(page.indexOf("function LoraAdapterRow("));
  assert.match(
    row,
    /<SelectItem value=\{OTHER_LORA_PATH\}>\{t\("modelConfigPage\.lora\.otherPath"\)\}<\/SelectItem>/,
  );
  assert.equal(enText("modelConfigPage.lora.otherPath"), "Other path to LoRA");
  assert.equal(enText("modelConfigPage.lora.path"), "Path to LoRA");
  assert.match(row, /const pathMode = available\.length === 0 \|\| otherOpen;/);
  assert.match(
    row,
    /hasChoices\s*\? t\("modelConfigPage\.lora\.otherPath"\)\s*: t\("modelConfigPage\.lora\.path"\)/,
  );
  // The field no longer sits beside the dropdown; it replaces it.
  assert.match(row, /\{pathMode \? \(/);
});

test("an MLX base lists LoRA adapter folders, with or without a GGUF beside them, its own base first", () => {
  const rows = [
    { id: "/out/other", name: "other", baseModel: "unsloth/Llama-3.2-1B", exportType: "lora" },
    { id: "/out/run_17", name: "run", baseModel: "unsloth/Qwen3-0.6B", exportType: "lora" },
    { id: "/out/merged", name: "merged", baseModel: "unsloth/Qwen3-0.6B", exportType: "merged" },
    { id: "/out/gguf", name: "g", baseModel: "unsloth/Qwen3-0.6B", exportType: "lora", ggufAdapter: "/a.gguf" },
    { id: "/out/run_17", name: "run", baseModel: "unsloth/Qwen3-0.6B", exportType: "lora" },
  ];
  assert.deepEqual(mlxLoraAdapterChoices(rows, "Qwen/Qwen3-0.6B"), [
    { path: "/out/run_17", label: "run_17", sameBase: true },
    { path: "/out/gguf", label: "gguf", sameBase: true },
    { path: "/out/other", label: "other (unsloth/Llama-3.2-1B)", sameBase: false },
  ]);
  assert.equal(mlxLoraAdapterLabel("C:\\out\\run\\"), "run");
  const twin = (run: string) => ({ id: `/exports/${run}/ckpt-9`, baseModel: "m", exportType: "lora" });
  const labels = mlxLoraAdapterChoices([twin("a"), twin("b"), rows[0]], "m").map((c) => c.label);
  assert.deepEqual(labels, ["a/ckpt-9", "b/ckpt-9", "other (unsloth/Llama-3.2-1B)"]);
  assert.deepEqual(mlxLoraAdapterList(["/a", "/b"], [0.5]), [{ path: "/a", scale: 0.5 }, { path: "/b", scale: 1 }]);
});

test("the MLX LoRA row shows on the loaded MLX base for the owner, and the chip names its adapter", () => {
  const page = readSrc("features/model-picker/components/model-config-page.tsx");
  assert.match(
    page,
    /isAccountOwner && targetIsMlx && isActiveModel && !target\.meta\.isLora && !resolvedIsDiffusion && \(\s*<MlxLoraAdapterRow \/>/,
  );
  const picker = readSrc(
    "components/assistant-ui/composer-model-picker/composer-model-picker.tsx",
  );
  assert.match(picker, /\.\.\.loadedMlxLoraAdapters\.map\(mlxLoraAdapterLabel\)/);
  assert.match(
    readSrc("features/chat/lib/apply-inference-status-to-store.ts"),
    /loadedMlxLoraAdapters: status\.mlx_lora_adapters \?\? \[\],\s*loadedMlxLoraAdapterScales: status\.mlx_lora_adapter_scales \?\? \[\],/,
  );
  // The name chat sends, which the server resolves to its resident; a load id can be stale.
  assert.match(page, /const served = servedCheckpoint\(loadedModels, modelPath, activeGgufVariant\);\s*const \{ adapters, note \} = await setMlxLoraAdapters\(served, next\)/);
  assert.match(page, /function MlxLoraAdapterRow\(\) \{\s*const t = useT\(\);\s*const modelPath = useChatRuntimeStore\(\(s\) => s\.params\.checkpoint\);/);
  // A reply for a model no longer selected must not land on the selected model's chip.
  assert.match(page, /if \(useChatRuntimeStore\.getState\(\)\.params\.checkpoint === modelPath\) \{\s*show\(adapters\);/);
  assert.match(page, /const apply = \(next: readonly MlxLoraAdapter\[\]\) =>\s*trackMlxLoraAdapterChange\(change\(next\)\);/);
  // Every change re-reads status, superseding a refresh that read it before the change; a failure reads it alone.
  assert.match(page, /finally \{\s*setPending\(false\);\s*\/\/[^\n]*\n\s*void syncInferenceStatusToStore\(/);
  assert.match(page, /await getInferenceStatus\(undefined, modelPath\)[^;]*;\s*if \(status && useChatRuntimeStore\.getState\(\)\.params\.checkpoint === modelPath\) \{\s*show\(mlxLoraAdapterList\(status\.mlx_lora_adapters, status\.mlx_lora_adapter_scales\)\);/);
  assert.match(page, /const modelLoading = useChatRuntimeStore\(\(s\) => s\.modelLoading\);\s*const busy = pending \|\| modelLoading;/);
  const row = page.slice(page.indexOf("function MlxLoraAdapterRow() {"), page.indexOf("\nfunction ExtraArgsRow"));
  assert.equal(row.match(/disabled=\{busy\}/g)?.length, 5, "every adapter control");
  assert.match(row, /const pending = useChatRuntimeStore\(\(s\) => s\.mlxLoraAdapterPending\);/);
  assert.match(row, /const change = async \(next: readonly MlxLoraAdapter\[\]\) => \{\s*setPending\(true\);/);
  assert.doesNotMatch(row, /disabled=\{pending\}/);
  const runtime = readSrc("features/chat/hooks/use-chat-model-runtime.ts");
  assert.match(
    runtime,
    /\.\.\.\(targetIsMlx &&\s*isAccountOwner\(\) &&\s*currentCheckpoint === modelId &&\s*\(stateBeforeUnload\.activeGgufVariant \?\? null\) === \(ggufVariant \?\? null\)\s*\? \{\s*mlx_lora_adapters: stateBeforeUnload\.loadedMlxLoraAdapters,\s*mlx_lora_adapter_scales: stateBeforeUnload\.loadedMlxLoraAdapterScales,/,
  );
  assert.match(readSrc("features/model-picker/components/model-config-page.tsx"), /min=\{-4\}\s*max=\{4\}\s*step=\{0\.01\}/);
  assert.match(readSrc("features/chat/shared-composer.tsx"), /if \(resp\.mlx_lora_adapter_note\) \{\s*toast\.warning\(resp\.mlx_lora_adapter_note\);/);
  assert.match(runtime, /\.\.\.\(isAccountOwner\(\)\s*\? \{\s*mlx_lora_adapters: rollbackState\.loadedMlxLoraAdapters,\s*mlx_lora_adapter_scales: rollbackState\.loadedMlxLoraAdapterScales,/);
  assert.match(runtime, /await mlxLoraAdapterChangeSettled\(\);\s*\/\/[^\n]*\n\s*if \(rivalLoadStarted\(\) \|\| modelSelectionIntentEpoch !== loadIntentId\)/);
  // A load replaces the base, and the status applier is held off while it commits.
  for (const [file, commits] of [
    ["features/chat/shared-composer.tsx", 1],
    ["features/chat/api/chat-adapter.ts", 2],
    ["features/chat/hooks/use-chat-model-runtime.ts", 1],
  ] as const) {
    const found = readSrc(file).match(/loadedMlxLoraAdapters: (resp|loadResp|loadResponse)\.mlx_lora_adapters \?\? \[\],\s*loadedMlxLoraAdapterScales: \1\.mlx_lora_adapter_scales \?\? \[\],/g);
    assert.equal(found?.length, commits, file);
  }
});
