// dsh-deepseek-billing — Host 服务集成测试（零依赖，node:test）
//
// 用 module.registerHooks 把 @deepseek-ai/dsh-typert-protocol 换成测试桩，
// 只隔离 Typert 传输层；lib/index.js 里的服务逻辑（summary / setPrices /
// setPricingMode / loadClientState / saveClientState）仍按真实代码运行。
//
// 覆盖：live 会话增量折叠、attempt+message 去重、cacheWrite 计费、
// 持久化子代理树（migration-required 降级）、readSession 失败回退 open、
// Host state.json 往返、改价/改模式后的重折。
//
// 运行：node test/host-service.test.mjs

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const T = Date.parse('2026-09-18T10:00:00+08:00') // 周五 10:00（北京）= 高峰

const world = {
  sessions: [],
  entries: [],
  readers: Object.create(null), // id -> () => { events }（抛错模拟不可读）
  handles: Object.create(null)  // id -> { read(offset), close() }
}
const listeners = Object.create(null)
const opened = Object.create(null)

let service = null
let tempHome = null
let originalFetch = null
const disposers = []

function header(model = 'deepseek-flash', provider = 'deepseek-official') {
  return { type: 'request/header', time: T, data: { header: { config: { model, provider } } } }
}
function message(turn, step, usage) {
  return { type: 'assistant/message', time: T, data: { turn, step, usage } }
}

before(async () => {
  tempHome = await mkdtemp(join(tmpdir(), 'dsh-billing-host-'))
  process.env.DSH_HOME = tempHome
  originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline in tests') }

  const stub = pathToFileURL(join(here, 'fixtures', 'typert-stub.mjs')).href
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-typert-protocol') return { url: stub, shortCircuit: true }
      return nextResolve(specifier, context)
    }
  })

  const ctx = makeCtx()

  const module = await import('../lib/index.js')
  module.apply(ctx)
  service = ctx.__services[ctx.__services.length - 1]
  assert.ok(service, 'DeepseekBillingService 未实例化')
})

/** 每个 apply 一份独立 ctx（服务实例、effect 清理都挂在它上面）。 */
function makeCtx() {
  return {
    __services: [],
    get(name) {
      if (name === 'llm') {
        return {
          listProviders: () => [],
          listModels: async () => []
        }
      }
      if (name === 'sessions') return { list: () => world.sessions }
      if (name === 'sessionPersistence') {
        return {
          list: async () => world.entries,
          open: async (id) => {
            opened[id] = (opened[id] || 0) + 1
            const handle = world.handles[id]
            if (!handle) throw new Error('no persisted handle for ' + id)
            return handle
          }
        }
      }
      if (name === 'sessionQuery') {
        return {
          readSession: async (id) => {
            const reader = world.readers[id]
            if (!reader) throw new Error('no reader for ' + id)
            return reader()
          }
        }
      }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    on(name, callback) { listeners[name] = callback }
  }
}

after(async () => {
  for (const dispose of disposers) { try { dispose() } catch (err) {} }
  if (originalFetch === null) delete globalThis.fetch
  else globalThis.fetch = originalFetch
  delete process.env.DSH_HOME
  if (tempHome !== null) await rm(tempHome, { recursive: true, force: true })
})

test('summary(null)：空占位，不聚合「最近活动会话」', async () => {
  const r = await service.summary(null)
  assert.equal(r.empty, true)
  assert.equal(r.sessionId, null)
  assert.deepEqual(r.degraded, [])
  assert.equal(r.tokens.inMiss, 0)
  assert.equal(r.tokens.inWrite, 0)
  assert.equal(r.childCount, 0)
})

test('live 会话：attempt+message 去重、cacheWrite 按未命中价计、增量折叠', async () => {
  const events = [
    header(),
    {
      type: 'assistant/attempt',
      time: T,
      data: { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100, cacheWriteTokens: 50, outputTokens: 10 } } }] }
    },
    message(1, 1, { inputTokens: 100, cacheWriteTokens: 50, outputTokens: 10 })
  ]
  const session = { id: 'live-1', header: { id: 'live-1' }, seq: events.length, eventAt: (seq) => events[seq] }
  world.sessions = [session]
  /* 预置子代理条目：本轮 live 摘要不会匹配它们，但会建好 list() 缓存供下个用例复用。 */
  world.entries = [
    { header: { id: 'root2' }, revision: 1 },
    { header: { id: 'kid', parentSession: 'root2' }, revision: 2 },
    { header: { id: 'old', parentSession: 'root2' }, formatStatus: 'migration-required', revision: 3 }
  ]

  const r = await service.summary({ sessionId: 'live-1' })
  assert.equal(r.sessionId, 'live-1')
  assert.equal(r.tokens.inMiss, 100)
  assert.equal(r.tokens.inWrite, 50)
  assert.equal(r.tokens.out, 10)
  assert.equal(r.calls.priced, 1, 'attempt + message 同一步只计一次')
  /* 2026-09-18 的 Flash 高峰价：未命中 2、输出 8（闲时 1/4 的两倍）。 */
  assert.ok(Math.abs(r.cost.totalCny - ((150 / 1e6) * 2 + (10 / 1e6) * 8)) < 1e-12)
  assert.deepEqual(r.degraded, [])

  /* 追加一条新事件：只折增量，不重复计旧事件。 */
  events.push(message(1, 2, { inputTokens: 200, outputTokens: 5 }))
  session.seq = events.length
  const again = await service.summary({ sessionId: 'live-1' })
  assert.equal(again.tokens.inMiss, 300)
  assert.equal(again.tokens.out, 15)
  assert.equal(again.calls.priced, 2)
})

test('session/event 监听器与 scan 游标衔接：重试的两次尝试不重复计费', async () => {
  const events = [header(), message(1, 1, { inputTokens: 10 })]
  const session = { id: 'live-ev', header: { id: 'live-ev' }, seq: events.length, eventAt: (seq) => events[seq] }
  world.sessions = [session]
  const first = await service.summary({ sessionId: 'live-ev' })
  assert.equal(first.tokens.inMiss, 10, '首次 scan 建立游标')

  const emit = (event) => {
    events.push(event)
    session.seq = events.length
    listeners['session/event'](session, event)
  }
  const usage = (inputTokens) => ({
    type: 'assistant/attempt',
    time: T,
    data: { turn: 1, step: 2, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens } } }] }
  })
  emit(usage(100))
  emit({ type: 'llm/retry-started', time: T, data: { turn: 1, step: 2 } })
  emit(usage(50))
  const after = await service.summary({ sessionId: 'live-ev' })
  /* 10 + 100 + 50：重试的两次尝试都计，监听器与 scan 不重复折同一条事件。 */
  assert.equal(after.tokens.inMiss, 160)

  /* 重放同一条事件（监听器重复触发）不应再计。 */
  listeners['session/event'](session, events[events.length - 1])
  const again = await service.summary({ sessionId: 'live-ev' })
  assert.equal(again.tokens.inMiss, 160)
})

test('持久化树：子代理计入、migration-required 跳过并出现在 degraded', async () => {
  world.sessions = []
  world.entries = [
    { header: { id: 'root2' }, revision: 1 },
    { header: { id: 'kid', parentSession: 'root2' }, revision: 2 },
    { header: { id: 'old', parentSession: 'root2' }, formatStatus: 'migration-required', revision: 3 }
  ]
  world.readers.root2 = () => ({ events: [header(), message(1, 1, { inputTokens: 100 })] })
  world.readers.kid = () => ({ events: [header(), message(1, 1, { inputTokens: 40 })] })
  world.readers.old = () => { throw new Error('migration-required 的会话不应被读取') }

  const r = await service.summary({ sessionId: 'root2' })
  assert.equal(r.childCount, 1)
  assert.equal(r.tokens.inMiss, 140)
  assert.equal(r.degraded.length, 1)
  assert.equal(r.degraded[0].sessionId, 'old')
  assert.match(r.degraded[0].reason, /migration-required/)
})

test('readSession 抛错时回退 sessionPersistence.open 读取', async () => {
  world.sessions = []
  world.entries = [{ header: { id: 'broken' }, revision: 1 }]
  world.readers.broken = () => { throw new Error('readSession rejected') }
  world.handles.broken = {
    read: async () => ({ eventState: 'ok', events: [header(), message(1, 1, { inputTokens: 7 })] }),
    close: async () => {}
  }
  const r = await service.summary({ sessionId: 'broken' })
  assert.equal(r.tokens.inMiss, 7)
  assert.equal(opened.broken, 1, '应回退到 persistence.open(id, "read")')
})

test('Host state.json：saveClientState → loadClientState 往返，坏值拒绝', async () => {
  assert.deepEqual(await service.loadClientState(), { state: null })
  const state = { v: 2, mode: 'manual', prices: { flash: { valleyMissIn: 9 } }, rate: 7.5 }
  assert.deepEqual(await service.saveClientState(state), { ok: true })
  assert.deepEqual(await service.loadClientState(), { state })
  await assert.rejects(() => service.saveClientState(null), /plain object/)
})

test('Host 启动时从 state.json 恢复 mode / prices / rate', async () => {
  const state = {
    v: 2,
    mode: 'manual',
    prices: {
      flash: {
        valleyCacheHitIn: 0.5, valleyMissIn: 9, valleyOut: 36,
        peakCacheHitIn: 1, peakMissIn: 18, peakOut: 72
      }
    },
    rate: 8.1
  }
  await service.saveClientState(state)

  /* 重新 apply 一份模块实例：模拟宿主重启后从磁盘恢复。 */
  const ctx2 = makeCtx()
  const module2 = await import('../lib/index.js?restore=1')
  module2.apply(ctx2)
  const service2 = ctx2.__services[ctx2.__services.length - 1]
  assert.ok(service2)

  const events = [header(), message(1, 1, { inputTokens: 100, outputTokens: 10 })]
  world.sessions = [{ id: 'live-restore', header: { id: 'live-restore' }, seq: events.length, eventAt: (seq) => events[seq] }]
  const r = await service2.summary({ sessionId: 'live-restore' })
  assert.equal(r.meta.pricingMode, 'manual', '计价模式应从 state.json 恢复')
  assert.equal(r.meta.fxRate, 8.1, '汇率应从 state.json 恢复')
  /* 完整六值手动价（peak miss 18 / out 72）：100/1M×18 + 10/1M×72。 */
  assert.ok(Math.abs(r.cost.totalCny - (100 / 1e6 * 18 + 10 / 1e6 * 72)) < 1e-12)
})

test('改价后账户重折：同一会话的费用立即按新价计算', async () => {
  await service.setPrices({ reset: true })
  await service.setPricingMode({ mode: 'official' })
  const events = [header(), message(1, 1, { inputTokens: 100, outputTokens: 10 })]
  world.sessions = [{ id: 'live-2', header: { id: 'live-2' }, seq: events.length, eventAt: (seq) => events[seq] }]
  const before = await service.summary({ sessionId: 'live-2' })
  await service.setPrices({ model: 'flash', field: 'peakMissIn', value: 100 })
  const after = await service.summary({ sessionId: 'live-2' })
  assert.ok(after.cost.totalCny > before.cost.totalCny, '新手动价应作用于已折过的历史事件')
  assert.equal(after.tokens.inMiss, before.tokens.inMiss, 'token 明细不变')
  await service.setPrices({ reset: true })
})

test('只用手动价模式：未配置的模型不计价并计入 recognized', async () => {
  await service.setPrices({ reset: true })
  await service.setPricingMode({ mode: 'manual' })
  const r = await service.summary({ sessionId: 'live-2' })
  assert.ok(r.calls.recognized >= 1)
  assert.equal(r.cost.totalCny, 0)
  assert.equal(r.recognizedModels[0].reason, 'manual-incomplete')
  await service.setPricingMode({ mode: 'official' })
})
