import assert from "node:assert/strict"
import { test } from "node:test"
import { chatResponse, toMmspChatRequest } from "../chat.mjs"

const delta = item => ({ event_type: "delta", content_items: [item] })
const stop = (finish_reason = "stop") => ({
  event_type: "stop",
  content_items: [],
  finish_reason,
  usage_metadata: { prompt_tokens: 7, cached_tokens: 3, thoughts_tokens: 2, response_tokens: 4 },
})

function upstream(...events) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

function chunks(text) {
  return text.split("\n\n").filter(block => block.startsWith("data: ") && block !== "data: [DONE]")
    .map(block => JSON.parse(block.slice(6)))
}

test("Chat 请求复用 Responses 转换并保留工具历史、思考和图片", () => {
  const picture = "data:image/png;base64,aGVsbG8="
  const request = toMmspChatRequest({
    model: "penguingo/gemini-4-hydrogen",
    messages: [
      { role: "system", content: "Be concise" },
      { role: "developer", content: "Use tools" },
      { role: "user", content: [{ type: "text", text: "Describe" }, { type: "image_url", image_url: { url: picture } }] },
      {
        role: "assistant",
        content: null,
        reasoning_content: "Look up information",
        fidelity: { signature: "thinking-signature" },
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "lookup", arguments: "{\"city\":\"Beijing\"}" },
          fidelity: { signature: "call-signature" },
        }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Sunny" },
    ],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: "lookup" } },
    reasoning_effort: "high",
    max_completion_tokens: 1200,
  }, new Headers({ "x-codex-window-id": "window" }))
  assert.equal(request.model, "gemini-4-hydrogen")
  assert.equal(request.config.system_prompt, "Be concise\n\nUse tools")
  assert.equal(request.config.max_tokens, 1200)
  assert.equal(request.config.thinking_level, "high")
  assert.equal(request.config.session_id, "window")
  assert.deepEqual(request.config.tool_choice, ["lookup"])
  assert.deepEqual(request.messages[0].content_items[1], { type: "inline_data.done", mime_type: "image/png", data: "aGVsbG8=" })
  assert.deepEqual(request.messages[1].content_items.map(item => item.type), ["thinking.done", "tool_call.done"])
  assert.equal(request.messages[1].content_items[0].fidelity.signature, "thinking-signature")
  assert.equal(request.messages[1].content_items[1].fidelity.signature, "call-signature")
  assert.deepEqual(request.messages[2].content_items[0], { type: "tool_result.done", text: "Sunny", tool_call_id: "call_1" })
})

test("Chat allowed_tools auto 保留允许范围和自动选择", () => {
  const request = toMmspChatRequest({
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: "Hello" }],
    tools: ["lookup", "search"].map(name => ({ type: "function", function: { name, parameters: { type: "object" } } })),
    tool_choice: { type: "allowed_tools", allowed_tools: { mode: "auto", tools: [{ type: "function", function: { name: "lookup" } }] } },
    max_tokens: 200,
  })
  assert.deepEqual(request.config.tools.map(tool => tool.name), ["lookup"])
  assert.equal(request.config.tool_choice, "auto")
  assert.equal(request.config.max_tokens, 200)
})

test("Chat 非流式返回完整文字、思考与未缓存和缓存总用量", async () => {
  const response = await chatResponse(upstream(
    delta({ type: "thinking.delta", thinking: "Think" }),
    delta({ type: "thinking.done", thinking: "Think", fidelity: { signature: "signature" } }),
    delta({ type: "text.delta", text: "Hel" }),
    delta({ type: "text.done", text: "Hello" }),
    stop(),
  ), { model: "gemini-4-hydrogen", stream: false })
  const result = await response.json()
  assert.equal(result.object, "chat.completion")
  assert.equal(result.choices[0].message.content, "Hello")
  assert.equal(result.choices[0].message.reasoning_content, "Think")
  assert.equal(result.choices[0].finish_reason, "stop")
  assert.deepEqual(result.usage, {
    prompt_tokens: 7,
    completion_tokens: 6,
    total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 2 },
  })
  const next = toMmspChatRequest({
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: "Hello" }, result.choices[0].message, { role: "user", content: "Continue" }],
  })
  assert.equal(next.messages[1].content_items[0].fidelity.signature, "signature")
})

test("Chat 流式工具参数不重复，多个工具索引和调用 ID 保持一致", async () => {
  const response = await chatResponse(upstream(
    delta({ type: "tool_call.delta", name: "lookup", tool_call_id: "call_1", arguments: "{" }),
    delta({ type: "tool_call.delta", name: "", tool_call_id: "", arguments: "\"city\":\"Beijing\"}" }),
    delta({ type: "tool_call.done", name: "lookup", tool_call_id: "call_1", arguments: "{\"city\":\"Beijing\"}" }),
    delta({ type: "tool_call.done", name: "lookup", tool_call_id: "call_2", arguments: "{\"city\":\"Paris\"}" }),
    stop(),
  ), { model: "gemini-4-hydrogen", stream: true, includeUsage: true })
  const text = await response.text()
  const frames = chunks(text)
  const calls = frames.flatMap(frame => frame.choices.flatMap(choice => choice.delta.tool_calls ?? []))
  assert.equal(calls[0].id, "call_1")
  assert.equal(calls.filter(call => call.index === 0).map(call => call.function.arguments).join(""), "{\"city\":\"Beijing\"}")
  assert.equal(calls.find(call => call.index === 1).id, "call_2")
  assert.equal(frames.find(frame => frame.choices[0]?.finish_reason).choices[0].finish_reason, "tool_calls")
  assert.equal(frames.at(-1).usage.prompt_tokens, 7)
  assert.deepEqual(frames.at(-1).choices, [])
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("Chat 文本流可从只有 done 的内容返回全文，默认不附加 usage chunk", async () => {
  const response = await chatResponse(upstream(delta({ type: "text.done", text: "OK" }), stop("length")), {
    model: "gemini-4-hydrogen",
  })
  const frames = chunks(await response.text())
  assert.equal(frames[0].choices[0].delta.role, "assistant")
  assert.equal(frames[1].choices[0].delta.content, "OK")
  assert.equal(frames.at(-1).choices[0].finish_reason, "length")
  assert.ok(frames.every(frame => !Object.hasOwn(frame, "usage")))
})

test("Chat 工具结果回传保留所有调用，完成后返回最终文本", async () => {
  const first = await chatResponse(upstream(
    delta({ type: "tool_call.done", name: "lookup", tool_call_id: "call_1", arguments: "{}" }),
    delta({ type: "tool_call.done", name: "lookup", tool_call_id: "call_2", arguments: "{}" }),
    stop(),
  ), { model: "gemini-4-hydrogen", stream: false })
  const firstBody = await first.json()
  const second = toMmspChatRequest({
    model: "gemini-4-hydrogen",
    messages: [
      { role: "user", content: "Look up both cities" },
      firstBody.choices[0].message,
      { role: "tool", tool_call_id: "call_1", content: "Sunny" },
      { role: "tool", tool_call_id: "call_2", content: "Rainy" },
    ],
  })
  assert.deepEqual(second.messages[1].content_items.map(item => item.tool_call_id), ["call_1", "call_2"])
  assert.deepEqual(second.messages[2].content_items.map(item => item.tool_call_id), ["call_1", "call_2"])
  const final = await chatResponse(upstream(delta({ type: "text.done", text: "Sunny in Beijing; rainy in Paris" }), stop()), {
    model: "gemini-4-hydrogen", stream: false,
  })
  assert.equal((await final.json()).choices[0].message.content, "Sunny in Beijing; rainy in Paris")
})

test("Chat 上游 HTTP 失败保持状态和错误信息", async () => {
  const response = await chatResponse(Response.json({ error: { type: "authentication_error", message: "Expired key" } }, { status: 401 }), {
    model: "gemini-4-hydrogen", stream: false,
  })
  assert.equal(response.status, 401)
  assert.equal((await response.json()).error.message, "Expired key")
})

test("Chat 明确拒绝 MMSP 未实现的标准参数", () => {
  for (const param of ["stop", "top_p", "presence_penalty", "frequency_penalty", "seed", "logit_bias", "logprobs", "top_logprobs", "response_format", "modalities", "audio", "prediction", "store", "metadata"]) {
    assert.throws(() => toMmspChatRequest({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "Hello" }],
      [param]: param === "stop" ? "END" : 0.5,
    }), error => error.status !== 200 && error.param === param && error.code === "unsupported_parameter")
  }
})

test("Chat 拒绝无效 function 名称", () => {
  assert.throws(() => toMmspChatRequest({
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: "Hello" }],
    tools: [{ type: "function", function: { name: 42 } }],
  }), error => error.param === "tools")
})

test("Chat 流内错误和截断流不生成成功结束块", async () => {
  for (const source of [
    upstream({ error: { type: "permission_error", code: "quota_exceeded", message: "No credit" } }),
    new Response('data: {"event_type":"delta","content_items":[{"type":"text.delta","text":"Partial"}]}\n\n'),
  ]) {
    const response = await chatResponse(source, { model: "gemini-4-hydrogen", stream: true })
    const frames = chunks(await response.text())
    assert.ok(frames.some(frame => frame.error?.message))
    assert.ok(frames.every(frame => !frame.choices?.[0]?.finish_reason))
  }
})

test("Chat 非流式缺少 MMSP stop 或畸形 JSON 返回错误", async () => {
  for (const source of [new Response("data: [DONE]\n\n"), new Response("data: {bad json}\n\n")]) {
    const response = await chatResponse(source, { model: "gemini-4-hydrogen", stream: false })
    assert.equal(response.status, 502)
    assert.ok((await response.json()).error.message)
  }
})

test("Chat 取消会取消仍在等待事件的 MMSP 上游", async () => {
  let finishCancel
  const cancelled = new Promise(resolve => { finishCancel = resolve })
  const source = new ReadableStream({
    cancel() { finishCancel() },
  })
  const response = await chatResponse(new Response(source), { model: "gemini-4-hydrogen", stream: true })
  const reader = response.body.getReader()
  await reader.read()
  const pending = reader.read()
  await reader.cancel()
  await pending
  await cancelled
})
