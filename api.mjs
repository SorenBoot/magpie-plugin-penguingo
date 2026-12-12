import { randomUUID } from "node:crypto"

export const SITE = "https://go.penguin.ooo"
export const MMSP_BASE = `${SITE}/api/v1`
export const PROVIDER = "penguingo"
export const USER_AGENT = "magpie-plugin-penguingo/0.2.0"

const MODEL_NAMES = {
  "deepseek-flash": "DeepSeek Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "gemini-3.1-flash-lite": "Gemini 3.1 Flash Lite",
  "gemini-3.1-pro-preview": "Gemini 3.1 Pro Preview",
  "gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash Lite",
  "gemini-3.6-flash": "Gemini 3.6 Flash",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
}

const REASONING = {
  deepseek: ["low", "high", "max"],
  gemini: ["low", "medium", "high", "xhigh"],
}

const MODEL_SPECS = {
  "deepseek-flash": { context: 1048576, output: 393216, input: ["text", "image"], levels: REASONING.deepseek },
  "deepseek-v4-pro": { context: 1048576, output: 393216, input: ["text"], levels: REASONING.deepseek },
  "gemini-3.1-flash-lite": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-3.1-pro-preview": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-3.5-flash": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-3.5-flash-lite": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-3.6-flash": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-3.8-flash": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-4-argon": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
  "gemini-4-hydrogen": { context: 1048576, output: 65536, input: ["text", "image"], levels: REASONING.gemini },
}

const UNAVAILABLE_WEB_TAG = "搜索/抓取·待接入"

export class SiteError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "SiteError"
    this.status = status
    this.code = code
  }
}

export function modelKind(id) {
  if (/(?:^|[-.])asr$/i.test(id)) return "asr"
  if (/(?:^|[-.])tts$/i.test(id)) return "tts"
  if (/embedding/i.test(id)) return "embedding"
  if (/^gemini-nano-banana/i.test(id) || /^imagen(?:[-.]|$)/i.test(id) || /^(?:gpt-)?image(?:[-.]|$)/i.test(id) || /(?:^|[-.])image(?:[-.]|$)/i.test(id)) return "image"
  if (/^gemini-omni(?:[-.]|$)/i.test(id)) return "video"
  if (/(?:^|[-.])video$/i.test(id)) return "video"
  if (/(?:^|[-.])search$/i.test(id)) return "search"
  if (/(?:^|[-.])fetch$/i.test(id)) return "fetch"
  return "text"
}

export function isChatModel(id) {
  return modelKind(id) === "text"
}

export function modelName(id) {
  return MODEL_NAMES[id] ?? id
}

export function modelEntry(id, baseUrl) {
  const kind = modelKind(id)
  const spec = MODEL_SPECS[id]
  const model = {
    id,
    name: modelName(id),
    api: { id, url: baseUrl, npm: "@ai-sdk/openai-compatible" },
    limit: { context: 0, output: 0 },
    modalities: { input: ["text"], output: ["text"] },
  }
  if (kind === "image") return { ...model, modalities: { input: ["text"], output: ["image"] }, tool_call: false }
  if (kind === "tts") return { ...model, modalities: { input: ["text"], output: ["audio"] }, tool_call: false }
  if (kind === "asr") return { ...model, modalities: { input: ["audio"], output: ["text"] }, tool_call: false }
  if (kind === "embedding") return { ...model, modalities: { input: ["text"], output: ["embedding"] }, tool_call: false }
  if (kind === "video") return { ...model, modalities: { input: ["text"], output: ["video"] }, tool_call: false }
  if (kind === "search" || kind === "fetch") {
    return { ...model, tag: UNAVAILABLE_WEB_TAG, tool_call: false }
  }
  if (!spec) {
    return { ...model, api: { ...model.api, npm: "@ai-sdk/openai" }, also: ["@ai-sdk/openai-compatible"] }
  }
  return {
    ...model,
    api: { ...model.api, npm: "@ai-sdk/openai" },
    also: ["@ai-sdk/openai-compatible"],
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    variants: Object.fromEntries(spec.levels.map(level => [level, { reasoningEffort: level }])),
    tool_call: true,
    modalities: { input: spec.input, output: ["text"] },
  }
}

export function modelsFromIds(ids, baseUrl) {
  return Object.fromEntries(ids.map(id => [id, modelEntry(id, baseUrl)]))
}

export function defaultModels(baseUrl) {
  return modelsFromIds(Object.keys(MODEL_NAMES), baseUrl)
}

export function units(value, name) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw new Error(`Penguin Go ${name}格式异常`)
  return number / 1e12
}

export function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function timeout(signal) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
}

function mergeSetCookie(cookie, response) {
  const values = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : []
  if (!values.length) return cookie
  const jar = new Map()
  for (const item of String(cookie ?? "").split(";").map(value => value.trim()).filter(Boolean)) {
    const at = item.indexOf("=")
    if (at > 0) jar.set(item.slice(0, at), item.slice(at + 1))
  }
  for (const value of values) {
    const pair = value.split(";", 1)[0]
    const at = pair.indexOf("=")
    if (at <= 0) continue
    const name = pair.slice(0, at)
    const next = pair.slice(at + 1)
    if (/max-age=0/i.test(value) || next === "") {
      jar.delete(name)
      continue
    }
    jar.set(name, next)
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ")
}

async function requestJson(url, { cookie, csrf, apiKey, method = "GET", body, signal, headers } = {}) {
  const requestHeaders = new Headers(headers)
  requestHeaders.set("accept", "application/json")
  requestHeaders.set("user-agent", USER_AGENT)
  if (apiKey) requestHeaders.set("authorization", `Bearer ${apiKey}`)
  if (cookie) requestHeaders.set("cookie", cookie)
  if (csrf) requestHeaders.set("x-csrf-token", csrf)
  if (body !== undefined) requestHeaders.set("content-type", "application/json")

  const response = await fetch(url, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeout(signal),
    redirect: "error",
  })
  const text = await response.text()
  let payload
  try {
    payload = text ? JSON.parse(text) : {}
  } catch {
    throw new SiteError(`Penguin Go 返回了非 JSON 响应（HTTP ${response.status}）`, response.status)
  }
  if (!response.ok) {
    const error = payload?.error
    throw new SiteError(
      typeof error === "string" ? error : error?.message ?? `Penguin Go HTTP ${response.status}`,
      response.status,
      typeof error === "object" ? error?.code : payload?.code,
    )
  }
  return { payload, cookie: mergeSetCookie(cookie, response) }
}

export async function session(site, cookie, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/session`, { cookie, signal })
  if (!payload?.user || typeof payload.user !== "object") throw new SiteError("Penguin Go 会话无效", 401)
  return { session: payload, cookie: next }
}

export async function overview(site, cookie, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/me/overview`, {
    cookie, signal, headers: { "x-user-ui-request": "1" },
  })
  return { overview: payload, cookie: next }
}

export async function shell(site, cookie, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/me/shell`, {
    cookie, signal, headers: { "x-user-ui-request": "1" },
  })
  return { shell: payload, cookie: next }
}

export async function balance(site, cookie, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/me/balance`, {
    cookie, signal, headers: { "x-user-ui-request": "1" },
  })
  return { balance: payload, cookie: next }
}

export async function models(apiUrl, apiKey, signal) {
  const { payload } = await requestJson(`${apiUrl}/models`, { apiKey, signal })
  if (!Array.isArray(payload?.data) || !payload.data.every(item => typeof item?.id === "string" && item.id)) {
    throw new SiteError("Penguin Go 模型目录格式异常", 502)
  }
  return payload.data
}

export async function copyKey(site, cookie, csrf, id, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/keys/${encodeURIComponent(id)}/copy`, {
    cookie, csrf, method: "POST", signal, headers: { "x-user-ui-request": "1" },
  })
  if (typeof payload?.key !== "string" || !payload.key) throw new SiteError("Penguin Go 未返回可用的 API Key", 502)
  return { key: payload.key, cookie: next }
}

export async function createKey(site, cookie, csrf, name, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/keys`, {
    cookie, csrf, method: "POST", body: { name }, signal, headers: { "x-user-ui-request": "1" },
  })
  return { payload, cookie: next }
}

export async function dailyCheckin(site, cookie, csrf, signal) {
  const { payload, cookie: next } = await requestJson(`${site}/api/me/daily-checkin`, {
    cookie, csrf, method: "POST", body: {}, signal, headers: { "x-user-ui-request": "1" },
  })
  return { result: payload, cookie: next }
}

export function randomKeyName() {
  return `Magpie-${randomUUID().slice(0, 8)}`
}

export async function findOrCreateKey(site, cookie, csrf, currentOverview, signal) {
  const keys = Array.isArray(currentOverview?.apiKeys) ? currentOverview.apiKeys : []
  for (const item of keys) {
    if (!item?.copyable || item.id === undefined) continue
    try {
      const copied = await copyKey(site, cookie, csrf, item.id, signal)
      return { key: copied.key, cookie: copied.cookie, keyId: item.id, created: false }
    } catch {}
  }

  const created = await createKey(site, cookie, csrf, randomKeyName(), signal)
  const key = created.payload?.key ?? created.payload?.apiKey ?? created.payload?.data?.key
  if (typeof key === "string" && key) return { key, cookie: created.cookie, keyId: created.payload?.id, created: true }

  const refreshed = await overview(site, created.cookie, signal)
  for (const item of Array.isArray(refreshed.overview?.apiKeys) ? refreshed.overview.apiKeys : []) {
    if (!item?.copyable || item.id === undefined) continue
    try {
      const copied = await copyKey(site, refreshed.cookie, csrf, item.id, signal)
      return { key: copied.key, cookie: copied.cookie, keyId: item.id, created: false }
    } catch {}
  }
  throw new Error("Penguin Go 登录成功，但没有取得 API Key；请先在网站创建 Key，再用 API Key 登录")
}
