// dsh-deepseek-billing — 纯折叠与日志读取（宿主半区专有，客户端不 import）
//
// 本文件只放不依赖 ctx 的函数，因此可以脱离宿主单测（test/host.test.mjs）：
//   · token 用量 → 计费样本 → 账户累加（foldEvent / buildSample / applySample）
//   · 会话日志的增量读取（session.seq + session.eventAt，snapshotEvents 兜底）
//   · 持久化子会话树（list() 快照 → 后代 id；migration-required 跳过并上报）
//
// 价格由调用方以 priceFor(model, phase, time) 注入：本模块不持有覆盖表，
// 也不读时钟 —— 事件时刻完全来自事件自身（改价不追溯，见 pricing.js）。
//
// token 口径对齐官方 tokenUsage 投影（dsh-token-meter/lib/types/usage-projection.js）：
//   inMiss = usage.inputTokens（**未命中**输入）
//   inHit  = usage.cacheReadTokens ?? 0
//   inWrite= usage.cacheWriteTokens ?? 0（**按未命中价计费**，单列以便面板展示）
//   out    = usage.outputTokens
//   reasoning = usage.reasoningTokens ?? 0（只展示，不单独计价：已含在输出里）

import { classifyAt, providerGate } from './pricing.js'

const M = 1000000

/** 计数型 token 桶：总消耗 = 命中 + 未命中 + 缓存写入 + 输出。 */
export function zeroTokens() {
  return { inMiss: 0, inHit: 0, inWrite: 0, out: 0, reasoning: 0 }
}

/** 一个会话的折叠账户。byStep 保存每个 (turn,step) 的最新样本，用于替换冲抵。 */
export function newAccount() {
  return {
    byStep: new Map(),
    /* 最近一次被计费的 (turn,step) 槽键。只有它会被 llm/retry-started 清空 ——
       官方投影只清「最后一个替换槽」，更早的槽已经结算成另一次尝试。 */
    lastKey: null,
    context: null,
    /* request/header.config 的最近模型与 provider：多模型/多 provider 会话以最近
       一条请求头为准；request/context 每会话仅 1 条，只作兜底。 */
    headerModel: null,
    headerProvider: null,
    tokens: zeroTokens(),
    calls: { priced: 0, unpriced: 0, nonDeep: 0, recognized: 0, nonOfficial: 0, providerUnknown: 0 },
    /* 只有「需要点名」的两类保留模型明细：缺价的（价格配置里要补）
       与走非官方渠道的（钱没算进来）。其余计数即可，不再逐模型记账。 */
    recognizedModels: new Map(), // model -> { count, reason }
    nonOfficialModels: new Map(),
    cost: { peak: 0, valley: 0 },
    /* 增量折叠游标：每次 scanSession 只折 cursor 之后的新事件。
       foldEvent 对 (turn,step) 采用「旧样本冲抵 + 新样本替换」（byStep），
       request/context 重折只重设上下文——同一事件重折幂等，故重叠折叠安全。 */
    cursor: 0
  }
}

export function modelOf(acc) {
  return acc.headerModel || (acc.context ? acc.context.model : null)
}

export function providerOf(acc) {
  return acc.headerProvider || (acc.context ? acc.context.provider : null)
}

/** 官方四桶（另加 reasoning 供面板展示）。缺失的 cache* 字段按 0 处理。 */
export function tokenBuckets(usage) {
  const t = usage || {}
  return {
    inMiss: Number(t.inputTokens) || 0,
    inHit: Number(t.cacheReadTokens) || 0,
    inWrite: Number(t.cacheWriteTokens) || 0,
    out: Number(t.outputTokens) || 0,
    reasoning: Number(t.reasoningTokens) || 0
  }
}

/** 生成一条计费样本。priceFor 由宿主注入（见文件头）。 */
export function buildSample(model, time, usage, provider, priceFor) {
  const tokens = tokenBuckets(usage)
  const phase = classifyAt(time)
  /* 官方渠道闸门：provider 未知或非官方一律不计价，分别计入
     providerUnknown / nonOfficial，面板单独交代——绝不静默按 0 也不误算。 */
  const gate = providerGate(provider)
  const official = gate === 'official'
  let price = null
  if (gate === 'unknown') price = { kind: 'gated', reason: 'provider-unknown' }
  else if (!official) price = { kind: 'gated', reason: 'non-official' }
  else if (model === null) price = { kind: 'unknown', reason: 'no-model' }
  else price = priceFor(model, phase, time)
  const priced = official && phase !== 'unpriced' && price.kind === 'priced'
  const hitC = priced ? tokens.inHit / M * price.hit : 0
  /* cacheWrite 没有独立官方价：官方价表只有「未命中输入」一档，缓存写入按它计。 */
  const missC = priced ? (tokens.inMiss + tokens.inWrite) / M * price.miss : 0
  const outC = priced ? tokens.out / M * price.out : 0
  let kind
  if (gate === 'unknown') kind = 'providerUnknown'
  else if (!official) kind = 'nonOfficial'
  else if (phase === 'unpriced') kind = 'pre'
  else if (priced) kind = 'priced'
  else if (price.kind === 'unknown') kind = 'nonDeep'
  else kind = 'recognized'
  return {
    time, model, provider, phase, priced,
    reason: price.reason || null,
    tokens,
    cost: { hit: hitC, miss: missC, out: outC, total: hitC + missC + outC },
    kind
  }
}

export function applySample(acc, s, sign) {
  const k = sign
  acc.tokens.inMiss += k * s.tokens.inMiss
  acc.tokens.inHit += k * s.tokens.inHit
  acc.tokens.inWrite += k * s.tokens.inWrite
  acc.tokens.out += k * s.tokens.out
  acc.tokens.reasoning += k * s.tokens.reasoning
  const keyOf = (model) => (model === null || model === undefined ? '(no model)' : String(model))
  if (s.kind === 'priced') {
    acc.calls.priced += k
    acc.cost[s.phase] += k * s.cost.total
  } else if (s.kind === 'recognized') {
    /* 官方模型但算不出价：单独记账并把理由带出去，面板据此点名。 */
    acc.calls.recognized += k
    const key = keyOf(s.model)
    const prev = acc.recognizedModels.get(key)
    acc.recognizedModels.set(key, { count: (prev ? prev.count : 0) + k, reason: s.reason || (prev && prev.reason) || 'no-base-price' })
  } else if (s.kind === 'nonOfficial') {
    /* 外部接入的 provider：不计价，但要让你看见「这个会话有多少钱没算进来」。 */
    acc.calls.nonOfficial += k
    const key = keyOf(s.model)
    acc.nonOfficialModels.set(key, (acc.nonOfficialModels.get(key) || 0) + k)
  } else if (s.kind === 'providerUnknown') {
    acc.calls.providerUnknown += k
  } else if (s.kind === 'nonDeep') {
    acc.calls.nonDeep += k
  } else {
    acc.calls.unpriced += k
  }
}

/** (turn,step) 槽键；缺任一字段返回 null（该事件不参与替换语义）。 */
function stepKey(turn, step) {
  if (turn === undefined || turn === null || step === undefined || step === null) return null
  return String(turn) + ':' + String(step)
}

/** 从 compact stream 末尾取最后一个 usage chunk 的 usage。
 *  0.2.x 的持久化形态是 `{ type: 'chunk', chunk: { type: 'usage', usage } }`；
 *  同时容忍裸 chunk（旧日志/测试桩），两种都按「最后一个命中」取值。 */
function lastUsageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const record = stream[i]
    if (!record || typeof record !== 'object') continue
    if (record.type === 'chunk' && record.chunk && record.chunk.type === 'usage' && record.chunk.usage) return record.chunk.usage
    if (record.type === 'usage' && record.usage) return record.usage
  }
  return undefined
}

/** 一条 assistant 结算事件报告的上报用量（官方 usageOf 的同语义实现）：
 *   · assistant/message：data.usage 优先，否则从 data.stream 末尾取 usage chunk；
 *   · assistant/attempt：只有 data.stream（失败/取消/重试的尝试没有 message 用量字段）。 */
export function usageOf(event) {
  if (!event || typeof event.type !== 'string') return undefined
  const data = event.data || {}
  if (event.type === 'assistant/message') {
    if (data.usage !== undefined && data.usage !== null) return data.usage
    return lastUsageChunk(data.stream)
  }
  if (event.type === 'assistant/attempt') return lastUsageChunk(data.stream)
  return undefined
}

/** 折叠一个事件。assistant/message 与 assistant/attempt 都参与：
 *  同一 (turn,step) 的后一条样本冲抵前一条，避免 attempt + message 重复计费；
 *  llm/retry-started 只清掉「最后一个」替换槽且**不冲抵总量**——重试是另一次
 *  真实计费尝试，两次都要计（与官方 tokenUsage 投影逐行一致）。 */
export function foldEvent(acc, event, priceFor) {
  if (!event || typeof event.type !== 'string') return
  if (event.type === 'request/context') {
    const d = event.data || {}
    acc.context = { provider: d.provider, model: d.model }
    return
  }
  if (event.type === 'request/header') {
    /* 每条请求一条 request/header；header.config 是 LlmCallConfig，含 provider 与
       model（0.2.0-rc.2 实测类型：provider 为必填字段）。 */
    const cfg = event.data && event.data.header && event.data.header.config
    if (cfg && typeof cfg.model === 'string') acc.headerModel = cfg.model
    if (cfg && typeof cfg.provider === 'string') acc.headerProvider = cfg.provider
    return
  }
  if (event.type === 'llm/retry-started') {
    const d = event.data || {}
    const key = stepKey(d.turn, d.step)
    if (key !== null && acc.lastKey === key) {
      acc.byStep.delete(key)
      acc.lastKey = null
    }
    return
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return
  const data = event.data || {}
  const usage = usageOf(event)
  const key = stepKey(data.turn, data.step)
  if (usage === undefined || key === null) return
  const sample = buildSample(modelOf(acc), event.time, usage, providerOf(acc), priceFor)
  const previous = acc.byStep.get(key)
  if (previous !== undefined) applySample(acc, previous, -1)
  acc.byStep.set(key, sample)
  applySample(acc, sample, 1)
  acc.lastKey = key
}

/** 有上限的账户表：get 会刷新 LRU 顺序，set 超出上限时淘汰最久未用的会话。
 *  长进程 + 多会话/多子代理时，账户里是每个 (turn,step) 的全量样本，必须有界。 */
export function createAccountCache(limit) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : Infinity
  const map = new Map()
  return {
    get(id) {
      const value = map.get(id)
      if (value !== undefined) {
        map.delete(id)
        map.set(id, value)
      }
      return value
    },
    peek(id) { return map.get(id) },
    set(id, value) {
      if (map.has(id)) map.delete(id)
      map.set(id, value)
      while (map.size > max) map.delete(map.keys().next().value)
    },
    delete(id) { map.delete(id) },
    clear() { map.clear() },
    get size() { return map.size }
  }
}

/** 会话日志读取器：优先 `session.seq` + `session.eventAt(seq)`（0.2.1 的增量 seam），
 *  拿不到时退回 `snapshotEvents()`（0.2.0-rc.2 兼容；它每次物化整段日志，只作兜底）。
 *  返回 null 表示该会话没有可用的同步读取面。 */
export function createSessionReader(session) {
  if (!session) return null
  if (
    typeof session.eventAt === 'function' &&
    typeof session.seq === 'number' &&
    Number.isInteger(session.seq) &&
    session.seq >= 0
  ) {
    return {
      length: session.seq,
      at: (seq) => session.eventAt(seq),
      mode: 'seq'
    }
  }
  if (typeof session.snapshotEvents === 'function') {
    let events = null
    try { events = session.snapshotEvents() } catch (err) { return null }
    if (!Array.isArray(events)) return null
    return {
      length: events.length,
      at: (seq) => events[seq],
      mode: 'snapshot'
    }
  }
  return null
}

/** 增量折叠到日志尾部。eventAt 是 O(1)；snapshotEvents 兜底时整段物化一次。
 *  账户由调用方传入（本模块不持有全局账户表）。返回实际使用的读取模式，便于诊断。 */
export function scanSession(session, account, priceFor) {
  if (!session || !account) return null
  const reader = createSessionReader(session)
  if (reader === null) return null
  for (let seq = account.cursor; seq < reader.length; seq += 1) {
    const event = reader.at(seq)
    if (event) foldEvent(account, event, priceFor)
  }
  account.cursor = reader.length
  return reader.mode
}

/** 读取一个持久化会话的完整事件日志（ctx-free：服务由调用方取出后传入）。
 *  优先 sessionQuery.readSession(id)（live-preferred）；它抛错（0.2.1 对
 *  migration-required/不可读会话会拒绝）或返回形状异常时回退
 *  sessionPersistence.open(id,'read')。
 *  返回 null 表示没有任何可用的读取途径（调用方据此降级，而不是静默当 0）。 */
export async function readPersistedEvents(services, id) {
  const query = services && services.query
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(id)
      if (snapshot && Array.isArray(snapshot.events)) return snapshot.events
    } catch (err) {
      /* 继续尝试持久化句柄：两条读取路径互相兜底。 */
    }
  }
  const persistence = services && services.persistence
  if (!persistence || typeof persistence.open !== 'function') return null
  const handle = await persistence.open(id, 'read')
  try {
    const result = await handle.read(0)
    return (result && result.events) || []
  } finally {
    try { await handle.close() } catch (err) { /* close is best-effort */ }
  }
}

/** 从 sessionPersistence.list() 快照构建 rootId 的全部后代 id（含已结束的子代理）。
 *  纯 BFS、防环；`formatStatus === 'migration-required'` 的条目跳过计费并在
 *  skipped 里上报原因（其子树仍继续遍历：父日志不可读不代表子日志不可读）。
 *  兼容 0.2.0 的 `{header, revision}` 与 0.2.1 的 `{header, formatStatus, ...}`。 */
export function persistedChildIndex(entries, rootId) {
  const byParent = new Map()
  const status = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const header = entry && entry.header !== undefined ? entry.header : entry
    const id = header && header.id !== undefined ? String(header.id) : null
    const parent = header && header.parentSession !== undefined && header.parentSession !== null
      ? String(header.parentSession)
      : null
    if (id === null || parent === null) continue
    let list = byParent.get(parent)
    if (list === undefined) { list = []; byParent.set(parent, list) }
    list.push(id)
    if (entry && typeof entry.formatStatus === 'string') status.set(id, entry.formatStatus)
  }
  const children = []
  const skipped = []
  const seen = new Set([String(rootId)])
  const queue = [String(rootId)]
  while (queue.length > 0) {
    const current = queue.shift()
    const direct = byParent.get(current)
    if (direct === undefined) continue
    for (const id of direct) {
      if (seen.has(id)) continue
      seen.add(id)
      queue.push(id)
      if (status.get(id) === 'migration-required') skipped.push({ sessionId: id, reason: 'migration-required' })
      else children.push(id)
    }
  }
  return { children, skipped }
}

/** 有并发上限的 map：保持结果顺序。子代理日志读取用固定上限，
 *  避免一次 summary 对几十个子代理同时打开文件句柄。 */
export async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : []
  const max = Number.isInteger(limit) && limit > 0 ? limit : 1
  const results = new Array(list.length)
  let next = 0
  const workers = []
  for (let i = 0; i < Math.min(max, list.length); i += 1) {
    workers.push((async () => {
      while (true) {
        const index = next
        next += 1
        if (index >= list.length) return
        results[index] = await fn(list[index], index)
      }
    })())
  }
  await Promise.all(workers)
  return results
}

/** 空汇总容器（token/cost/calls/明细表）。 */
export function newAggregate() {
  return {
    tokens: zeroTokens(),
    mainTokens: zeroTokens(),
    childTokens: zeroTokens(),
    calls: { priced: 0, unpriced: 0, nonDeep: 0, recognized: 0, nonOfficial: 0, providerUnknown: 0 },
    recognizedModels: new Map(),
    nonOfficialModels: new Map(),
    cost: { peak: 0, valley: 0 },
    sessions: []
  }
}

/**
 * 把一份账户并入汇总。isChild 决定 token 计入「主会话」还是「子代理总消耗」——
 * 面板明细卡要分别显示这两个数字，费用仍只给一个总数。
 */
export function mergeAccount(out, acc, id, isChild) {
  out.sessions.push(id)
  const tokenTarget = isChild ? out.childTokens : out.mainTokens
  for (const k of ['inMiss', 'inHit', 'inWrite', 'out', 'reasoning']) {
    out.tokens[k] += acc.tokens[k]
    tokenTarget[k] += acc.tokens[k]
  }
  out.calls.priced += acc.calls.priced
  out.calls.unpriced += acc.calls.unpriced
  out.calls.nonDeep += acc.calls.nonDeep
  out.calls.recognized += acc.calls.recognized
  out.calls.nonOfficial += acc.calls.nonOfficial
  out.calls.providerUnknown += acc.calls.providerUnknown
  for (const [model, rec] of acc.recognizedModels) {
    const prev = out.recognizedModels.get(model)
    out.recognizedModels.set(model, {
      count: (prev ? prev.count : 0) + rec.count,
      reason: prev !== undefined && prev.reason !== undefined ? prev.reason : rec.reason
    })
  }
  for (const [model, n] of acc.nonOfficialModels) {
    out.nonOfficialModels.set(model, (out.nonOfficialModels.get(model) || 0) + n)
  }
  out.cost.peak += acc.cost.peak
  out.cost.valley += acc.cost.valley
}
