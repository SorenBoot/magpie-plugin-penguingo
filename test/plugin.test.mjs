import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { PenguinGoPlugin } from "../index.mjs"
import { findOrCreateKey, overview } from "../api.mjs"

const DAY = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="

async function fixture(t) {
  const calls = []
  const state = {
    claimed: false,
    key: "sk-test",
    modelIds: ["deepseek-flash", "gemini-4-hydrogen", "deepseek-asr", "gemini-nano-banana-3"],
    apiKeys: [{ id: 11, copyable: true }],
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const body = raw ? JSON.parse(raw) : undefined
    const url = new URL(request.url, "http://localhost")
    calls.push({ path: url.pathname, method: request.method, headers: request.headers, body, raw })

    const json = (data, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(data))
    }
    const panel = data => json(data)
    const sessionCookie = "relay_session=session-1"
    const authed = request.headers.cookie === sessionCookie
    const csrf = request.headers["x-csrf-token"] === "csrf-1"

    if (url.pathname === "/api/v1/models") {
      if (request.headers.authorization !== `Bearer ${state.key}`) return json({ error: "invalid key" }, 401)
      return json({ object: "list", data: state.modelIds.map(id => ({ id, object: "model" })) })
    }
    if (url.pathname === "/api/v1/stream") {
      if (request.headers.authorization !== `Bearer ${state.key}`) return json({ error: "invalid key" }, 401)
      const hasTool = body?.config?.tools?.length
      const items = body?.config?.image_config
        ? [
            { event_type: "delta", content_items: [{ type: "inline_data.done", mime_type: "image/png", data: PNG }] },
            { event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 3, response_tokens: 4 }, finish_reason: "stop" },
          ]
        : hasTool
        ? [
            { event_type: "delta", content_items: [{ type: "tool_call.done", name: "get_weather", arguments: "{\"city\":\"Beijing\"}", tool_call_id: "call_1" }] },
            { event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 4, response_tokens: 5 }, finish_reason: "stop" },
          ]
        : [
            { event_type: "delta", content_items: [{ type: "text.done", text: "OK" }] },
            { event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 2, response_tokens: 1 }, finish_reason: "stop" },
          ]
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(items.map(item => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n")
      return
    }
    if (url.pathname === "/api/session") {
      if (!authed) return json({ error: "Not authenticated" }, 401)
      return json({ user: { id: 7, username: "tester" }, csrfToken: "csrf-1", currency: "CNY" })
    }
    if (url.pathname === "/api/me/overview") {
      if (!authed) return json({ error: "Not authenticated" }, 401)
      return panel({
        user: { id: 7, username: "tester" },
        currency: "CNY",
        apiKeys: state.apiKeys,
        dailyCheckin: { date: DAY, claimedToday: state.claimed, config: { generalAmount: 5, googleCreditAmount: 2 } },
      })
    }
    if (url.pathname === "/api/me/shell") {
      if (!authed) return json({ error: "Not authenticated" }, 401)
      return panel({
        userId: 7,
        currency: "CNY",
        dailyCheckin: { date: DAY, claimedToday: state.claimed, config: { generalAmount: 5, googleCreditAmount: 2 } },
      })
    }
    if (url.pathname === "/api/me/balance") {
      if (!authed) return json({ error: "Not authenticated" }, 401)
      return panel({
        userId: 7,
        currency: "CNY",
        accountUnits: "12500000000000",
        googleCreditUnits: "3000000000000",
        settledCostUnits: "1000000000000",
        todayCostUnits: "500000000000",
        todayRequestCount: 3,
      })
    }
    if (url.pathname === "/api/keys/11/copy") {
      if (!authed || !csrf) return json({ error: "CSRF" }, 403)
      return panel({ key: "sk-test" })
    }
    if (url.pathname === "/api/keys" && request.method === "POST") {
      if (!authed || !csrf) return json({ error: "CSRF" }, 403)
      state.apiKeys = [{ id: 12, copyable: true }]
      return panel({ id: 12, key: "sk-new" })
    }
    if (url.pathname === "/api/me/daily-checkin" && request.method === "POST") {
      if (!authed || !csrf) return json({ error: "CSRF" }, 403)
      const alreadyClaimed = state.claimed
      state.claimed = true
      return panel({ date: DAY, alreadyClaimed, generalAmount: 5, googleCreditAmount: 2 })
    }
    return json({ error: "not found" }, 404)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const saved = {}
  const plugin = await PenguinGoPlugin({ client: { auth: { async set({ body }) { Object.assign(saved, body) } } } }, {
    siteUrl: origin,
    baseUrl: `${origin}/api/v1`,
  })
  return { origin, plugin, calls, state, saved, cookie: "relay_session=session-1" }
}

test("API Key 登录、模型目录和 Responses 文本流", async t => {
  const f = await fixture(t)
  const signed = await f.plugin.auth.methods[1].authorize({ apiKey: "sk-test" })
  assert.equal(signed.type, "success")
  const auth = { type: "api", key: signed.key }
  const loader = await f.plugin.auth.loader(async () => auth)
  const response = await loader.fetch(`${f.origin}/api/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-flash",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
    }),
  })
  const text = await response.text()
  assert.equal(response.status, 200)
  assert.match(text, /event: response\.output_text\.done/)
  assert.match(text, /"text":"OK"/)
  assert.equal((await f.plugin.provider.models({ models: {} }, { auth }))["deepseek-flash"].api.npm, "@ai-sdk/openai")
})

test("Chat Completions 与 Images 路由都转发到 MMSP", async t => {
  const f = await fixture(t)
  const auth = { type: "api", key: "sk-test" }
  const loader = await f.plugin.auth.loader(async () => auth)
  const unsupportedImageModel = await loader.fetch(`${f.origin}/api/v1/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-hydrogen", prompt: "draw" }),
  })
  assert.equal(unsupportedImageModel.status, 400)
  assert.equal((await unsupportedImageModel.json()).error.code, "unsupported_model_type")
  const unsupported = await loader.fetch(`${f.origin}/api/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-nano-banana-3", messages: [{ role: "user", content: "draw" }] }),
  })
  assert.equal(unsupported.status, 400)
  assert.equal((await unsupported.json()).error.code, "unsupported_model_type")
  const chat = await loader.fetch(`${f.origin}/api/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.4,
      stream: true,
      stream_options: { include_usage: true },
    }),
  })
  const chatText = await chat.text()
  assert.equal(chat.status, 200)
  assert.match(chatText, /"object":"chat\.completion\.chunk"/)
  assert.match(chatText, /"content":"OK"/)
  assert.match(chatText, /"usage"/)
  const chatRequest = f.calls.findLast(call => call.path === "/api/v1/stream")
  assert.equal(chatRequest.body.config.temperature, 0.4)
  assert.equal(chatRequest.body.model, "deepseek-flash")

  const image = await loader.fetch(`${f.origin}/api/v1/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-nano-banana-3", prompt: "a penguin", size: "1024x1024" }),
  })
  const imageBody = await image.json()
  assert.equal(image.status, 200)
  assert.equal(imageBody.data[0].b64_json, PNG)
  assert.deepEqual(imageBody.usage, { input_tokens: 3, output_tokens: 4, total_tokens: 7 })
  const imageRequest = f.calls.findLast(call => call.path === "/api/v1/stream")
  assert.deepEqual(imageRequest.body.config.image_config, { aspect_ratio: "1:1", resolution: "1K" })

  const models = await f.plugin.provider.models({ models: {} }, { auth })
  assert.ok(models["deepseek-asr"])
  assert.deepEqual(models["gemini-nano-banana-3"].modalities, { input: ["text"], output: ["image"] })
})

test("Responses 工具调用保留 call_id", async t => {
  const f = await fixture(t)
  const auth = { type: "api", key: "sk-test" }
  const loader = await f.plugin.auth.loader(async () => auth)
  const response = await loader.fetch(`${f.origin}/api/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-flash",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "weather" }] }],
      tools: [{ type: "function", name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } }],
      stream: true,
    }),
  })
  const text = await response.text()
  assert.match(text, /"type":"function_call"/)
  assert.match(text, /"call_id":"call_1"/)
  assert.match(text, /"arguments":"\{\\"city\\":\\"Beijing\\"\}"/)
})

test("浏览器会话认证后读取余额和签到，已签到不重复提交", async t => {
  const f = await fixture(t)
  const auth = {
    type: "api",
    key: "sk-test",
    metadata: { cookie: f.cookie, csrfToken: "csrf-1", email: "tester" },
  }
  const usage = await f.plugin.auth.usage(async () => auth)
  assert.equal(usage.balance, "12.50 CNY")
  assert.deepEqual(usage.windows.slice(0, 2), [
    { name: "通用余额", balance: 12.5, unit: "CNY" },
    { name: "Gemini 专用额度", balance: 3, unit: "CNY" },
  ])
  const concurrent = await Promise.all([
    f.plugin.auth.checkin(async () => auth),
    f.plugin.auth.checkin(async () => auth),
  ])
  assert.ok(concurrent.every(result => result.outcome === "claimed"))
  assert.equal((await f.plugin.auth.checkin(async () => auth)).outcome, "done")
  assert.equal(f.state.claimed, true)
  assert.equal(f.calls.filter(call => call.path === "/api/me/daily-checkin").length, 1)
})

test("API Key 账号不能查询余额或签到", async t => {
  const f = await fixture(t)
  const auth = { type: "api", key: "sk-test" }
  assert.match((await f.plugin.auth.usage(async () => auth)).error, /浏览器登录/)
  assert.equal((await f.plugin.auth.checkin(async () => auth)).outcome, "ineligible")
})

test("浏览器登录复用可复制 Key，没有 Key 时创建", async t => {
  const f = await fixture(t)
  const current = await overview(f.origin, f.cookie)
  const reused = await findOrCreateKey(f.origin, f.cookie, "csrf-1", current.overview)
  assert.equal(reused.key, "sk-test")
  f.state.apiKeys = []
  const created = await findOrCreateKey(f.origin, f.cookie, "csrf-1", { apiKeys: [] })
  assert.equal(created.key, "sk-new")
})

test("网页 Cookie 令牌登录获取账号、余额会话和模型 Key", async t => {
  const f = await fixture(t)
  const signed = await f.plugin.auth.methods[2].authorize({ cookie: `Cookie: ${f.cookie}` })
  assert.equal(signed.type, "success", signed.error)
  assert.equal(signed.key, "sk-test")
  assert.equal(signed.metadata.cookie, f.cookie)
  assert.equal(signed.metadata.csrfToken, "csrf-1")
  assert.equal(signed.metadata.email, "tester")
  assert.equal((await f.plugin.auth.usage(async () => ({
    type: "api",
    key: signed.key,
    metadata: signed.metadata,
  }))).balance, "12.50 CNY")
})

test("网页 Cookie 令牌无效时不保存", async t => {
  const f = await fixture(t)
  const signed = await f.plugin.auth.methods[2].authorize({ cookie: "relay_session=invalid" })
  assert.equal(signed.type, "failed")
  assert.match(signed.error, /Not authenticated|登录/)
})
