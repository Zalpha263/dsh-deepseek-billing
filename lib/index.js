// dsh-deepseek-billing — Host half (persistent).
//
// Registers the `deepseekBilling` Remote service for the web Client half.
// The Client calls it through the Typert Gateway (`/api` RPC), mirroring
// dsh-file-explorer's pattern: TypertRemoteService registers the service via
// ctx.reflect.props, the wire binding comes from the superclass constructor,
// and `@Remote` markers are applied without decorator syntax (Node 24 rejects
// stage-3 decorators) through the manual decorator-context trick below.
//
// IMPORTANT: the Gateway derives parameter wires from the method SOURCE
// (parameter names must be simple identifiers — no destructuring, defaults,
// or rest); the client-side contribution matches them positionally.
//
// 职责边界（实现分散在 lib/host/ 下，本文件只做编排）：
//   · host/catalog.js      —— 官方模型目录缓存（只认官方渠道）
//   · host/state.js        —— 进程内状态：手动覆盖 / 计价模式 / 汇率 / 账户表 / 就绪 promise
//   · host/aggregate.js    —— 会话聚合（live 增量折叠 + 持久化子代理树）
//   · host/responses.js    —— summary 与面板价表的响应组装
//   · host/client-state.js —— 启动时从 state.json 恢复 mode / prices / rate
//   · 本文件               —— Remote 服务、decorator 标记、apply 的副作用接线
//
// 计价硬约束：价表真源在 pricing.js 的 PRICE_EPOCHS（改价只追加纪元）；账户按
// 「折叠当时的价」累加，所以任何价格/模式变化都必须 bumpPriceRevision() 整体重折，
// 只把 cursor 归零会翻倍（旧累加值还在）。

import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import { STATE_PLUGIN_ID, readState, writeState } from './state-store.js'
import { foldEvent } from './usage-fold.js'
import { CATALOG_REFRESH_MS, catalog, refreshCatalog } from './host/catalog.js'
import {
  PRICE_FIELDS,
  accounts,
  bumpPriceRevision,
  getPricingMode,
  getStateReady,
  overrides,
  priceFor,
  refreshFx,
  setFxRate,
  setPricingMode as applyPricingMode,
  setStateReady
} from './host/state.js'
import { buildSummary, statusAt } from './host/responses.js'
import { restorePersistedState } from './host/client-state.js'

/* ===== Remote service ===== */
class DeepseekBillingService extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'deepseekBilling')
  }

  /** 汇总：状态 + 窗口 token/费用。sessionId 由客户端显式传入（当前标签所属会话）；
   *  未打开任何会话（null/空）时返回 empty 占位——不再静默聚合「最近活动会话」。 */
  async summary(input) {
    await getStateReady()
    const a = input || {}
    const rootId = typeof a.sessionId === 'string' && a.sessionId !== '' ? a.sessionId : null
    return buildSummary(this.ctx, rootId)
  }

  /** 轻量峰谷状态。 */
  async status() {
    return statusAt(Date.now())
  }

  /** 手动价格覆盖（六值接口）—— `field` ∈ PRICE_FIELDS，单位元/每 1M tokens；
   *  一次只写一个字段，客户端逐个提交。
   *  `reset` 清空全部手动覆盖（＝「清空手动值」，回到内置价表）。
   *  `clear` 清除单个模型/族的手动覆盖。
   *  value = null/'' 表示清除该字段的手动覆盖（回到内置价）。
   *  任何真实变化都让价格派生缓存失效，否则已折过的历史事件会保留旧价。 */
  async setPrices(input) {
    await getStateReady()
    const a = input || {}
    if (a.reset === true) {
      for (const k of Object.keys(overrides)) delete overrides[k]
      bumpPriceRevision()
      return { ok: true }
    }
    if (typeof a.model !== 'string' || a.model === '') return { ok: false }
    /* 单模型/族「恢复内置」= clear。表单按族写盘，故 model 既可能是族键
       （flash/pro），也可能是某个具体模型 id。 */
    if (a.clear === true) {
      if (overrides[a.model] === undefined) return { ok: true }
      delete overrides[a.model]
      bumpPriceRevision()
      return { ok: true }
    }
    const field = typeof a.field === 'string' && PRICE_FIELDS.indexOf(a.field) >= 0 ? a.field : null
    const value = Number(a.value)
    if (field === null) return { ok: false }
    if (a.value === null || a.value === undefined || a.value === '') {
      const current = overrides[a.model]
      if (current === undefined || current[field] === undefined) return { ok: true }
      delete current[field]
      if (Object.keys(current).length === 0) delete overrides[a.model]
      bumpPriceRevision()
      return { ok: true }
    }
    if (!Number.isFinite(value) || value < 0) return { ok: false }
    let record = overrides[a.model]
    if (record === undefined) { record = {}; overrides[a.model] = record }
    const before = record[field]
    record[field] = value
    /* 值真的变了才失效缓存 —— 客户端会逐字段提交（六个字段 = 六次调用），
       其中一个值与当前相同是常态，没必要为它重折一遍。 */
    if (before !== value) bumpPriceRevision()
    return { ok: true }
  }

  /** 计价模式：official = 手动优先 + 缺档回落纪元价；manual = 只用手动价。 */
  async setPricingMode(input) {
    await getStateReady()
    const mode = input && typeof input.mode === 'string' ? input.mode : ''
    if (mode !== 'official' && mode !== 'manual') return { ok: false }
    if (getPricingMode() !== mode) {
      applyPricingMode(mode)
      bumpPriceRevision()
    }
    return { ok: true, mode: getPricingMode() }
  }

  /** 手动设置汇率（CNY/USD）。 */
  async setRate(input) {
    await getStateReady()
    const value = input && input.rate !== undefined ? Number(input.rate) : NaN
    if (!Number.isFinite(value) || value <= 0) return { ok: false }
    setFxRate(value)
    return { ok: true }
  }

  /** 读取 Host 侧客户端状态（mode / prices / rate）；损坏/缺失时为 null。 */
  async loadClientState() {
    await getStateReady()
    const state = await readState(STATE_PLUGIN_ID)
    return { state }
  }

  /** 保存 Host 侧客户端状态；非对象/不可 JSON 化/超过 1 MiB 时抛出可读错误。 */
  async saveClientState(state) {
    await getStateReady()
    await writeState(STATE_PLUGIN_ID, state)
    return { ok: true }
  }
}

// --- Manual Remote markers (decorator-syntax-free) ---
const proto = DeepseekBillingService.prototype
function markRemote(method) {
  const context = {
    private: false,
    static: false,
    name: method,
    addInitializer(cb) { this.cb = cb }
  }
  Remote(method)(undefined, context)
  context.cb.call(Object.create(proto))
}
markRemote('summary')
markRemote('status')
markRemote('setPrices')
markRemote('setPricingMode')
markRemote('setRate')
markRemote('loadClientState')
markRemote('saveClientState')

/* ===== apply 的副作用接线（各自带 ctx.effect 清理；apply 只负责顺序） ===== */

/* 模型目录核对：LLM 服务是本插件之外注册的，加载顺序不保证，所以启动时先建
   目录，若此刻拿不到（ready=false）则 30 秒后重试一次，之后每 10 分钟刷新一轮。 */
function startCatalogRefresh(ctx) {
  const kickCatalog = () => { refreshCatalog(ctx).catch(() => {}) }
  kickCatalog()
  const catalogRetry = setTimeout(() => { if (!catalog.ready) kickCatalog() }, 30 * 1000)
  const catalogTimer = setInterval(kickCatalog, CATALOG_REFRESH_MS)
  ctx.effect(() => () => {
    clearTimeout(catalogRetry)
    if (catalogTimer !== null) { clearInterval(catalogTimer) }
  })
}

/* 实时增量：只折叠已建档的会话（其余懒扫描）。这里必须与 scanSession 的
   游标严格衔接，否则 retry 语义会重复计费：llm/retry-started 只清替换槽、
   不冲抵总量，同一条 attempt 若被「监听器折一次 + 下次 scan 再折一次」会翻倍。
   因此只在 session.seq 恰好指向下一条事件（listener 正处理最新一条）时折叠
   并推进游标；落后时交给下一次 summary 从游标补扫。没有 seq 的旧宿主不猜，
   同样交给 scan。 */
function syncLiveAccounts(ctx) {
  ctx.on('session/event', (session, event) => {
    const acc = accounts.get(String(session.id))
    if (acc === undefined) return
    const seq = typeof session.seq === 'number' && Number.isInteger(session.seq) ? session.seq : null
    if (seq === null || seq - 1 !== acc.cursor) return
    foldEvent(acc, event, priceFor)
    acc.cursor = seq
  })
}

/* 汇率刷新：启动即试一次，之后每 6 小时。 */
function startFxRefresh(ctx) {
  refreshFx().catch(() => {})
  const fxTimer = setInterval(() => { refreshFx().catch(() => {}) }, 6 * 3600 * 1000)
  ctx.effect(() => () => { clearInterval(fxTimer) })
}

export function apply(ctx) {
  /* 先恢复上次落盘的 mode/prices/rate，再让 Remote 方法开始服务；所有方法都
     await 这个就绪 promise，避免客户端灌入的值被异步恢复覆盖。 */
  setStateReady(restorePersistedState())

  new DeepseekBillingService(ctx)

  startCatalogRefresh(ctx)
  syncLiveAccounts(ctx)
  startFxRefresh(ctx)
}
