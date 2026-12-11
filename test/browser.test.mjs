import assert from "node:assert/strict"
import { test } from "node:test"
import { cookieHeader, profileRoot } from "../browser.mjs"

test("cookieHeader 取同名的更具体路径并跳过过期 Cookie", () => {
  const header = cookieHeader([
    { name: "session", value: "root", path: "/", expires: 9999999999 },
    { name: "session", value: "specific", path: "/api", expires: 9999999999 },
    { name: "old", value: "gone", path: "/", expires: 1 },
  ])
  assert.equal(header, "session=specific")
})

test("profileRoot 使用 Penguin Go 专属目录", () => {
  assert.equal(profileRoot({ PENGUINGO_PROFILE: "C:\\tmp\\penguin" }, "win32"), "C:\\tmp\\penguin")
})
