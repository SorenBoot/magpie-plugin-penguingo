import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"

const TOOL_INPUT_TYPES = new Set(["function", "function_call"])
const VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"])

function textPart(part) {
  if (typeof part === "string") return part
  if (typeof part?.text === "string") return part.text
  if (typeof part?.refusal === "string") return part.refusal
  return ""
}

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map(textPart).join("")
}

function imageItem(part) {
  const imageUrl = typeof part?.image_url === "string" ? part.image_url : part?.image_url?.url
  if (typeof imageUrl !== "string" || !imageUrl) return undefined
  if (!imageUrl.startsWith("data:")) return { type: "image_url.done", image_url: imageUrl }
  const comma = imageUrl.indexOf(",")
  const header = imageUrl.slice(5, comma)
  const mime = header.split(";", 1)[0] || "image/png"
  return {
    type: "inline_data.done",
    mime_type: mime,
    data: Buffer.from(imageUrl.slice(comma + 1), header.endsWith(";base64") ? "base64" : "utf8").toString("base64"),
  }
}

function inputContent(content) {
  if (typeof content === "string") return [{ type: "text.done", text: content }]
  if (!Array.isArray(content)) return []
  const items = []
  for (const part of content) {
    if (part?.type === "input_image" || part?.type === "image_url") {
      const image = imageItem(part)
      if (image) items.push(image)
      continue
    }
    const text = textPart(part)
    if (text) items.push({ type: "text.done", text })
  }
  return items
}

function toolOutput(item) {
  if (typeof item?.output === "string") return { text: item.output, images: undefined }
  if (!Array.isArray(item?.output)) return { text: item?.output === undefined ? "" : JSON.stringify(item.output), images: undefined }
  const texts = []
  const images = []
  for (const part of item.output) {
    if (part?.type === "input_image" || part?.type === "image_url") {
      const image = imageItem(part)
      if (image?.type === "image_url.done") images.push(image.image_url)
      continue
    }
    const text = textPart(part)
    if (text) texts.push(text)
  }
  return { text: texts.join(""), images: images.length ? images : undefined }
}

function normalizedArguments(value) {
  if (typeof value === "string") return value
  if (value === undefined) return "{}"
  return JSON.stringify(value)
}

function toolDefinition(tool) {
  if (tool?.type !== "function" && !tool?.name) return undefined
  if (tool?.type && !TOOL_INPUT_TYPES.has(tool.type)) return undefined
  const name = tool.name ?? tool.function?.name
  if (typeof name !== "string" || !name) return undefined
  const parameters = tool.parameters ?? tool.function?.parameters
  return {
    name,
    description: tool.description ?? tool.function?.description ?? "",
    parameters: parameters && typeof parameters === "object"
      ? parameters
      : { type: "object", properties: {} },
  }
}

function toolChoice(value) {
  if (value === "auto" || value === "none" || value === "required") return value
  if (value?.type === "function" && typeof value.name === "string") return [value.name]
  return undefined
}

function summaryText(item) {
  if (!Array.isArray(item?.summary)) return ""
  return item.summary.map(part => typeof part === "string" ? part : part?.text ?? "").join("")
}

export function toMmspRequest(body, requestHeaders = new Headers()) {
  const messages = []
  const systemParts = []

  const addAssistant = item => {
    const last = messages.at(-1)
    if (last?.role === "assistant") {
      last.content_items.push(item)
      return
    }
    messages.push({ role: "assistant", content_items: [item] })
  }

  const addUser = (items, toolResult = false) => {
    const last = messages.at(-1)
    const lastIsToolResult = last?.role === "user" &&
      last.content_items.every(value => value.type === "tool_result.done")
    if (toolResult && lastIsToolResult) {
      last.content_items.push(...items)
      return
    }
    messages.push({ role: "user", content_items: items })
  }

  const addSystem = part => {
    const text = textPart(part)
    if (text) systemParts.push(text)
  }

  const addMessage = item => {
    const role = item.role
    if (role === "system" || role === "developer") {
      if (typeof item.content === "string") systemParts.push(item.content)
      if (Array.isArray(item.content)) item.content.forEach(addSystem)
      return
    }
    const items = inputContent(item.content)
    if (!items.length) return
    if (role === "assistant") {
      items.forEach(addAssistant)
      return
    }
    addUser(items)
  }

  const input = body?.input
  if (typeof input === "string") addUser([{ type: "text.done", text: input }])
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object") continue
      if (item.type === "message" || (!item.type && item.role)) {
        addMessage(item)
        continue
      }
      if (item.type === "reasoning") {
        const text = summaryText(item)
        const encrypted = item.encrypted_content ?? item.fidelity?.encrypted_content
        if (!text && !encrypted) continue
        const fidelity = item.fidelity ?? (encrypted ? { channel: "summary", encrypted_content: encrypted } : undefined)
        addAssistant({
          type: "thinking.done",
          thinking: text,
          ...(fidelity ? { fidelity } : {}),
        })
        continue
      }
      if (item.type === "function_call") {
        addAssistant({
          type: "tool_call.done",
          name: item.name,
          arguments: normalizedArguments(item.arguments),
          tool_call_id: item.call_id ?? item.id ?? `call_${randomUUID()}`,
          ...(item.fidelity ? { fidelity: item.fidelity } : {}),
        })
        continue
      }
      if (item.type === "function_call_output") {
        const output = toolOutput(item)
        addUser([{
          type: "tool_result.done",
          text: output.text,
          ...(output.images ? { images: output.images } : {}),
          tool_call_id: item.call_id ?? item.id ?? `call_${randomUUID()}`,
        }], true)
        continue
      }
      if (item.type === "input_text" || item.type === "output_text" || item.type === "text") {
        const text = textPart(item)
        if (text) addUser([{ type: "text.done", text }])
      }
    }
  }

  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    systemParts.unshift(body.instructions)
  }
  if (!messages.length) throw new Error("Responses 请求没有可发送的 input")

  const tools = Array.isArray(body?.tools) ? body.tools.map(toolDefinition).filter(Boolean) : []
  const config = {}
  if (systemParts.length) config.system_prompt = systemParts.join("\n\n")
  if (tools.length) config.tools = tools
  const choice = toolChoice(body?.tool_choice)
  if (choice !== undefined) config.tool_choice = choice
  if (Number.isSafeInteger(body?.max_output_tokens) && body.max_output_tokens > 0) {
    config.max_tokens = body.max_output_tokens
  }
  const effort = body?.reasoning?.effort
  if (VALID_EFFORTS.has(effort)) config.thinking_level = effort
  const sessionId = requestHeaders.get("x-codex-window-id") ?? body?.prompt_cache_key
  if (typeof sessionId === "string" && sessionId) config.session_id = sessionId

  const model = String(body?.model ?? "").replace(/^penguingo\//, "")
  if (!model) throw new Error("Responses 请求缺少 model")
  return { model, messages, config }
}

function compact(prefix) {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`
}

function responseUsage(usage) {
  if (!usage) return undefined
  const input = Number(usage.prompt_tokens) || 0
  const cached = Number(usage.cached_tokens) || 0
  const thoughts = Number(usage.thoughts_tokens) || 0
  const response = Number(usage.response_tokens) || 0
  return {
    input_tokens: input,
    output_tokens: thoughts + response,
    total_tokens: input + thoughts + response,
    input_tokens_details: { cached_tokens: cached },
    output_tokens_details: { reasoning_tokens: thoughts },
  }
}

class ResponsesEmitter {
  constructor(model) {
    this.model = model
    this.id = compact("resp")
    this.createdAt = Math.floor(Date.now() / 1000)
    this.sequence = 0
    this.output = []
    this.nextIndex = 0
    this.textItem = null
    this.reasoningItem = null
    this.pendingTool = null
    this.usage = undefined
    this.finishReason = "stop"
    this.finished = false
    this.failed = undefined
  }

  event(type, fields) {
    return `event: ${type}\ndata: ${JSON.stringify({
      type,
      ...fields,
      sequence_number: this.sequence++,
    })}\n\n`
  }

  response(status) {
    return {
      id: this.id,
      object: "response",
      created_at: this.createdAt,
      status,
      model: this.model,
      output: status === "in_progress" ? [] : this.output,
      parallel_tool_calls: true,
      tool_choice: "auto",
      tools: [],
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.failed ? { error: this.failed } : {}),
    }
  }

  start() {
    const response = this.response("in_progress")
    return this.event("response.created", { response }) +
      this.event("response.in_progress", { response })
  }

  ensureReasoning() {
    if (this.reasoningItem) return ""
    const index = this.nextIndex++
    this.reasoningItem = {
      index,
      id: compact("rs"),
      text: "",
      added: false,
      encrypted: undefined,
      fidelity: undefined,
    }
    return ""
  }

  reasoningStartEvents() {
    if (this.reasoningItem?.added) return ""
    this.reasoningItem.added = true
    return this.event("response.output_item.added", {
      output_index: this.reasoningItem.index,
      item: {
        type: "reasoning",
        id: this.reasoningItem.id,
        summary: [],
        status: "in_progress",
      },
    }) + this.event("response.reasoning_summary_part.added", {
      item_id: this.reasoningItem.id,
      output_index: this.reasoningItem.index,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    })
  }

  addThinkingDelta(text, fidelity) {
    const encrypted = fidelity?.encrypted_content
    if (!text && !encrypted) return ""
    this.ensureReasoning()
    if (encrypted) this.reasoningItem.encrypted = encrypted
    if (fidelity) this.reasoningItem.fidelity = fidelity
    let events = this.reasoningStartEvents()
    if (text) {
      this.reasoningItem.text += text
      events += this.event("response.reasoning_summary_text.delta", {
        item_id: this.reasoningItem.id,
        output_index: this.reasoningItem.index,
        summary_index: 0,
        delta: text,
      })
    }
    return events
  }

  finishReasoning(text, fidelity) {
    const encrypted = fidelity?.encrypted_content
    if (!this.reasoningItem && !text && !encrypted) return ""
    this.ensureReasoning()
    if (encrypted) this.reasoningItem.encrypted = encrypted
    if (fidelity) this.reasoningItem.fidelity = fidelity
    let events = this.reasoningStartEvents()
    const full = text || this.reasoningItem.text
    this.reasoningItem.text = full
    if (full) {
      events += this.event("response.reasoning_summary_text.done", {
        item_id: this.reasoningItem.id,
        output_index: this.reasoningItem.index,
        summary_index: 0,
        text: full,
      })
    }
    const summary = full ? [{ type: "summary_text", text: full }] : []
    const item = {
      type: "reasoning",
      id: this.reasoningItem.id,
      summary,
      status: "completed",
      ...(this.reasoningItem.encrypted ? { encrypted_content: this.reasoningItem.encrypted } : {}),
      ...(this.reasoningItem.fidelity ? { fidelity: this.reasoningItem.fidelity } : {}),
    }
    if (full) {
      events += this.event("response.reasoning_summary_part.done", {
        item_id: this.reasoningItem.id,
        output_index: this.reasoningItem.index,
        summary_index: 0,
        part: { type: "summary_text", text: full },
      })
    }
    events += this.event("response.output_item.done", {
      output_index: this.reasoningItem.index,
      item,
    })
    this.output.push(item)
    this.reasoningItem = null
    return events
  }

  ensureText() {
    if (this.textItem) return ""
    this.textItem = {
      index: this.nextIndex++,
      id: compact("msg"),
      text: "",
      added: false,
    }
    return ""
  }

  textStartEvents() {
    if (this.textItem?.added) return ""
    this.textItem.added = true
    return this.event("response.output_item.added", {
      output_index: this.textItem.index,
      item: {
        type: "message",
        id: this.textItem.id,
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    }) + this.event("response.content_part.added", {
      item_id: this.textItem.id,
      output_index: this.textItem.index,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    })
  }

  addTextDelta(text) {
    if (!text) return ""
    this.ensureText()
    let events = this.textStartEvents()
    this.textItem.text += text
    events += this.event("response.output_text.delta", {
      item_id: this.textItem.id,
      output_index: this.textItem.index,
      content_index: 0,
      delta: text,
      logprobs: [],
    })
    return events
  }

  finishText(text) {
    if (!this.textItem && !text) return ""
    this.ensureText()
    let events = this.textStartEvents()
    const full = text || this.textItem.text
    this.textItem.text = full
    events += this.event("response.output_text.done", {
      item_id: this.textItem.id,
      output_index: this.textItem.index,
      content_index: 0,
      text: full,
      logprobs: [],
    })
    const part = { type: "output_text", text: full, annotations: [] }
    events += this.event("response.content_part.done", {
      item_id: this.textItem.id,
      output_index: this.textItem.index,
      content_index: 0,
      part,
    })
    const item = {
      type: "message",
      id: this.textItem.id,
      role: "assistant",
      status: "completed",
      content: [part],
    }
    events += this.event("response.output_item.done", {
      output_index: this.textItem.index,
      item,
    })
    this.output.push(item)
    this.textItem = null
    return events
  }

  finishOpen() {
    let events = ""
    if (this.reasoningItem) events += this.finishReasoning(this.reasoningItem.text)
    if (this.textItem) events += this.finishText(this.textItem.text)
    return events
  }

  finishTool(item) {
    const callId = item.tool_call_id || this.pendingTool?.tool_call_id || compact("call")
    const name = item.name || this.pendingTool?.name
    if (!name) return ""
    const args = normalizedArguments(item.arguments ?? this.pendingTool?.arguments)
    const index = this.nextIndex++
    const itemId = compact("fc")
    const added = {
      type: "function_call",
      id: itemId,
      call_id: callId,
      name,
      arguments: "",
      status: "in_progress",
    }
    const done = { ...added, arguments: args, status: "completed" }
    const events = this.event("response.output_item.added", { output_index: index, item: added }) +
      this.event("response.function_call_arguments.delta", {
        item_id: itemId,
        output_index: index,
        delta: args,
      }) +
      this.event("response.function_call_arguments.done", {
        item_id: itemId,
        output_index: index,
        arguments: args,
      }) +
      this.event("response.output_item.done", { output_index: index, item: done })
    this.output.push(done)
    this.pendingTool = null
    return events
  }

  feed(event) {
    if (this.finished) return ""
    if (event?.error) return this.fail(event.error)
    if (event?.event_type === "stop") {
      this.usage = responseUsage(event.usage_metadata)
      this.finishReason = event.finish_reason ?? "stop"
      let events = this.finishOpen()
      if (this.pendingTool) events += this.finishTool(this.pendingTool)
      this.finished = true
      const status = this.finishReason === "length" ? "incomplete" : "completed"
      const type = status === "incomplete" ? "response.incomplete" : "response.completed"
      events += this.event(type, { response: this.response(status) })
      return events
    }
    if (event?.event_type !== "delta" || !Array.isArray(event.content_items)) return ""
    let events = ""
    for (const item of event.content_items) {
      if (item.type === "thinking.delta") {
        events += this.addThinkingDelta(item.thinking, item.fidelity)
        continue
      }
      if (item.type === "thinking.done") {
        events += this.finishReasoning(item.thinking, item.fidelity)
        continue
      }
      if (item.type === "text.delta") {
        if (this.reasoningItem) events += this.finishReasoning(this.reasoningItem.text)
        events += this.addTextDelta(item.text)
        continue
      }
      if (item.type === "text.done") {
        if (this.reasoningItem) events += this.finishReasoning(this.reasoningItem.text)
        events += this.finishText(item.text)
        continue
      }
      if (item.type === "tool_call.delta") {
        if (!this.pendingTool) this.pendingTool = { name: "", arguments: "", tool_call_id: "" }
        if (item.name) this.pendingTool.name = item.name
        if (item.tool_call_id) this.pendingTool.tool_call_id = item.tool_call_id
        if (item.arguments) this.pendingTool.arguments += item.arguments
        continue
      }
      if (item.type === "tool_call.done") {
        events += this.finishOpen()
        events += this.finishTool(item)
      }
    }
    return events
  }

  fail(error) {
    if (this.finished) return ""
    this.finished = true
    this.failed = {
      type: error?.type ?? "upstream_error",
      code: error?.code ?? null,
      message: error?.message ?? String(error),
      param: error?.param ?? null,
    }
    let events = this.finishOpen()
    events += this.event("response.failed", { response: this.response("failed") })
    return events
  }

  finish() {
    if (this.finished) return ""
    this.finished = true
    let events = this.finishOpen()
    if (this.pendingTool) events += this.finishTool(this.pendingTool)
    this.finishReason = "stop"
    events += this.event("response.completed", { response: this.response("completed") })
    return events
  }

  finalResponse() {
    if (this.failed) return this.response("failed")
    return this.response(this.finishReason === "length" ? "incomplete" : "completed")
  }
}

export async function* mmspEvents(body, signal) {
  const reader = body?.getReader()
  if (!reader) throw new Error("Penguin Go 没有返回 MMSP 事件流")
  const decoder = new TextDecoder()
  let buffer = ""
  let data = []
  let stopped = false
  const processLine = line => {
    if (line === "") {
      if (!data.length) return undefined
      const raw = data.join("\n")
      data = []
      if (raw === "[DONE]") {
        if (!stopped) throw new Error("Penguin Go MMSP 流在 stop 事件前结束")
        return { done: true }
      }
      let event
      try {
        event = JSON.parse(raw)
      } catch {
        throw new Error("Penguin Go 返回了无效的 MMSP 事件")
      }
      if (event?.error) {
        const detail = event.error
        throw Object.assign(new Error(detail.message ?? "Penguin Go MMSP 请求失败"), {
          status: detail.status ?? 502,
          type: detail.type,
          code: detail.code,
          param: detail.param,
        })
      }
      if (stopped) throw new Error("Penguin Go MMSP stop 事件后仍返回数据")
      if (event?.event_type === "stop") stopped = true
      if (event?.event_type !== "delta" && event?.event_type !== "stop") {
        throw new Error("Penguin Go 返回了未知的 MMSP 事件类型")
      }
      if (!Array.isArray(event.content_items)) throw new Error("Penguin Go MMSP 事件缺少 content_items")
      return { event }
    }
    if (line.startsWith(":")) return undefined
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    return undefined
  }
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}) }
  signal?.throwIfAborted()
  signal?.addEventListener("abort", abort, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        const result = processLine(line)
        if (!result) continue
        if (result.done) return
        yield result.event
      }
    }
    buffer += decoder.decode()
    if (buffer) {
      const result = processLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer)
      buffer = ""
      if (result?.event) yield result.event
      if (result?.done) return
    }
    if (data.length) {
      const result = processLine("")
      if (result?.event) yield result.event
      if (result?.done) return
    }
    if (!stopped) throw new Error("Penguin Go MMSP 流在 stop 事件前结束")
  } finally {
    signal?.removeEventListener("abort", abort)
    try {
      await reader.cancel()
    } catch {}
  }
}

export async function upstreamErrorResponse(upstream) {
  const text = await upstream.text().catch(() => "")
  let payload
  try {
    payload = text ? JSON.parse(text) : {}
  } catch {
    payload = { error: { type: "upstream_error", message: text || `Penguin Go HTTP ${upstream.status}` } }
  }
  return new Response(JSON.stringify(payload?.error ? payload : { error: payload }), {
    status: upstream.status,
    headers: { "content-type": "application/json" },
  })
}

export async function responsesResponse(upstream, { model, stream = true } = {}) {
  if (!upstream.ok) {
    return upstreamErrorResponse(upstream)
  }

  const emitter = new ResponsesEmitter(model)
  if (!stream) {
    for await (const event of mmspEvents(upstream.body)) {
      emitter.feed(event)
    }
    if (!emitter.finished) emitter.finish()
    if (emitter.failed) {
      return new Response(JSON.stringify({ error: emitter.failed }), {
        status: 502,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify(emitter.finalResponse()), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }

  const encoder = new TextEncoder()
  const abort = new AbortController()
  let closed = false
  const body = new ReadableStream({
    async start(controller) {
      const send = value => {
        if (!closed && value) controller.enqueue(encoder.encode(value))
      }
      send(emitter.start())
      try {
        for await (const event of mmspEvents(upstream.body, abort.signal)) {
          send(emitter.feed(event))
        }
        if (!emitter.finished) send(emitter.finish())
        if (!closed) {
          closed = true
          controller.close()
        }
      } catch (error) {
        send(emitter.fail(error))
        if (!closed) {
          closed = true
          controller.close()
        }
      }
    },
    cancel() {
      closed = true
      abort.abort()
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  })
}
