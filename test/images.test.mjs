import assert from "node:assert/strict"
import { test } from "node:test"
import { imageResponse, toMmspImageRequest } from "../images.mjs"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="

function upstream(...events) {
  return new Response(events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

const stop = {
  role: "assistant",
  event_type: "stop",
  content_items: [],
  finish_reason: "stop",
  usage_metadata: { prompt_tokens: 10, cached_tokens: 5, thoughts_tokens: 2, response_tokens: 20 },
}
const picture = {
  role: "assistant",
  event_type: "delta",
  content_items: [{ type: "inline_data.done", mime_type: "image/png", data: PNG }],
}

test("Images 默认生成单张图片，转换为 MMSP 文本提示", () => {
  assert.deepEqual(toMmspImageRequest({ model: "penguingo/gemini-nano-banana-3", prompt: "a penguin" }), {
    model: "gemini-nano-banana-3",
    messages: [{ role: "user", content_items: [{ type: "text.done", text: "a penguin" }] }],
    config: {},
  })
})

test("Images 尺寸映射到 MMSP 宽高比和分辨率", () => {
  for (const [size, expected] of [
    ["1024x1024", { aspect_ratio: "1:1", resolution: "1K" }],
    ["1536x1024", { aspect_ratio: "3:2", resolution: "1K" }],
    ["1024x1536", { aspect_ratio: "2:3", resolution: "1K" }],
    ["2752x1536", { aspect_ratio: "16:9", resolution: "2K" }],
  ]) {
    assert.deepEqual(toMmspImageRequest({ model: "image-model", prompt: "draw", size }).config.image_config, expected)
  }
  assert.deepEqual(toMmspImageRequest({
    model: "image-model", prompt: "draw", size: "auto", aspect_ratio: "9:16", resolution: "2K",
    quality: "auto", background: "auto", output_format: "png", n: 1,
  }).config.image_config, { aspect_ratio: "9:16", resolution: "2K" })
})

test("Images 不支持的参数和值在入口拒绝", () => {
  for (const [param, value] of [
    ["n", 2], ["size", "512x512"], ["aspect_ratio", "5:7"], ["resolution", "4K"],
    ["quality", "high"], ["background", "transparent"], ["output_format", "jpeg"],
    ["response_format", "url"], ["moderation", "low"], ["stream", true],
  ]) {
    assert.throws(() => toMmspImageRequest({ model: "image-model", prompt: "draw", [param]: value }),
      error => error.status === 400 && error.param === param)
  }
  assert.throws(() => toMmspImageRequest({ model: "image-model", prompt: "draw", size: "1024x1024", aspect_ratio: "16:9" }), /不一致/)
  assert.throws(() => toMmspImageRequest({ model: "image-model", prompt: "draw", size: "2048x2048", resolution: "1K" }), /不一致/)
  assert.throws(() => toMmspImageRequest({ model: "image-model", prompt: " " }), error => error.param === "prompt")
})

test("MMSP 图片 delta 与 done 成对到达时只返回一张，PNG 字节保持不变", async () => {
  const response = await imageResponse(upstream(
    { role: "assistant", event_type: "delta", content_items: [{ type: "inline_data.delta", mime_type: "image/png", data: PNG }] },
    picture,
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.done", text: "A penguin on ice." }] },
    stop,
    "[DONE]",
  ))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.data.length, 1)
  assert.equal(body.data[0].b64_json, PNG)
  assert.deepEqual(Buffer.from(body.data[0].b64_json, "base64").subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  assert.equal(body.data[0].revised_prompt, "A penguin on ice.")
  assert.deepEqual(body.usage, { input_tokens: 10, output_tokens: 22, total_tokens: 32 })
})

test("Images 不伪造公网 URL", () => {
  assert.throws(() => toMmspImageRequest({
    model: "image-model", prompt: "draw", response_format: "url",
  }), error => error.status === 400 && error.param === "response_format")
})

test("Images 没有图像、错误 MIME、无效字节不会返回成功", async () => {
  const damagedPng = Buffer.from(PNG, "base64")
  damagedPng[29] ^= 0xff
  for (const items of [
    [],
    [{ type: "inline_data.done", mime_type: "audio/wav", data: PNG }],
    [{ type: "inline_data.done", mime_type: "image/png", data: "not-base64!" }],
    [{ type: "inline_data.done", mime_type: "image/png", data: Buffer.from("not a PNG").toString("base64") }],
    [{ type: "inline_data.done", mime_type: "image/png", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }],
    [{ type: "inline_data.done", mime_type: "image/png", data: damagedPng.toString("base64") }],
  ]) {
    const response = await imageResponse(upstream({ role: "assistant", event_type: "delta", content_items: items }, stop, "[DONE]"))
    assert.equal(response.status, 502)
    assert.ok((await response.json()).error.message)
  }
})

test("Images n=1 时拒绝 MMSP 返回多张图片", async () => {
  const second = { ...picture, content_items: [{ ...picture.content_items[0], data: PNG }] }
  const response = await imageResponse(upstream(picture, second, stop, "[DONE]"))
  assert.equal(response.status, 502)
  assert.match((await response.json()).error.message, /多张图片/)
})

test("显式 PNG 请求收到 JPEG 时明确失败", async () => {
  const response = await imageResponse(upstream({
    role: "assistant", event_type: "delta",
    content_items: [{ type: "inline_data.done", mime_type: "image/jpeg", data: Buffer.from([255, 216, 255, 217]).toString("base64") }],
  }, stop, "[DONE]"), { outputFormat: "png" })
  assert.equal(response.status, 502)
  assert.match((await response.json()).error.message, /PNG/)
})

test("Images 默认 PNG 收到 JPEG 时明确失败", async () => {
  const response = await imageResponse(upstream({
    role: "assistant", event_type: "delta",
    content_items: [{ type: "inline_data.done", mime_type: "image/jpeg", data: Buffer.from([255, 216, 255, 217]).toString("base64") }],
  }, stop, "[DONE]"))
  assert.equal(response.status, 502)
  assert.match((await response.json()).error.message, /PNG/)
})

test("Images 保留上游 HTTP 错误", async () => {
  const response = await imageResponse(Response.json({ error: { type: "permission_error", message: "No quota", code: "no_quota" } }, { status: 403 }))
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.message, "No quota")
})

test("MMSP 流错误和截断不会伪装成已生成图片", async () => {
  for (const events of [
    [picture, { error: { type: "upstream_error", message: "generation failed" } }, "[DONE]"],
    [picture, "[DONE]"],
    [picture, { ...stop, finish_reason: "length" }, "[DONE]"],
  ]) {
    const response = await imageResponse(upstream(...events))
    assert.equal(response.status, 502)
    assert.ok((await response.json()).error.message)
  }
})
