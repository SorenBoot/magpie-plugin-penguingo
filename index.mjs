import { readFileSync } from "node:fs"
import {
  SITE,
  PROVIDER,
  USER_AGENT,
  SiteError,
  beijingDate,
  dailyCheckin,
  defaultModels,
  findOrCreateKey,
  models as listModels,
  modelsFromIds,
  modelKind,
  overview,
  shell,
  balance,
  session,
  units,
} from "./api.mjs"
import { openBrowserSession } from "./browser.mjs"
import { responsesResponse, toMmspRequest } from "./mmsp.mjs"
import { chatResponse, toMmspChatRequest } from "./chat.mjs"
import { imageResponse, toMmspImageRequest } from "./images.mjs"

const ICON = `data:image/svg+xml;base64,${readFileSync(new URL("./icon.svg", import.meta.url)).toString("base64")}`
const keyOf = auth => auth?.key ?? auth?.access
const cookieOf = auth => auth?.cookie ?? auth?.metadata?.cookie
const csrfOf = auth => auth?.csrfToken ?? auth?.metadata?.csrfToken
const claims = new Map()

function errorResponse(message, status = 400, code = "invalid_request", param) {
  const type = status === 401 ? "authentication_error" : status === 404 ? "not_found_error" : "invalid_request_error"
  return new Response(JSON.stringify({ error: { type, code, message, ...(param ? { param } : {}) } }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function assertTextModel(model) {
  const id = String(model ?? "").replace(/^penguingo\//, "")
  if (modelKind(id) !== "text") {
    throw Object.assign(new Error(`模型 ${id} 不是文本对话模型，不能通过 Responses 或 Chat Completions 调用`), {
      status: 400,
      code: "unsupported_model_type",
      param: "model",
    })
  }
}

function assertImageModel(model) {
  const id = String(model ?? "").replace(/^penguingo\//, "")
  if (modelKind(id) !== "image") {
    throw Object.assign(new Error(`模型 ${id} 不是生图模型`), {
      status: 400,
      code: "unsupported_model_type",
      param: "model",
    })
  }
}

function accountOf(auth, sessionData) {
  return auth?.accountId ?? auth?.metadata?.email ?? auth?.metadata?.username ??
    sessionData?.user?.username ?? sessionData?.user?.email ?? String(sessionData?.user?.id ?? "")
}

function webCredential(raw, apiKey = "") {
  const text = String(raw ?? "").trim()
  if (!text) return { cookie: "", apiKey: String(apiKey ?? "").trim() }
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text)
    return {
      cookie: String(parsed.cookie ?? parsed.Cookie ?? parsed.headers?.cookie ?? "").trim(),
      apiKey: String(parsed.apiKey ?? parsed.api_key ?? apiKey ?? "").trim(),
    }
  }
  return {
    cookie: text.replace(/^cookie:\s*/i, "").replace(/\s*\n\s*/g, " ").trim(),
    apiKey: String(apiKey ?? "").trim(),
  }
}

function panelAuth(auth) {
  const cookie = cookieOf(auth)
  if (!cookie) throw new SiteError("请使用 Penguin Go 浏览器登录后查看余额与签到", 401, "no_panel_session")
  return { ...auth, cookie, csrfToken: csrfOf(auth) }
}

function formatUsage(overviewData, balanceData, sessionData) {
  const currency = balanceData?.currency ?? overviewData?.currency ?? sessionData?.currency ?? "CNY"
  const general = units(balanceData?.accountUnits ?? 0, "通用余额")
  const google = units(balanceData?.googleCreditUnits ?? 0, "Gemini 专用额度")
  const todayCost = units(balanceData?.todayCostUnits ?? 0, "今日消费")
  const totalCost = units(balanceData?.settledCostUnits ?? 0, "累计消费")
  const requests = Number(balanceData?.todayRequestCount ?? balanceData?.todayRequests)
  const windows = [
    { name: "通用余额", balance: general, unit: currency },
    { name: "Gemini 专用额度", balance: google, unit: currency },
    {
      name: "今日消费",
      aside: true,
      display: `${todayCost.toFixed(2)} ${currency}${Number.isSafeInteger(requests) ? ` · ${requests} 次请求` : ""}`,
    },
    { name: "累计消费", aside: true, display: `${totalCost.toFixed(2)} ${currency}` },
  ]
  return {
    plan: "Penguin Go",
    user: overviewData?.user?.username ?? sessionData?.user?.username ?? sessionData?.user?.email,
    balance: `${general.toFixed(2)} ${currency}`,
    windows,
  }
}

async function withPanel(site, auth, save, run, signal) {
  let current = panelAuth(auth)
  let currentSession
  try {
    const first = await session(site, current.cookie, signal)
    currentSession = first.session
    if (first.cookie !== current.cookie) {
      current = { ...current, cookie: first.cookie, metadata: { ...current.metadata, cookie: first.cookie } }
      await save(current)
    }
  } catch (error) {
    if (error instanceof SiteError && error.status === 401) {
      throw new SiteError("Penguin Go 网页会话已过期，请重新登录", 401, "session_expired")
    }
    throw error
  }
  try {
    return await run(current, currentSession)
  } catch (error) {
    if (!(error instanceof SiteError) || error.status !== 403) throw error
    const refreshed = await session(site, current.cookie, signal)
    current = { ...current, cookie: refreshed.cookie, metadata: { ...current.metadata, cookie: refreshed.cookie } }
    await save(current)
    return run(current, refreshed.session)
  }
}

export const PenguinGoPlugin = async (input = {}, options = {}) => {
  const site = String(options.siteUrl ?? SITE).replace(/\/+$/, "")
  const apiBase = String(options.baseUrl ?? `${site}/api/v1`).replace(/\/+$/, "")
  const siteOrigin = new URL(site).origin
  const saveAuth = body => input.client?.auth?.set?.({ path: { id: PROVIDER }, body })

  const getModels = (key, signal) => listModels(apiBase, key, signal)

  async function panelSignIn(cookie, { signal, apiKey } = {}) {
    const current = await session(site, cookie, signal)
    const currentSession = current.session
    const currentOverview = await overview(site, current.cookie, signal)
    const suppliedKey = String(apiKey ?? "").trim()
    let signedKey
    if (suppliedKey) {
      await getModels(suppliedKey, signal)
      signedKey = { key: suppliedKey, cookie: currentOverview.cookie, keyId: undefined, created: false }
    } else {
      signedKey = await findOrCreateKey(
        site,
        currentOverview.cookie,
        currentSession.csrfToken,
        currentOverview.overview,
        signal,
      )
    }
    const accountId = accountOf(undefined, currentSession)
    return {
      type: "success",
      key: signedKey.key,
      access: signedKey.key,
      accountId,
      metadata: {
        cookie: signedKey.cookie,
        csrfToken: currentSession.csrfToken,
        userId: currentSession.user?.id,
        username: currentSession.user?.username,
        email: accountId,
        keyId: signedKey.keyId,
        keyCreated: signedKey.created,
      },
    }
  }

  const usage = async (getAuth, _provider, { signal } = {}) => {
    const auth = await getAuth()
    if (!cookieOf(auth)) return { error: "请使用浏览器登录 Penguin Go 后查看余额与签到", windows: [] }
    try {
      const data = await withPanel(site, auth, saveAuth, async (current, currentSession) => {
        const [overviewData, balanceData] = await Promise.all([
          overview(site, current.cookie, signal),
          balance(site, current.cookie, signal),
        ])
        return {
          overview: overviewData.overview,
          balance: balanceData.balance,
          session: currentSession,
        }
      }, signal)
      return formatUsage(data.overview, data.balance, data.session)
    } catch (error) {
      return {
        error: error instanceof SiteError && error.status === 401
          ? "Penguin Go 网页会话已过期，请重新登录"
          : error.message,
        windows: [],
      }
    }
  }

  const checkin = async (getAuth, _provider) => {
    const auth = await getAuth()
    if (!cookieOf(auth)) return { outcome: "ineligible", message: "请使用浏览器登录 Penguin Go 后才能签到" }
    const scope = accountOf(auth)
    if (claims.has(scope)) return claims.get(scope)
    const pending = (async () => {
      try {
        return await withPanel(site, auth, saveAuth, async (current, currentSession) => {
          const [shellData, overviewData] = await Promise.all([
            shell(site, current.cookie),
            overview(site, current.cookie),
          ])
          const daily = shellData.shell?.dailyCheckin ?? overviewData.overview?.dailyCheckin
          const config = daily?.config
          if (!config || (!Number(config.generalAmount) && !Number(config.googleCreditAmount))) {
            return { outcome: "inactive", message: "Penguin Go 每日签到当前未启用" }
          }
          if (daily?.claimedToday && daily.date === beijingDate()) {
            return { outcome: "done", message: "今日已签到" }
          }
          const result = await dailyCheckin(site, current.cookie, currentSession.csrfToken)
          if (result.result?.alreadyClaimed) return { outcome: "done", message: "今日已签到" }
          const credit = Number(result.result?.generalAmount ?? 0) + Number(result.result?.googleCreditAmount ?? 0)
          return {
            outcome: "claimed",
            ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
            message: "签到成功",
          }
        })
      } catch (error) {
        return {
          outcome: "failed",
          message: error instanceof SiteError && error.status === 401
            ? "Penguin Go 网页会话已过期，请重新登录"
            : error.message,
        }
      }
    })()
    claims.set(scope, pending)
    try {
      return await pending
    } finally {
      claims.delete(scope)
    }
  }

  const auth = {
    provider: PROVIDER,
    icon: ICON,
    refreshLead: 300000,
    async refresh(current) {
      return cookieOf(current) ? { ...current, refreshedAt: Date.now() } : {}
    },
    async loader(getAuth) {
      const initial = await getAuth()
      if (!keyOf(initial)) return {}
      const sendMmsp = (key, body, signal) => fetch(`${apiBase}/stream`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "text/event-stream",
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify(body),
        signal,
      })
      return {
        baseURL: apiBase,
        apiKey: keyOf(initial),
        async fetch(target, init = {}) {
          const request = target instanceof Request ? new Request(target, init) : new Request(target, init)
          const url = new URL(request.url)
          if (url.origin !== siteOrigin) return fetch(request)
          const current = await getAuth()
          const key = keyOf(current)
          if (!key) return errorResponse("Penguin Go 未登录", 401, "authentication_error")
          if (request.method === "GET" && /\/models\/?$/.test(url.pathname)) {
            const upstream = await fetch(`${apiBase}/models`, {
              headers: {
                authorization: `Bearer ${key}`,
                accept: "application/json",
                "user-agent": USER_AGENT,
              },
              signal: request.signal,
            })
            return upstream
          }
          if (request.method === "POST" && /\/responses\/?$/.test(url.pathname)) {
            let payload
            try {
              payload = await request.json()
            } catch {
              return errorResponse("Penguin Go 请求体不是 JSON")
            }
            let mmsp
            try {
              assertTextModel(payload.model)
              mmsp = toMmspRequest(payload, request.headers)
            } catch (error) {
              return errorResponse(error.message, error.status ?? 400, error.code ?? "invalid_request", error.param)
            }
            const upstream = await sendMmsp(key, mmsp, request.signal)
            return responsesResponse(upstream, { model: mmsp.model, stream: payload.stream !== false })
          }
          if (request.method === "POST" && /\/chat\/completions\/?$/.test(url.pathname)) {
            let payload
            try {
              payload = await request.json()
            } catch {
              return errorResponse("Penguin Go 请求体不是 JSON")
            }
            let mmsp
            try {
              assertTextModel(payload.model)
              mmsp = toMmspChatRequest(payload, request.headers)
            } catch (error) {
              return errorResponse(error.message, error.status ?? 400, error.code ?? "invalid_request", error.param)
            }
            const upstream = await sendMmsp(key, mmsp, request.signal)
            return chatResponse(upstream, {
              model: mmsp.model,
              stream: payload.stream !== false,
              includeUsage: payload.stream_options?.include_usage === true,
              signal: request.signal,
            })
          }
          if (request.method === "POST" && /\/images\/generations\/?$/.test(url.pathname)) {
            let payload
            try {
              payload = await request.json()
            } catch {
              return errorResponse("Penguin Go 请求体不是 JSON")
            }
            let mmsp
            try {
              assertImageModel(payload.model)
              mmsp = toMmspImageRequest(payload)
            } catch (error) {
              return errorResponse(error.message, error.status ?? 400, error.code ?? "invalid_request", error.param)
            }
            const upstream = await sendMmsp(key, mmsp, request.signal)
            return imageResponse(upstream, { outputFormat: payload.output_format ?? "png" })
          }
          return errorResponse("Penguin Go 插件只提供 /responses、/chat/completions、/images/generations 和 /models", 404, "not_found")
        },
      }
    },
    usage,
    checkin,
    methods: [
      {
        type: "oauth",
        label: "Penguin Go 浏览器登录（余额与签到）",
        labels: { zh: "Penguin Go 浏览器登录（余额与签到）" },
        async authorize(_values, { signal } = {}) {
          const browser = await openBrowserSession(`${site}/`, { signal })
          return {
            url: "",
            method: "auto",
            opened: true,
            instructions: "请在打开的浏览器中登录 Penguin Go，完成后会自动保存账号、余额和签到会话。",
            async callback(_code, { signal: callbackSignal } = {}) {
              try {
                const captured = await browser.session(300000, callbackSignal ?? signal)
                return await panelSignIn(captured.cookie, { signal: callbackSignal ?? signal })
              } catch (error) {
                return { type: "failed", error: error.message }
              } finally {
                await browser.close().catch(() => {})
              }
            },
          }
        },
      },
      {
        type: "api",
        label: "Penguin Go API Key",
        labels: { zh: "Penguin Go API Key" },
        placeholder: "sk-…",
        prompts: [
          { type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" },
        ],
        async authorize(values = {}) {
          const key = String(values.apiKey ?? values.key ?? "").trim()
          if (!key) return { type: "failed", error: "请填写 Penguin Go API Key" }
          try {
            const models = await getModels(key)
            if (!models.length) return { type: "failed", error: "Penguin Go 未返回可用模型" }
            return { type: "success", key, metadata: { modelCount: models.length } }
          } catch (error) {
            return { type: "failed", error: error.message }
          }
        },
      },
      {
        type: "api",
        label: "Penguin Go 网页 Cookie（余额与签到）",
        labels: { zh: "Penguin Go 网页 Cookie（余额与签到）" },
        prompts: [
          {
            type: "password",
            key: "cookie",
            message: "网页 Cookie",
            placeholder: "relay_session=…; 其它 Cookie",
          },
          {
            type: "password",
            key: "apiKey",
            message: "API Key（可选）",
            placeholder: "留空则复用或创建一个 Key",
          },
        ],
        async authorize(values = {}, { signal } = {}) {
          try {
            const parsed = webCredential(values.cookie, values.apiKey)
            if (!parsed.cookie) return { type: "failed", error: "请粘贴 Penguin Go 请求头里的 Cookie" }
            return await panelSignIn(parsed.cookie, { signal, apiKey: parsed.apiKey })
          } catch (error) {
            return { type: "failed", error: error.message }
          }
        },
      },
    ],
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: "Penguin Go",
        npm: "@ai-sdk/openai",
        api: apiBase,
        models: {},
      }
    },
    auth,
    provider: {
      id: PROVIDER,
      async models(provider, { auth: current, signal } = {}) {
        if (!keyOf(current)) return provider?.models ?? defaultModels(apiBase)
        const listed = await getModels(keyOf(current), signal)
        return modelsFromIds(listed.map(item => String(item.id)), apiBase)
      },
    },
  }
}
