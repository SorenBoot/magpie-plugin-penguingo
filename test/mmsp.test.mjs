import assert from "node:assert/strict"
import { test } from "node:test"
import { responsesResponse, toMmspRequest } from "../mmsp.mjs"

function sse(...events) {
  return new Response(events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

test("Responses 请求转换为 MMSP 完整历史", () => {
  const request = new Request("https://go.penguin.ooo/api/v1/responses", {
    headers: { "x-codex-window-id": "window-1" },
  })
  const { model, messages, config } = toMmspRequest({
    model: "penguingo/deepseek-flash",
    instructions: "be concise",
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "use tools" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "weather?" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "I need a tool" }] },
      { type: "function_call", call_id: "call_1", name: "get_weather", arguments: "{\"city\":\"Beijing\"}" },
      { type: "function_call_output", call_id: "call_1", output: "sunny" },
    ],
    tools: [{
      type: "function",
      name: "get_weather",
      description: "weather",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    }],
    tool_choice: "auto",
    max_output_tokens: 512,
    reasoning: { effort: "high" },
  }, request.headers)

  assert.equal(model, "deepseek-flash")
  assert.deepEqual(config, {
    system_prompt: "be concise\n\nuse tools",
    tools: [{
      name: "get_weather",
      description: "weather",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    }],
    tool_choice: "auto",
    max_tokens: 512,
    thinking_level: "high",
    session_id: "window-1",
  })
  assert.deepEqual(messages, [
    { role: "user", content_items: [{ type: "text.done", text: "weather?" }] },
    {
      role: "assistant",
      content_items: [
        { type: "thinking.done", thinking: "I need a tool" },
        { type: "tool_call.done", name: "get_weather", arguments: "{\"city\":\"Beijing\"}", tool_call_id: "call_1" },
      ],
    },
    { role: "user", content_items: [{ type: "tool_result.done", text: "sunny", tool_call_id: "call_1" }] },
  ])
})

test("MMSP 文本流转换为 Responses 事件", async () => {
  const upstream = sse(
    { event_type: "delta", content_items: [{ type: "thinking.delta", thinking: "think" }] },
    { event_type: "delta", content_items: [{ type: "thinking.done", thinking: "think" }] },
    { event_type: "delta", content_items: [{ type: "text.delta", text: "Hel" }] },
    { event_type: "delta", content_items: [{ type: "text.delta", text: "lo" }] },
    { event_type: "delta", content_items: [{ type: "text.done", text: "Hello" }] },
    {
      event_type: "stop",
      content_items: [],
      usage_metadata: { cached_tokens: 2, prompt_tokens: 4, thoughts_tokens: 1, response_tokens: 2 },
      finish_reason: "stop",
    },
    "[DONE]",
  )
  const response = await responsesResponse(upstream, { model: "deepseek-flash", stream: true })
  const text = await response.text()
  assert.match(text, /event: response\.created/)
  assert.match(text, /event: response\.reasoning_summary_text\.delta/)
  assert.match(text, /event: response\.output_text\.delta/)
  assert.match(text, /"delta":"Hel"/)
  assert.match(text, /event: response\.output_text\.done/)
  assert.match(text, /event: response\.completed/)
  assert.match(text, /"input_tokens":4/)
  assert.match(text, /"output_tokens":3/)
  assert.match(text, /"reasoning_tokens":1/)
})

test("MMSP 工具调用转换为 Responses function_call", async () => {
  const upstream = sse(
    {
      event_type: "delta",
      content_items: [{
        type: "tool_call.delta",
        name: "get_weather",
        arguments: "",
        tool_call_id: "call_1",
      }],
    },
    {
      event_type: "delta",
      content_items: [{ type: "tool_call.done", name: "get_weather", arguments: "{\"city\":\"Beijing\"}", tool_call_id: "call_1" }],
    },
    { event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 3, response_tokens: 4 }, finish_reason: "stop" },
    "[DONE]",
  )
  const response = await responsesResponse(upstream, { model: "deepseek-flash", stream: true })
  const text = await response.text()
  assert.match(text, /event: response\.output_item\.added/)
  assert.match(text, /"type":"function_call"/)
  assert.match(text, /"call_id":"call_1"/)
  assert.match(text, /event: response\.function_call_arguments\.done/)
  assert.match(text, /"arguments":"\{\\"city\\":\\"Beijing\\"\}"/)
  assert.match(text, /event: response\.completed/)
})

test("非流式 Responses 返回完整 response 对象", async () => {
  const upstream = sse(
    { event_type: "delta", content_items: [{ type: "text.done", text: "OK" }] },
    { event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 1, response_tokens: 1 }, finish_reason: "stop" },
    "[DONE]",
  )
  const response = await responsesResponse(upstream, { model: "deepseek-flash", stream: false })
  const payload = await response.json()
  assert.equal(payload.object, "response")
  assert.equal(payload.status, "completed")
  assert.equal(payload.output[0].content[0].text, "OK")
})

test("取消 Responses 流时会取消正在读取的 MMSP 上游", async () => {
  let finishCancel
  const cancelled = new Promise(resolve => { finishCancel = resolve })
  const source = new ReadableStream({
    cancel() { finishCancel() },
  })
  const response = await responsesResponse(new Response(source), { model: "deepseek-flash", stream: true })
  const reader = response.body.getReader()
  await reader.read()
  const pending = reader.read()
  await reader.cancel()
  await pending
  await cancelled
})
