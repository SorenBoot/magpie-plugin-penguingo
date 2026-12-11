import { spawn, execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

const processes = new Set()
process.once("exit", () => {
  for (const child of processes) child.kill()
})

export function findBrowser(env = process.env, platform = process.platform) {
  const candidates = [
    env.PENGUINGO_BROWSER,
    ...(platform === "win32" ? [
      join(env.PROGRAMFILES ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
      join(env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
      join(env.LOCALAPPDATA ?? tmpdir(), "Google/Chrome/Application/chrome.exe"),
      join(env.PROGRAMFILES ?? "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
    ] : platform === "darwin" ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]),
  ]
  return candidates.find(path => path && existsSync(path))
}

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.PENGUINGO_PROFILE) return resolve(env.PENGUINGO_PROFILE)
  const parent = platform === "win32" ? env.LOCALAPPDATA ?? tmpdir() : env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  return join(parent, "magpie", "penguingo-browser")
}

async function reservePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

export async function findPage(port, origin) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
  const targets = await response.json()
  return targets.find(target => target.type === "page" && target.url.startsWith(origin) && target.webSocketDebuggerUrl)
}

function cdp(websocket, method, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(websocket)
    const id = 1
    const timer = setTimeout(() => finish(new Error(`浏览器调试命令超时：${method}`)), 5000)
    const finish = (error, value) => {
      clearTimeout(timer)
      socket.close()
      if (error) {
        reject(error)
        return
      }
      resolve(value)
    }
    socket.addEventListener("open", () => socket.send(JSON.stringify({ id, method, params })))
    socket.addEventListener("error", () => finish(new Error("浏览器调试连接失败")))
    socket.addEventListener("message", event => {
      const payload = JSON.parse(String(event.data))
      if (payload.id !== id) return
      if (payload.error) {
        finish(new Error(payload.error.message ?? method))
        return
      }
      finish(undefined, payload.result)
    })
  })
}

export async function evaluateCdp(websocket, expression) {
  const result = await cdp(websocket, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "读取登录页超时")
  return result.result?.value
}

export async function cookiesCdp(websocket, origin) {
  await cdp(websocket, "Network.enable").catch(() => {})
  const result = await cdp(websocket, "Network.getCookies", { urls: [origin] })
  return Array.isArray(result.cookies) ? result.cookies : []
}

export function cookieHeader(cookies) {
  const byName = new Map()
  for (const cookie of cookies) {
    if (!cookie?.name || typeof cookie.value !== "string") continue
    if (cookie.expires !== undefined && cookie.expires >= 0 && cookie.expires * 1000 <= Date.now()) continue
    const current = byName.get(cookie.name)
    if (!current || (cookie.path?.length ?? 0) > (current.path?.length ?? 0)) byName.set(cookie.name, cookie)
  }
  return [...byName.values()].map(cookie => `${cookie.name}=${cookie.value}`).join("; ")
}

export async function openBrowserSession(url, { signal } = {}) {
  signal?.throwIfAborted()
  const executable = findBrowser()
  if (!executable) throw new Error("未找到 Chrome 或 Edge，请设置 PENGUINGO_BROWSER 或使用 API Key 登录")
  const origin = new URL(url).origin
  const root = profileRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const parent = await realpath(root)
  const profile = await mkdtemp(join(parent, "login-"))
  const port = await reservePort()
  const child = spawn(executable, [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-mode",
    "--new-window",
    url,
  ], { stdio: "ignore", windowsHide: true })
  processes.add(child)
  let exited = false
  let launchError
  let closing
  child.once("exit", () => {
    exited = true
    processes.delete(child)
  })
  child.once("error", error => {
    launchError = error
    exited = true
    processes.delete(child)
  })

  const close = () => {
    if (closing) return closing
    signal?.removeEventListener("abort", abort)
    closing = (async () => {
      if (!exited && process.platform === "win32" && child.pid) {
        await new Promise(done => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, done))
      }
      if (!exited) child.kill("SIGKILL")
      processes.delete(child)
      const target = await realpath(profile)
      if (dirname(target) !== parent || !basename(target).startsWith("login-")) {
        throw new Error("浏览器临时目录超出本次登录目录")
      }
      await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
    })()
    return closing
  }
  const abort = () => { void close().catch(() => {}) }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  return {
    close,
    async session(timeoutMs = 300000, callbackSignal = signal) {
      const deadline = Date.now() + timeoutMs
      while (!closing && !exited && Date.now() < deadline) {
        callbackSignal?.throwIfAborted()
        const page = await findPage(port, origin).catch(() => undefined)
        if (page) {
          const result = await evaluateCdp(page.webSocketDebuggerUrl,
            "fetch('/api/session',{credentials:'include'}).then(async r=>({status:r.status,body:await r.json().catch(()=>({}))}))",
          ).catch(() => undefined)
          if (result?.status === 200 && result.body?.user) {
            const cookies = await cookiesCdp(page.webSocketDebuggerUrl, origin).catch(() => [])
            const cookie = cookieHeader(cookies)
            if (cookie) return { session: result.body, cookie, cookies }
          }
        }
        await new Promise(done => setTimeout(done, 750))
      }
      if (launchError) throw new Error(`浏览器启动失败：${launchError.message}`)
      throw new Error("未取得 Penguin Go 登录会话，请重新登录")
    },
  }
}
