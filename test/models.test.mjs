import assert from "node:assert/strict"
import { test } from "node:test"
import { defaultModels, isChatModel, modelEntry, modelKind, modelsFromIds } from "../api.mjs"

test("模型目录保留所有上游 ID 和原始 API ID", () => {
  const ids = [
    "deepseek-flash",
    "gemini-nano-banana-3",
    "deepseek-asr",
    "model-tts",
    "text-embedding-3-small",
    "model-video",
    "model-search",
    "model-fetch",
    "future-model",
  ]
  const models = modelsFromIds(ids, "https://example.test/v1")

  assert.deepEqual(Object.keys(models), ids)
  for (const id of ids) {
    assert.equal(models[id].id, id)
    assert.equal(models[id].api.id, id)
  }
})

test("模型类型匹配专用后缀，未知 ID 默认文本", () => {
  for (const [id, kind] of [
    ["gemini-nano-banana-3", "image"],
    ["imagen-4-fast", "image"],
    ["gpt-image-1", "image"],
    ["gemini-3.1-flash-image", "image"],
    ["gemini-2.5-flash-asr", "asr"],
    ["gemini-2.5-flash-tts", "tts"],
    ["text-embedding-3-small", "embedding"],
    ["gemini-omni-1.2-flash", "video"],
    ["veo-video", "video"],
    ["gemini-2.5-flash-search", "search"],
    ["gemini-2.5-flash-fetch", "fetch"],
    ["future-model", "text"],
  ]) {
    assert.equal(modelKind(id), kind)
    assert.equal(isChatModel(id), kind === "text")
  }
})

test("专用模型声明准确模态与连接器", () => {
  assert.deepEqual(modelEntry("gemini-nano-banana-3", "https://example.test/v1"), {
    id: "gemini-nano-banana-3",
    name: "gemini-nano-banana-3",
    api: { id: "gemini-nano-banana-3", url: "https://example.test/v1", npm: "@ai-sdk/openai-compatible" },
    limit: { context: 0, output: 0 },
    modalities: { input: ["text"], output: ["image"] },
    tool_call: false,
  })
  assert.deepEqual(modelEntry("model-tts", "https://example.test/v1").modalities, {
    input: ["text"], output: ["audio"],
  })
  assert.deepEqual(modelEntry("model-asr", "https://example.test/v1").modalities, {
    input: ["audio"], output: ["text"],
  })
  assert.deepEqual(modelEntry("text-embedding-3-small", "https://example.test/v1").modalities, {
    input: ["text"], output: ["embedding"],
  })
  assert.deepEqual(modelEntry("model-video", "https://example.test/v1").modalities, {
    input: ["text"], output: ["video"],
  })
  for (const id of ["model-search", "model-fetch"]) {
    assert.equal(modelEntry(id, "https://example.test/v1").tag, "搜索/抓取·待接入")
  }
})

test("文本模型可走 OpenAI 与 OpenAI-compatible 且未知规格留空", () => {
  const deepseek = modelEntry("deepseek-flash", "https://example.test/v1")
  assert.equal(deepseek.api.npm, "@ai-sdk/openai")
  assert.deepEqual(deepseek.also, ["@ai-sdk/openai-compatible"])
  assert.equal(deepseek.limit.context, 1048576)
  assert.equal(deepseek.limit.output, 393216)

  const unknown = modelEntry("future-model", "https://example.test/v1")
  assert.deepEqual(unknown.limit, { context: 0, output: 0 })
  assert.deepEqual(unknown.modalities, { input: ["text"], output: ["text"] })
  assert.equal(unknown.tool_call, undefined)
  assert.equal(unknown.reasoning, undefined)
  assert.deepEqual(unknown.variants, undefined)
})

test("无认证默认模型仍使用已知名称目录", () => {
  const models = defaultModels("https://example.test/v1")
  assert.equal(models["deepseek-flash"].name, "DeepSeek Flash")
  assert.equal(models["gemini-4-hydrogen"].name, "Gemini 4 Hydrogen")
})
