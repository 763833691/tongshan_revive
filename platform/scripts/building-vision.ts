import type { IncomingMessage, ServerResponse } from "node:http"
import type { Plugin } from "vite"
import { z } from "zod"
import { buildingVisionResult } from "../src/lib/buildingVision"

const endpoint = "/api/building-vision"
const maxBody = 4 * 1024 * 1024
const input = z.object({
  image: z.string().max(maxBody - 256).regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/),
  labelCount: z.number().int().min(0).max(30),
})
const completion = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1),
})

const instructions = `你正在审核铜山古城倾斜摄影的建筑平面轮廓。图片是地图当前视角。青、绿、紫、黄线可能是平台的轮廓叠加，黄线表示选中。只根据可见证据，给出疑似多画、漏画、画偏或需补看其它视角的候选。注意屋檐投影、楼顶露台、地面平台、临时棚、树冠遮挡和相邻屋面。单个斜视不能判断墙脚时标待核，避免把选中状态当作错误。不要编造建筑编号、绝对坐标、门牌或不可见的建筑。用简体中文描述每个位置和证据，最多 8 条；没有可辨认候选时返回空列表。
仅返回 json，结构示例：
{"summary":"两处候选","suggestions":[{"action":"redraw","location":"示例中的编号7建筑","evidence":"原线跨过巷道","anchor":[470,540],"target":7,"ring":[[430,500],[520,500],[520,580],[430,580]]},{"action":"uncertain","location":"示例中的露台","evidence":"看不到其下方是否有房间","anchor":[730,330],"target":null,"ring":null}]}
坐标是截图坐标，每轴 0 到 1000，左上 [0,0]，右下 [1000,1000]。每条必须给 anchor，放在该对象内部，位置要落在图中，不要把整张图当对象。截图中深色底带白字的数字是现有轮廓标签。remove（多画）和 redraw（画偏）必须给可辨认的现有数字标签 target，无法唯一匹配就标 uncertain。add（漏画）必须是能辨清完整外缘的独立建筑，不能压在已有青色建筑轮廓上，不能把现有屋面的局部、屋顶露台、露天桌椅和庭院当作建筑。add 和 redraw 用 ring 给按边界顺序的 3 到 16 个折点，最后一点不用重复起点，anchor 须在轮廓内。只有看到连续、明确的建筑边界才画折点，沿外墙转角画齐整直线，避开树冠、巷道、屋面内部装饰和檐口锯齿。少报，证据不足时仅给 uncertain 位置点，已有建筑轮廓正确就跳过。remove、uncertain 的 ring 为 null。add 的 target 为 null。`

function send(res: ServerResponse, status: number, value: object) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > maxBody) return null
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
}

export function buildingVision(apiKey: string | undefined): Plugin {
  let busy = false
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"]
    if (!loopback.includes(req.socket.remoteAddress ?? "") ||
        !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? "") ||
        req.headers.origin !== `http://${req.headers.host}` ||
        req.headers["sec-fetch-site"] === "cross-site") {
      send(res, 403, { error: "识别接口仅供本机平台页面调用。" })
      return
    }
    if (req.method !== "POST" || !/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
      send(res, 405, { error: "识别接口需要 JSON POST 请求。" })
      return
    }
    if (!apiKey) {
      send(res, 503, { error: "本机未配置 DeepSeek API 密钥。" })
      return
    }
    if (busy) {
      send(res, 429, { error: "已有识别请求在运行，请稍后再试。" })
      return
    }

    busy = true
    const abort = new AbortController()
    const cancel = () => abort.abort()
    res.on("close", cancel)
    try {
      const body = await readBody(req).catch(() => undefined)
      if (body === null) {
        req.resume()
        send(res, 413, { error: "截图超过上传大小限制。" })
        return
      }
      const payload = input.safeParse(body)
      if (!payload.success) {
        send(res, 400, { error: "需要一张有效的 JPEG 截图。" })
        return
      }
      const upstream = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]),
        body: JSON.stringify({
          model: "deepseek-flash",
          thinking: { type: "disabled" },
          response_format: { type: "json_object" },
          max_tokens: 3200,
          messages: [
            { role: "system", content: instructions },
            { role: "user", content: [
              { type: "text", text: `审核这张街区视图，图中已有轮廓数字标签共 ${payload.data.labelCount} 个。按约定的 json 结构返回可画在图上的建议。` },
              { type: "image_url", image_url: { url: payload.data.image } },
            ] },
          ],
        }),
      })
      if (!upstream.ok) {
        void upstream.body?.cancel()
        const messages: Record<number, string> = {
          401: "DeepSeek 未接受本机密钥，请检查是否有效。",
          402: "DeepSeek 账户余额不足。",
          429: "DeepSeek 请求过于频繁，请稍后再试。",
        }
        send(res, 502, { error: messages[upstream.status] ?? `DeepSeek 返回 HTTP ${upstream.status}。` })
        return
      }
      const response = completion.safeParse(await upstream.json())
      const content = response.success ? response.data.choices[0].message.content : null
      const result = content?.trim()
        ? buildingVisionResult.safeParse(JSON.parse(content))
        : null
      if (!result?.success) {
        send(res, 502, { error: "DeepSeek 未返回可用的建筑识别结果，请重试。" })
        return
      }
      send(res, 200, result.data)
    } catch (error) {
      if (abort.signal.aborted) return
      const timeout = error instanceof Error && error.name === "TimeoutError"
      send(res, timeout ? 504 : 502, { error: timeout ? "DeepSeek 识别超时，请重试。" : "无法读取 DeepSeek 识别结果，请重试。" })
    } finally {
      res.off("close", cancel)
      busy = false
    }
  }

  return {
    name: "building-vision",
    configureServer(server) { server.middlewares.use(endpoint, handle) },
    configurePreviewServer(server) { server.middlewares.use(endpoint, handle) },
  }
}
