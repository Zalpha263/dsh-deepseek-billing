// dsh-deepseek-billing — 宿主纯函数测试（零依赖，node:test）
//
// 覆盖计费正确性最核心、又不需要宿主 ctx 的部分：
//   · tokenUsage 投影语义：assistant/attempt、assistant/message、llm/retry-started、
//     cacheWriteTokens 按未命中价计费；
//   · 会话日志增量读取：session.seq + eventAt 优先，snapshotEvents 兜底；
//   · 持久化读取回退：readSession 抛错 → sessionPersistence.open(id,'read')；
//   · 子代理树：migration-required 跳过并上报、防环；
//   · 有界账户表与并发上限。
//
// 运行：node test/host.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildSample,
  createAccountCache,
  createSessionReader,
  foldEvent,
  mapLimit,
  mergeAccount,
  newAccount,
  newAggregate,
  persistedChildIndex,
  readPersistedEvents,
  scanSession,
  tokenBuckets
} from '../lib/usage-fold.js'

/** 2026-09-18 是周五；10:00（北京）在高峰窗内。 */
const T_PEAK = Date.parse('2026-09-18T10:00:00+08:00')

/* 固定价（元 / 每 1M tokens）：命中 2、未命中 10、输出 100。
   priceFor 的注入接口与宿主一致：(model, phase, time) → priceRow 结果。 */
const PRICES = { hit: 2, miss: 10, out: 100 }
function priceFor(model) {
  if (model === null) return { kind: 'unknown', reason: 'no-model' }
  return { kind: 'priced', hit: PRICES.hit, miss: PRICES.miss, out: PRICES.out }
}

function approx(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-12, 'expected ' + expected + ', got ' + actual)
}
function header(model = 'deepseek-flash', provider = 'deepseek-official') {
  return { type: 'request/header', time: T_PEAK, data: { header: { config: { model, provider } } } }
}
function attempt(turn, step, usage) {
  return {
    type: 'assistant/attempt',
    time: T_PEAK,
    data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'text', text: '…' } }, { type: 'chunk', chunk: { type: 'usage', usage } }] }
  }
}
function message(turn, step, usage, stream) {
  const data = { turn, step }
  if (usage !== undefined) data.usage = usage
  if (stream !== undefined) data.stream = stream
  return { type: 'assistant/message', time: T_PEAK, data }
}
function retry(turn, step) {
  return { type: 'llm/retry-started', time: T_PEAK, data: { turn, step } }
}

test('token 桶：inputTokens 是未命中输入，cache* 缺失按 0', () => {
  assert.deepEqual(tokenBuckets({ inputTokens: 10, outputTokens: 2 }), {
    inMiss: 10, inHit: 0, inWrite: 0, out: 2, reasoning: 0
  })
  assert.deepEqual(tokenBuckets({ inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 2, reasoningTokens: 1 }), {
    inMiss: 10, inHit: 5, inWrite: 3, out: 2, reasoning: 1
  })
  assert.deepEqual(tokenBuckets(null), { inMiss: 0, inHit: 0, inWrite: 0, out: 0, reasoning: 0 })
})

test('cacheWriteTokens 按未命中价计费，并单列成桶', () => {
  const sample = buildSample('deepseek-flash', T_PEAK, {
    inputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 10, reasoningTokens: 4
  }, 'deepseek-official', priceFor)
  assert.equal(sample.priced, true)
  assert.deepEqual(sample.tokens, { inMiss: 100, inHit: 200, inWrite: 50, out: 10, reasoning: 4 })
  approx(sample.cost.hit, 200 / 1e6 * 2)
  approx(sample.cost.miss, (100 + 50) / 1e6 * 10) // 未命中 + 缓存写入共用 miss 价
  approx(sample.cost.out, 10 / 1e6 * 100)
  approx(sample.cost.total, sample.cost.hit + sample.cost.miss + sample.cost.out)
})

test('assistant/attempt（无 message）也计入，attempt+message 同一步只计一次', () => {
  const acc = newAccount()
  foldEvent(acc, header(), priceFor)
  foldEvent(acc, attempt(1, 1, { inputTokens: 100, outputTokens: 10 }), priceFor)
  assert.equal(acc.tokens.inMiss, 100)
  assert.equal(acc.calls.priced, 1)
  /* 同 (turn,step) 的 message 替换 attempt 样本，而不是叠加。 */
  foldEvent(acc, message(1, 1, { inputTokens: 200, outputTokens: 20 }), priceFor)
  assert.equal(acc.tokens.inMiss, 200)
  assert.equal(acc.tokens.out, 20)
  assert.equal(acc.calls.priced, 1)
})

test('assistant/message：data.usage 优先，其次 stream 里最后一个 usage chunk', () => {
  const acc = newAccount()
  foldEvent(acc, header(), priceFor)
  foldEvent(acc, message(1, 1, undefined, [
    { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 11, outputTokens: 1 } } },
    { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 22, outputTokens: 2 } } }
  ]), priceFor)
  assert.equal(acc.tokens.inMiss, 22)
  /* data.usage 存在时不再看 stream。 */
  foldEvent(acc, message(1, 2, { inputTokens: 7, outputTokens: 3 }, [
    { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 999, outputTokens: 999 } } }
  ]), priceFor)
  assert.equal(acc.tokens.inMiss, 22 + 7)
})

test('llm/retry-started 只清最后一个替换槽：重试的两次 attempt 都计', () => {
  const acc = newAccount()
  foldEvent(acc, header(), priceFor)
  foldEvent(acc, attempt(1, 1, { inputTokens: 100, outputTokens: 10 }), priceFor)
  foldEvent(acc, retry(1, 1), priceFor)
  foldEvent(acc, attempt(1, 1, { inputTokens: 50, outputTokens: 5 }), priceFor)
  /* 重试是另一次真实计费尝试（官方 tokenUsage 语义）：总量 = 两次之和。 */
  assert.equal(acc.tokens.inMiss, 150)
  assert.equal(acc.tokens.out, 15)
  assert.equal(acc.calls.priced, 2)
})

test('llm/retry-started 不清更早的槽（只对最后一条结算生效）', () => {
  const acc = newAccount()
  foldEvent(acc, header(), priceFor)
  foldEvent(acc, attempt(1, 1, { inputTokens: 100 }), priceFor)
  foldEvent(acc, attempt(1, 2, { inputTokens: 40 }), priceFor)
  foldEvent(acc, retry(1, 1), priceFor) // lastKey 是 1:2，不匹配 → 不清
  assert.equal(acc.tokens.inMiss, 140)
  /* 稍后到来的 message 仍按替换语义冲抵 1:1 的旧样本。 */
  foldEvent(acc, message(1, 1, { inputTokens: 5 }), priceFor)
  assert.equal(acc.tokens.inMiss, 45)
})

test('assistant/chunk 不再参与折叠（该事件类型在 0.2.x 不存在）', () => {
  const acc = newAccount()
  foldEvent(acc, header(), priceFor)
  foldEvent(acc, {
    type: 'assistant/chunk',
    time: T_PEAK,
    data: { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 999 } } }
  }, priceFor)
  assert.equal(acc.tokens.inMiss, 0)
  assert.equal(acc.calls.priced, 0)
})

test('渠道闸门：非官方 provider 不计价、provider 未知单独记账', () => {
  const acc = newAccount()
  foldEvent(acc, header('deepseek-flash', 'my-proxy'), priceFor)
  foldEvent(acc, message(1, 1, { inputTokens: 10 }), priceFor)
  assert.equal(acc.tokens.inMiss, 10) // token 仍计入明细
  assert.equal(acc.calls.nonOfficial, 1)
  assert.equal(acc.calls.priced, 0)
  assert.equal(acc.nonOfficialModels.get('deepseek-flash'), 1)
})

test('scanSession 优先 seq + eventAt（不物化快照），按游标增量', () => {
  const events = [header(), attempt(1, 1, { inputTokens: 10, outputTokens: 1 })]
  const calls = { snapshot: 0, eventAt: 0 }
  const session = {
    seq: events.length,
    eventAt(seq) { calls.eventAt += 1; return events[seq] },
    snapshotEvents() { calls.snapshot += 1; return events }
  }
  const acc = newAccount()
  assert.equal(scanSession(session, acc, priceFor), 'seq')
  assert.equal(acc.tokens.inMiss, 10)
  assert.equal(calls.snapshot, 0, '有 eventAt 时不得调用 snapshotEvents')
  const before = calls.eventAt
  scanSession(session, acc, priceFor)
  assert.equal(calls.eventAt, before, '没有新事件时不应重复读取')
  events.push(attempt(1, 2, { inputTokens: 5 }))
  session.seq = events.length
  scanSession(session, acc, priceFor)
  assert.equal(acc.tokens.inMiss, 15)
  assert.equal(calls.eventAt, before + 1, '只读取新增的那条事件')
})

test('scanSession：没有 seq/eventAt 时退回 snapshotEvents（0.2.0-rc.2 兼容）', () => {
  const events = [header(), attempt(1, 1, { inputTokens: 7 })]
  const session = { snapshotEvents: () => events }
  const acc = newAccount()
  assert.equal(scanSession(session, acc, priceFor), 'snapshot')
  assert.equal(acc.tokens.inMiss, 7)
  assert.equal(createSessionReader({}), null)
})

test('readPersistedEvents：readSession 抛错时回退 persistence.open', async () => {
  const events = [attempt(1, 1, { inputTokens: 3 })]
  const calls = { open: 0, read: 0, close: 0 }
  const services = {
    query: { readSession: async () => { throw new Error('migration-required') } },
    persistence: {
      open: async (id, mode) => {
        calls.open += 1
        assert.equal(mode, 'read')
        return {
          read: async (offset) => { calls.read += 1; assert.equal(offset, 0); return { eventState: 'ok', events } },
          close: async () => { calls.close += 1 }
        }
      }
    }
  }
  assert.equal(await readPersistedEvents(services, 'child'), events)
  assert.deepEqual(calls, { open: 1, read: 1, close: 1 })
})

test('readPersistedEvents：优先 readSession；两者都不可用返回 null', async () => {
  const events = [{ type: 'request/context' }]
  const services = {
    query: { readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events }) },
    persistence: { open: async () => { throw new Error('should not be called') } }
  }
  assert.equal(await readPersistedEvents(services, 'x'), events)
  assert.equal(await readPersistedEvents({}, 'x'), null)
})

test('持久化子代理树：migration-required 跳过并上报，子树仍继续遍历且防环', () => {
  const entries = [
    { header: { id: 'root' }, revision: 1 },
    { header: { id: 'a', parentSession: 'root' }, revision: 2 },
    { header: { id: 'b', parentSession: 'a' }, revision: 3 },
    { header: { id: 'old', parentSession: 'root' }, formatStatus: 'migration-required', revision: 4 },
    { header: { id: 'old-child', parentSession: 'old' }, revision: 5 },
    { header: { id: 'cycle', parentSession: 'cycle' }, revision: 6 }
  ]
  const index = persistedChildIndex(entries, 'root')
  assert.deepEqual(index.children, ['a', 'b', 'old-child'])
  assert.deepEqual(index.skipped, [{ sessionId: 'old', reason: 'migration-required' }])
})

test('mapLimit：保持结果顺序并限制并发', async () => {
  let active = 0
  let peak = 0
  const result = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (value) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
    return value * 2
  })
  assert.deepEqual(result, [2, 4, 6, 8, 10, 12])
  assert.equal(peak, 2)
})

test('账户表有上限且按 LRU 淘汰', () => {
  const cache = createAccountCache(2)
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1) // 刷新 a 的最近使用顺序
  cache.set('c', 3)
  assert.equal(cache.get('b'), undefined, '最久未用的 b 被淘汰')
  assert.equal(cache.size, 2)
  cache.clear()
  assert.equal(cache.size, 0)
})

test('mergeAccount：子代理 token 计入 children，主会话计入 main', () => {
  const acc = newAccount()
  acc.tokens.inMiss = 1
  acc.tokens.inHit = 2
  acc.tokens.inWrite = 3
  acc.tokens.out = 4
  acc.tokens.reasoning = 5
  acc.cost.peak = 1.5
  acc.calls.priced = 1
  const out = newAggregate()
  mergeAccount(out, acc, 'child', true)
  assert.equal(out.tokens.inWrite, 3)
  assert.equal(out.childTokens.inWrite, 3)
  assert.equal(out.mainTokens.inWrite, 0)
  assert.equal(out.cost.peak, 1.5)
  assert.equal(out.sessions.length, 1)
  assert.equal(out.calls.priced, 1)
})

test('未定价的官方模型：token 计入但不计价，并带出理由', () => {
  const acc = newAccount()
  foldEvent(acc, header(), priceFor)
  const unpriced = (model) => ({ kind: 'recognized', reason: 'no-base-price', hit: 0, miss: 0, out: 0 })
  foldEvent(acc, message(1, 1, { inputTokens: 9 }), unpriced)
  assert.equal(acc.tokens.inMiss, 9)
  assert.equal(acc.calls.recognized, 1)
  assert.equal(acc.recognizedModels.get('deepseek-flash').reason, 'no-base-price')
})
