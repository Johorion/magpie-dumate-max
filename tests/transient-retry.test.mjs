// tests/transient-retry.test.mjs —— 上游中转抖动的自愈：本账号退避重试 + 首字节超时 + 取消不重试
//
// 现场（2026-12-07）：
//   · 30+ 次 502，文案全是
//     `Post "http://tp.sdns.baidu.com/v1/chat/completions": 后端服务返回非2xx状态码.
//      Backend response status code[500]: backend error.`
//     插件原样透出 ⇒ 宿主换下一个账号 ⇒ 7 个账号打的是同一个中转 ⇒ 1.5 秒轮一遍，
//     用户看到「一直 502」。这类是秒级抖动，先在**本账号**退避重试把它吃掉。
//   · 40 次 499 `the agent canceled the request`（gpt-6-1-sol / gpt-6-2-astra 主回合）：
//     上游压着不答时插件无限等，最后由 agent 判死，宿主拿不到信号就不会换号。
//     ⇒ 加「响应头超时」，到点回 504。
//   · 另有 `503 DuMate 网关网络错误：ECONNRESET`：连接被掐断，重发一次通常就过。
//
// 全部离线 mock fetch，用小超时值，不依赖真实网络。

import test from "node:test"
import assert from "node:assert/strict"

import { createChatFetch } from "../src/chat.mjs"
import { scrubThinkSSE } from "../src/think-scrub.mjs"
import { GATEWAY_BASE } from "../src/context.mjs"

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const DEVICE = `1|windows.${"56".repeat(32)}`
const ACCT = "acct-retry"
const CREDS = { cookieHeader: "bce-sessionid=FAKE-RETRY", csrftoken: "csrf", bceAccountId: ACCT }

const tm = () => ({ async getBearer() { return "TOKEN" }, invalidate() {} })

const body = (extra = {}) =>
  JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream: true, ...extra })

/** 上游真实抖动文案（500 包在 502 里）。 */
const FLAKY_502 = () =>
  new Response(
    'Post "http://tp.sdns.baidu.com/v1/chat/completions": 后端服务返回非2xx状态码. Backend response status code[500]: backend error.',
    { status: 502, headers: { "content-type": "application/json" } },
  )

/** 同一包装，但内层是「这个模型没渠道」—— 模型级确定错误，不许重试。 */
const NO_CHANNEL_502 = () =>
  new Response(
    'Post "http://tp.sdns.baidu.com/v1/chat/completions": 后端服务返回非2xx状态码. Backend response status code[503]: backend error. ' +
      '{"error":{"code":"model_not_found","message":"No available channel for model gpt-6.1-sol under group OpenAI (distributor)","type":"new_api_error"}}',
    { status: 502, headers: { "content-type": "application/json" } },
  )

const okSse = () =>
  new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })

function queueUpstream(queue) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = queue.shift() ?? (() => okSse())
    if (next instanceof Error) throw next
    if (typeof next === "function") return next(url, init)
    return next
  }
  impl.calls = calls
  return impl
}

const FAST = { headTimeoutMs: 50, retryDelaysMs: [1, 2], sseIdleTimeoutMs: 0 }

// ── ① 抖动重试 ───────────────────────────────────────────────────────

test("502 中转抖动：本账号退避重试，打完配额才交回宿主（原样 502，不改语义）", async () => {
  const f = queueUpstream([FLAKY_502(), FLAKY_502(), FLAKY_502()])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 502, "重试仍失败 ⇒ 保持 502，让宿主换号")
  assert.equal(f.calls.length, 3, `应打 1+2 次，实际 ${f.calls.length}`)
  assert.match(await res.text(), /后端服务返回非2xx状态码/, "上游原文不许丢（R7）")
})

test("502 后恢复：第二次就成功，用户拿到 200 而不是看见 502", async () => {
  const f = queueUpstream([FLAKY_502(), okSse()])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 200)
  assert.equal(f.calls.length, 2)
})

test("「No available channel for model X」不重试：模型级确定错误，落 404 只搁置该模型", async () => {
  const f = queueUpstream([NO_CHANNEL_502(), okSse()])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(f.calls.length, 1, "白等两秒没有意义，不许重试")
  assert.equal(res.status, 404, `应改判 404，实际 ${res.status}`)
  assert.equal(res.headers.get("x-magpie-vendor-status"), "502", "原始状态要留痕")
})

test("连接被掐断（ECONNRESET）重发一次；重试成功就不该把 503 抛给用户", async () => {
  const f = queueUpstream([Object.assign(new Error("socket connection was closed unexpectedly: ECONNRESET"), { code: "ECONNRESET" }), okSse()])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 200)
  assert.equal(f.calls.length, 2)
})

test("ECONNRESET 一直失败：回 503 upstream_unavailable，文案说清是网络层", async () => {
  const f = queueUpstream([new Error("ECONNRESET"), new Error("ECONNRESET"), new Error("ECONNRESET")])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 503)
  assert.equal(f.calls.length, 3)
  assert.match((await res.json()).error.message, /网关网络错误/)
})

// ── ② 首字节超时（治 499） ───────────────────────────────────────────

test("上游压着不答：到点主动断开并回 504，而不是让 agent 干等到自己取消", async () => {
  const calls = []
  const f = async (url, init) => {
    calls.push({ url, init })
    // 模拟「连接建立但永远不给响应头」：只在 signal 中止时 reject
    return new Promise((_, reject) => {
      const s = init?.signal
      if (!s) return
      if (s.aborted) return reject(s.reason)
      s.addEventListener("abort", () => reject(s.reason), { once: true })
    })
  }
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, headTimeoutMs: 30, retryDelaysMs: [1], sseIdleTimeoutMs: 0 })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 504, `应回 504 交给宿主换号，实际 ${res.status}`)
  assert.equal(calls.length, 1, "首字节超时不重试（重试就是再等一轮）")
  const j = await res.json()
  assert.equal(j.error.code, "upstream_timeout")
  assert.match(j.error.message, /没有返回响应头/, "错误要能看出是超时（R7）")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "不许把超时当成登录失效")
})

test("响应头按时到达后，长流不会被首字节超时误杀", async () => {
  const f = async () => {
    await new Promise((r) => setTimeout(r, 10))
    return okSse()
  }
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, headTimeoutMs: 60, retryDelaysMs: [], sseIdleTimeoutMs: 0 })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 200)
})

// ── ③ 取消与不该重试的分支 ───────────────────────────────────────────

test("agent 已取消这一轮：不再重试，直接把错误交回去", async () => {
  const ac = new AbortController()
  ac.abort(new Error("agent canceled"))
  const f = async (url, init) => {
    const s = init.signal
    throw new Error(String(s.reason?.message ?? s.reason))
  }
  f.calls = []
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body(), signal: ac.signal })
  assert.ok([503, 504].includes(res.status), `取消不该重试，实际 ${res.status}`)
})

test("429 不在重试范围：只打一次，冷却时长照旧透传", async () => {
  const f = queueUpstream([
    new Response('{"error":{"code":"user_rate_limit_exceeded","message":"user_rate_limit_exceeded. 用户级限流"}}', {
      status: 429,
      headers: { "content-type": "application/json", "guard-retry-after-ms": "60000" },
    }),
    okSse(),
  ])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const res = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
  assert.equal(f.calls.length, 1, "限流重试只会撞得更狠")
})

test("200 流仍然零消费直通（坑 8 契约不因重试逻辑改变）", async () => {
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close() } })
  const res = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const f = queueUpstream([res])
  const chat = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f, ...FAST })
  const out = await chat(CHAT_URL, { method: "POST", body: body() })
  assert.equal(out, res, "必须原样返回同一个 Response")
  assert.equal(out.body?.locked, false, "插件不许把流读走")
})

// ── ④ 流中途静默（门控模型那条路） ──────────────────────────────────

test("流开起来后长时间没数据：看门狗结束流，而不是让 agent 干等到取消", async () => {
  const upstream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'))
      // 之后永远不再发（模拟上游挂住）
    },
  })
  const out = scrubThinkSSE(upstream, { idleTimeoutMs: 30 })
  const rd = out.getReader()
  const first = await rd.read()
  assert.equal(first.done, false, "已有数据要照常交付")
  await assert.rejects(() => rd.read(), /没有新数据|卡死/, "静默到点必须给出明确失败")
})

test("不设 idleTimeoutMs 时保持老行为：不吞正常结束的流", async () => {
  const upstream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"好"}}]}\n\n'))
      c.close()
    },
  })
  const out = scrubThinkSSE(upstream)
  const rd = out.getReader()
  let text = ""
  for (;;) {
    const { done, value } = await rd.read()
    if (done) break
    text += new TextDecoder().decode(value)
  }
  assert.match(text, /好/)
})
