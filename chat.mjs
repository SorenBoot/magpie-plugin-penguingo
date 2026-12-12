import { randomUUID } from "node:crypto"
import { mmspEvents, toMmspRequest, upstreamErrorResponse } from "./mmsp.mjs"

function invalidParameter(param, message, code = "invalid_value") {
  return Object.assign(new Error(message), { type: "invalid_request_error", code, param })
}

const CHAT_PARAMETERS = new Set([
  "model", "messages", "stream", "stream_options", "tools", "tool_choice", "parallel_tool_calls",
  "temperature", "max_tokens", "max_completion_tokens", "reasoning_effort", "prompt_cache_key",
  "n", "response_format",
])

export function toMmspChatRequest(body, headers = new Headers()) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("Chat Completions 请求缺少 messages")
  }
  for (const param of Object.keys(body)) {
    if (!CHAT_PARAMETERS.has(param)) {
      throw invalidParameter(param, `MMSP Chat Completions 暂不支持 ${param}`, "unsupported_parameter")
    }
  }
  if (body.n !== undefined && body.n !== 1) throw new Error("Chat Completions 当前只支持 n=1")
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw new Error("stream 必须是布尔值")
  for (const param of ["max_tokens", "max_completion_tokens"]) {
    if (body[param] !== undefined && (!Number.isSafeInteger(body[param]) || body[param] < 1)) {
      throw invalidParameter(param, `${param} 必须是正整数`)
    }
  }
  if (body.temperature !== undefined && (typeof body.temperature !== "number" || body.temperature < 0 || body.temperature > 2)) {
    throw invalidParameter("temperature", "temperature 必须是 0 到 2 之间的数字")
  }
  if (body.reasoning_effort !== undefined && !["none", "low", "medium", "high", "xhigh", "max"].includes(body.reasoning_effort)) {
    throw invalidParameter("reasoning_effort", "不支持该 reasoning_effort")
  }
  if (body.response_format !== undefined && body.response_format?.type !== "text") {
    throw invalidParameter("response_format", "MMSP 暂不支持 JSON 或 schema response_format", "unsupported_parameter")
  }
  if (body.parallel_tool_calls !== undefined && body.parallel_tool_calls !== true) {
    throw invalidParameter("parallel_tool_calls", "MMSP Chat Completions 只支持并行工具调用", "unsupported_parameter")
  }
  if (body.stream_options !== undefined && (!body.stream_options || typeof body.stream_options !== "object" || Array.isArray(body.stream_options) || Object.keys(body.stream_options).some(key => key !== "include_usage"))) {
    throw invalidParameter("stream_options", "stream_options 仅支持 include_usage", "unsupported_parameter")
  }
  if (body.stream_options?.include_usage !== undefined && typeof body.stream_options.include_usage !== "boolean") {
    throw invalidParameter("stream_options.include_usage", "include_usage 必须是布尔值")
  }
  if (body.stream === false && body.stream_options?.include_usage === true) {
    throw invalidParameter("stream_options", "include_usage 只能与 stream=true 一起使用")
  }
  const input = []
  for (const message of body.messages) {
    if (!["system", "developer", "user", "assistant", "tool"].includes(message.role)) {
      throw new Error(`Chat Completions 不支持消息角色 ${message.role}`)
    }
    if (message.role === "tool") {
      if (typeof message.tool_call_id !== "string" || !message.tool_call_id) {
        throw new Error("tool 消息缺少 tool_call_id")
      }
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: message.content })
      continue
    }
    if (message.role === "assistant") {
      const reasoning = message.mmsp_reasoning ?? [{
        thinking: message.reasoning_content ?? "",
        fidelity: message.fidelity,
      }]
      for (const item of reasoning) {
        if (!item.thinking && !item.fidelity) continue
        input.push({
          type: "reasoning",
          summary: item.thinking ? [{ type: "summary_text", text: item.thinking }] : [],
          fidelity: item.fidelity,
        })
      }
    }
    if (message.content !== null && message.content !== undefined) {
      input.push({ type: "message", role: message.role, content: message.content })
    }
    for (const call of message.tool_calls ?? []) {
      if (call.type !== "function" || typeof call.id !== "string" || !call.id || !call.function?.name) {
        throw new Error("Chat Completions 工具调用需要 function、id 和函数名")
      }
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
        fidelity: call.fidelity,
      })
    }
  }

  const tools = (body.tools ?? []).map(tool => {
    if (tool.type !== "function" || typeof tool.function?.name !== "string" || !tool.function.name.trim()) {
      throw invalidParameter("tools", "Chat Completions function 工具需要非空字符串名称")
    }
    return { type: "function", ...tool.function }
  })
  const chosen = body.tool_choice
  if (chosen !== undefined && !["auto", "none", "required"].includes(chosen) &&
      !(chosen?.type === "function" && typeof chosen.function?.name === "string") && chosen?.type !== "allowed_tools") {
    throw invalidParameter("tool_choice", "不支持该 tool_choice")
  }
  if (chosen?.type === "function" && !tools.some(tool => tool.name === chosen.function.name)) {
    throw invalidParameter("tool_choice", "tool_choice 指定的函数未在 tools 中声明")
  }
  if (chosen === "required" && tools.length === 0) throw new Error("tool_choice=required 需要至少一个 function 工具")
  const choice = chosen?.type === "function"
    ? { type: "function", name: chosen.function?.name }
    : chosen?.type === "allowed_tools" ? undefined : chosen
  const request = toMmspRequest({
    model: body.model,
    input,
    tools,
    tool_choice: choice,
    max_output_tokens: body.max_completion_tokens ?? body.max_tokens,
    reasoning: { effort: body.reasoning_effort },
    prompt_cache_key: body.prompt_cache_key,
  }, headers)
  if (body.temperature !== undefined) request.config.temperature = body.temperature
  if (chosen?.type === "allowed_tools") {
    const allowed = chosen.allowed_tools ?? chosen
    if (!tools.length || !["auto", "required"].includes(allowed.mode) || !Array.isArray(allowed.tools) || allowed.tools.length === 0) {
      throw new Error("allowed_tools 需要 auto/required 模式和允许的函数列表")
    }
    const names = allowed.tools.map(tool => tool.function?.name ?? tool.name)
    if (names.some(name => !tools.some(tool => tool.name === name))) throw new Error("allowed_tools 包含未声明的函数")
    request.config.tools = request.config.tools.filter(tool => names.includes(tool.name))
    request.config.tool_choice = allowed.mode === "required" ? names : "auto"
  }
  return request
}

function remainingText(complete, sent) {
  if (!complete.startsWith(sent)) throw new Error("MMSP 完整内容与已发送片段不一致")
  return complete.slice(sent.length)
}

function completionUsage(usage) {
  if (!usage) return undefined
  const cached = usage.cached_tokens ?? 0
  const prompt = usage.prompt_tokens ?? 0
  const thoughts = usage.thoughts_tokens ?? 0
  const completion = thoughts + (usage.response_tokens ?? 0)
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: thoughts },
  }
}

function errorPayload(error) {
  return {
    error: {
      type: error.type ?? "upstream_error",
      code: error.code ?? null,
      message: error.message,
      param: error.param ?? null,
    },
  }
}

class ChatCompletion {
  constructor(model) {
    this.id = `chatcmpl-${randomUUID().replaceAll("-", "")}`
    this.model = model
    this.created = Math.floor(Date.now() / 1000)
    this.text = ""
    this.textPending = ""
    this.thinkingPending = ""
    this.reasoning = []
    this.calls = []
    this.pendingCall = null
    this.textOpen = false
    this.thinkingOpen = false
  }

  item(item) {
    if (item.type === "text.delta") {
      this.textOpen = true
      this.textPending += item.text
      return item.text ? { content: item.text } : null
    }
    if (item.type === "text.done") {
      const remainder = remainingText(item.text, this.textPending)
      this.text += item.text
      this.textPending = ""
      this.textOpen = false
      return remainder ? { content: remainder } : null
    }
    if (item.type === "thinking.delta") {
      this.thinkingOpen = true
      this.thinkingPending += item.thinking
      return item.thinking ? { reasoning_content: item.thinking } : null
    }
    if (item.type === "thinking.done") {
      const remainder = remainingText(item.thinking, this.thinkingPending)
      this.reasoning.push({ thinking: item.thinking, ...(item.fidelity ? { fidelity: item.fidelity } : {}) })
      this.thinkingPending = ""
      this.thinkingOpen = false
      return {
        ...(remainder ? { reasoning_content: remainder } : {}),
        ...(item.fidelity ? { fidelity: item.fidelity } : {}),
        mmsp_reasoning: this.reasoning.slice(),
      }
    }
    if (item.type === "tool_call.delta" || item.type === "tool_call.done") {
      const first = this.pendingCall === null
      if (first) {
        if (!item.tool_call_id || !item.name) throw new Error("MMSP 工具调用缺少 tool_call_id 或 name")
        this.pendingCall = {
          index: this.calls.length,
          id: item.tool_call_id,
          type: "function",
          function: { name: item.name, arguments: "" },
        }
      }
      const call = this.pendingCall
      if (item.tool_call_id && item.tool_call_id !== call.id) throw new Error("MMSP 工具调用分组没有结束")
      const argumentsDelta = item.type === "tool_call.done"
        ? remainingText(item.arguments, call.function.arguments)
        : item.arguments
      call.function.arguments += argumentsDelta
      if (item.fidelity) call.fidelity = item.fidelity
      if (item.type === "tool_call.done") {
        JSON.parse(call.function.arguments)
        this.calls.push(call)
        this.pendingCall = null
      }
      if (!first && !argumentsDelta && !item.fidelity) return null
      return {
        tool_calls: [{
          index: call.index,
          ...(first ? { id: call.id, type: "function" } : {}),
          function: { ...(first ? { name: call.function.name } : {}), arguments: argumentsDelta },
          ...(item.fidelity ? { fidelity: item.fidelity } : {}),
        }],
      }
    }
    throw new Error(`Chat Completions 暂不支持 MMSP 内容 ${item.type}`)
  }

  stop(event) {
    if (this.pendingCall || this.textOpen || this.thinkingOpen) throw new Error("MMSP 在完整内容到达前结束")
    this.usage = completionUsage(event.usage_metadata)
    this.finishReason = event.finish_reason === "length"
      ? "length"
      : this.calls.length || event.finish_reason === "tool_call" ? "tool_calls" : "stop"
  }

  chunk(delta, finishReason = null) {
    return {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
  }

  response() {
    const message = {
      role: "assistant",
      content: this.text || (this.calls.length ? null : ""),
      ...(this.reasoning.length ? {
        reasoning_content: this.reasoning.map(item => item.thinking).join(""),
        mmsp_reasoning: this.reasoning,
      } : {}),
      ...(this.calls.length ? {
        tool_calls: this.calls.map(({ index, ...call }) => call),
      } : {}),
    }
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, message, finish_reason: this.finishReason }],
      ...(this.usage ? { usage: this.usage } : {}),
    }
  }
}

async function* chatStream(upstream, state, includeUsage, signal) {
  yield `data: ${JSON.stringify(state.chunk({ role: "assistant", content: "" }))}\n\n`
  try {
    for await (const event of mmspEvents(upstream.body, signal)) {
      if (event.event_type === "stop") {
        state.stop(event)
        yield `data: ${JSON.stringify(state.chunk({}, state.finishReason))}\n\n`
        if (includeUsage) {
          yield `data: ${JSON.stringify({ ...state.chunk({}), choices: [], usage: state.usage ?? null })}\n\n`
        }
        continue
      }
      for (const item of event.content_items) {
        const delta = state.item(item)
        if (delta) yield `data: ${JSON.stringify(state.chunk(delta))}\n\n`
      }
    }
    yield "data: [DONE]\n\n"
  } catch (error) {
    if (signal.aborted) return
    yield `data: ${JSON.stringify(errorPayload(error))}\n\n`
    yield "data: [DONE]\n\n"
  }
}

export async function chatResponse(upstream, { model, stream = true, includeUsage = false, signal: requestSignal } = {}) {
  if (!upstream.ok) return upstreamErrorResponse(upstream)
  const state = new ChatCompletion(model)
  if (!stream) {
    try {
      for await (const event of mmspEvents(upstream.body)) {
        if (event.event_type === "stop") {
          state.stop(event)
          continue
        }
        for (const item of event.content_items) state.item(item)
      }
      return Response.json(state.response())
    } catch (error) {
      return Response.json(errorPayload(error), { status: error.status ?? 502 })
    }
  }

  const abort = new AbortController()
  const signal = requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal
  const iterator = chatStream(upstream, state, includeUsage, signal)
  const encoder = new TextEncoder()
  let cancelled = false
  return new Response(new ReadableStream({
    async pull(controller) {
      const next = await iterator.next()
      if (cancelled) return
      if (next.done) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(next.value))
    },
    async cancel() {
      cancelled = true
      abort.abort()
      if (!upstream.body?.locked) await upstream.body?.cancel()
      await iterator.return()
    },
  }), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  })
}
