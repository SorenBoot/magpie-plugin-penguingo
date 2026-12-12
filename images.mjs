import { mmspEvents, upstreamErrorResponse } from "./mmsp.mjs"
import { inflateSync } from "node:zlib"

const ASPECT_RATIOS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"])
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const PNG_CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})
const PNG_PASSES = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
]
const IMAGE_SIZES = {
  "1024x1024": { aspect_ratio: "1:1", resolution: "1K" },
  "1536x1024": { aspect_ratio: "3:2", resolution: "1K" },
  "1024x1536": { aspect_ratio: "2:3", resolution: "1K" },
  "848x1264": { aspect_ratio: "2:3", resolution: "1K" },
  "1264x848": { aspect_ratio: "3:2", resolution: "1K" },
  "896x1200": { aspect_ratio: "3:4", resolution: "1K" },
  "1200x896": { aspect_ratio: "4:3", resolution: "1K" },
  "768x1376": { aspect_ratio: "9:16", resolution: "1K" },
  "1376x768": { aspect_ratio: "16:9", resolution: "1K" },
  "1584x672": { aspect_ratio: "21:9", resolution: "1K" },
  "2048x2048": { aspect_ratio: "1:1", resolution: "2K" },
  "1696x2528": { aspect_ratio: "2:3", resolution: "2K" },
  "2528x1696": { aspect_ratio: "3:2", resolution: "2K" },
  "1792x2400": { aspect_ratio: "3:4", resolution: "2K" },
  "2400x1792": { aspect_ratio: "4:3", resolution: "2K" },
  "1536x2752": { aspect_ratio: "9:16", resolution: "2K" },
  "2752x1536": { aspect_ratio: "16:9", resolution: "2K" },
  "3168x1344": { aspect_ratio: "21:9", resolution: "2K" },
}
const IMAGE_FIELDS = new Set([
  "model", "prompt", "n", "size", "resolution", "aspect_ratio", "response_format",
  "quality", "background", "output_format", "user", "complexity",
])

function invalidParameter(param, message) {
  return Object.assign(new Error(message), {
    status: 400,
    type: "invalid_request_error",
    code: "unsupported_parameter",
    param,
  })
}

export function toMmspImageRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalidParameter(null, "Images 请求体必须是 JSON 对象")
  }
  if (typeof body.model !== "string" || !body.model.trim()) {
    throw invalidParameter("model", "Images 请求缺少 model")
  }
  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw invalidParameter("prompt", "Images 请求缺少 prompt")
  }
  for (const field of Object.keys(body)) {
    if (!IMAGE_FIELDS.has(field)) throw invalidParameter(field, `基础生图不支持参数 ${field}`)
  }
  if (body.n !== undefined && body.n !== 1) {
    throw invalidParameter("n", "基础生图每次只支持一张图片，n 必须为 1")
  }
  if (body.quality !== undefined && body.quality !== "auto") {
    throw invalidParameter("quality", "MMSP 生图暂不支持指定 quality")
  }
  if (body.background !== undefined && body.background !== "auto") {
    throw invalidParameter("background", "基础生图仅支持 background=auto")
  }
  if (body.output_format !== undefined && body.output_format !== "png") {
    throw invalidParameter("output_format", "基础生图仅支持 PNG 输出")
  }
  if (body.response_format !== undefined && body.response_format !== "b64_json") {
    throw invalidParameter("response_format", "MMSP 仅返回内嵌图片，response_format 仅支持 b64_json")
  }
  if (body.complexity !== undefined && body.complexity !== "") {
    throw invalidParameter("complexity", "MMSP 生图暂不支持 complexity")
  }
  if (body.size !== undefined && body.size !== "auto" && !Object.hasOwn(IMAGE_SIZES, body.size)) {
    throw invalidParameter("size", "不支持该 size，请使用 auto、支持的像素尺寸或 aspect_ratio 与 resolution")
  }
  if (body.resolution !== undefined && body.resolution !== "1K" && body.resolution !== "2K") {
    throw invalidParameter("resolution", "resolution 仅支持 1K 或 2K")
  }
  if (body.aspect_ratio !== undefined && !ASPECT_RATIOS.has(body.aspect_ratio)) {
    throw invalidParameter("aspect_ratio", "不支持该 aspect_ratio")
  }
  if (body.user !== undefined && typeof body.user !== "string") {
    throw invalidParameter("user", "user 必须是字符串")
  }
  const size = IMAGE_SIZES[body.size]
  if (size && body.aspect_ratio !== undefined && size.aspect_ratio !== body.aspect_ratio) {
    throw invalidParameter("aspect_ratio", "aspect_ratio 与 size 的宽高比不一致")
  }
  if (size && body.resolution !== undefined && size.resolution !== body.resolution) {
    throw invalidParameter("resolution", "resolution 与 size 的分辨率档位不一致")
  }
  const imageConfig = {
    ...size,
    ...(body.aspect_ratio !== undefined ? { aspect_ratio: body.aspect_ratio } : {}),
    ...(body.resolution !== undefined ? { resolution: body.resolution } : {}),
  }
  return {
    model: body.model.replace(/^penguingo\//, ""),
    messages: [{ role: "user", content_items: [{ type: "text.done", text: body.prompt }] }],
    config: {
      ...(Object.keys(imageConfig).length ? { image_config: imageConfig } : {}),
      ...(body.user ? { session_id: body.user } : {}),
    },
  }
}

export async function imageResponse(upstream, { outputFormat = "png" } = {}) {
  if (!upstream.ok) return upstreamErrorResponse(upstream)
  try {
    const images = []
    const texts = []
    const usages = []
    for await (const event of mmspEvents(upstream.body)) {
      if (event.event_type === "stop") {
        if (event.finish_reason === "length") throw new Error("Penguin Go 生图输出未完成")
        if (event.usage_metadata) usages.push(event.usage_metadata)
        continue
      }
      for (const item of event.content_items) {
        if (item.type === "text.done") texts.push(item.text)
        if (item.type !== "inline_data.done") continue
        if (typeof item.mime_type !== "string" || !item.mime_type.startsWith("image/")) {
          throw new Error("Penguin Go 生图返回了非图像数据")
        }
        if (typeof item.data !== "string" || !item.data || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.data)) {
          throw new Error("Penguin Go 生图返回了无效的 base64 图像数据")
        }
        const bytes = Buffer.from(item.data, "base64")
        if (item.mime_type === "image/png" && !validPng(bytes)) {
          throw new Error("Penguin Go 生图返回的 PNG 数据无效")
        }
        if (outputFormat === "png" && item.mime_type !== "image/png") {
          throw new Error("Penguin Go 未按请求返回 PNG 图片")
        }
        images.push({ b64_json: item.data, media_type: item.mime_type })
      }
    }
    if (!images.length) throw new Error("Penguin Go 没有返回生成的图片")
    if (images.length > 1) throw new Error("MMSP 生图一次返回了多张图片，无法满足 n=1")
    const usage = usages[0]
    const inputTokens = usage?.prompt_tokens ?? 0
    const outputTokens = usage ? (usage.response_tokens ?? 0) + (usage.thoughts_tokens ?? 0) : 0
    return Response.json({
      created: Math.floor(Date.now() / 1000),
      data: images.map(image => ({
        ...image,
        ...(texts.length ? { revised_prompt: texts.join("\n\n") } : {}),
      })),
      ...(usage ? {
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        },
      } : {}),
    })
  } catch (error) {
    return Response.json({
      error: {
        type: error.type ?? "upstream_error",
        code: error.code ?? "image_generation_failed",
        message: error.message,
        param: error.param ?? null,
      },
    }, { status: error.status ?? 502 })
  }
}

function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false
  let offset = 8
  let header
  let hasData = false
  let dataEnded = false
  let hasPalette = false
  const imageData = []
  let complete = false
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString("ascii", offset + 4, offset + 8)
    const end = offset + 12 + length
    if (end > bytes.length) return false
    const chunk = bytes.subarray(offset + 4, offset + 8 + length)
    if (crc32(chunk) !== bytes.readUInt32BE(offset + 8 + length)) return false
    if (!header) {
      if (type !== "IHDR" || length !== 13) return false
      header = bytes.subarray(offset + 8, offset + 8 + length)
      if (!header.readUInt32BE(0) || !header.readUInt32BE(4) || header[10] !== 0 || header[11] !== 0 || ![0, 1].includes(header[12])) return false
    }
    if (type === "IHDR" && offset !== 8) return false
    if (type === "PLTE") {
      if (hasData || length === 0 || length > 768 || length % 3 !== 0) return false
      hasPalette = true
    }
    if (type === "IDAT") {
      if (dataEnded) return false
      hasData = true
      imageData.push(bytes.subarray(offset + 8, offset + 8 + length))
    } else if (hasData) {
      dataEnded = true
    }
    if (type === "IEND") {
      if (length !== 0 || !header || !hasData || end !== bytes.length) return false
      complete = true
      break
    }
    offset = end
  }
  if (!complete) return false
  const colorType = header[9]
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[colorType]
  const bitDepth = header[8]
  if (!channels || !depths?.includes(bitDepth)) return false
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  const passes = header[12] === 0 ? [[0, 0, 1, 1]] : PNG_PASSES
  const rows = []
  let decodedSize = 0
  for (const [startX, startY, stepX, stepY] of passes) {
    const passWidth = width > startX ? Math.ceil((width - startX) / stepX) : 0
    const passHeight = height > startY ? Math.ceil((height - startY) / stepY) : 0
    if (!passWidth || !passHeight) continue
    const rowBytes = Math.ceil(passWidth * channels * bitDepth / 8)
    rows.push({ count: passHeight, rowBytes })
    decodedSize += passHeight * (rowBytes + 1)
    if (!Number.isSafeInteger(decodedSize) || decodedSize > 128 * 1024 * 1024) return false
  }
  if (colorType === 3 && !hasPalette) return false
  let decoded
  try {
    decoded = inflateSync(Buffer.concat(imageData), { maxOutputLength: decodedSize })
  } catch {
    return false
  }
  if (decoded.length !== decodedSize) return false
  let position = 0
  for (const row of rows) {
    for (let index = 0; index < row.count; index += 1) {
      if (decoded[position] > 4) return false
      position += row.rowBytes + 1
    }
  }
  return position === decoded.length
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
