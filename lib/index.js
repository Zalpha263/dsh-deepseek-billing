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
// 职责边界（其余部分见 lib/usage-fold.js 与 lib/state-store.js）：
//   · 模型目录缓存（catalog）
//   · 手动覆盖 / 计价模式 / 汇率的内存状态与 Remote 方法
//   · 会话聚合（live store 增量折叠 + 持久化子代理树）
//   · 客户端状态落盘入口（loadClientState / saveClientState）

import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import {
  PEAK_MULTIPLIER,
  isOfficialProvider,
  FAMILIES,
  familyFor,
  labelForFamily,
  priceAt,
  baseRow,
  rowFor,
  priceRow,
  epochAt,
  classifyAt,
  nextBoundary,
  weekendAllValley,
  isHolidayDate,
  labelFor
} from './pricing.js'
import { bjYear, isCalibratedYear } from './holidays.js'
import {
  createAccountCache,
  foldEvent,
  mapLimit,
  mergeAccount,
  newAccount,
  newAggregate,
  persistedChildIndex,
  readPersistedEvents,
  scanSession,
  zeroTokens
} from './usage-fold.js'
import { STATE_PLUGIN_ID, readState, writeState } from './state-store.js'

/* 价表真源在 pricing.js 的 PRICE_EPOCHS：改价时新增一条纪元（带生效时刻与出处），
   不要改历史纪元 —— 计价按事件自身时刻查表，历史账目因此不会被追溯重算。
   FAMILIES 只负责「模型名 → 价族」的匹配规则（前缀 / 别名 / 官方目录内的关键字推断；
   模型 id 是用户可自由填写的字符串，不等于官方价页的模型名）。 */

/* ===== 官方模型目录 =====
   模型清单的唯一真源是 DSH 自己：`ctx.llm.listProviders()` 给出已注册的 provider
   路由，`ctx.llm.listModels(provider)` 给出该路由广告的模型目录。
   本插件**只**消费官方渠道（pricing.js 的 OFFICIAL_PROVIDERS）；外部 provider 不拉
   目录、不展示、不计价，避免把外部同名模型按官方价结算。

   注意 `listModels` 不保证是纯内存操作：API key 路由的目录来自适配器配置，而
   `deepseek-account` 路由的目录来自账户的远端 `/models` 列表（带缓存/超时，未登录
   时可能为空）。因此刷新失败时保留上一份目录并静默降级，绝不阻塞 summary。

   刷新是异步的，而 summary() 是同步热路径，所以只读缓存；缓存在 apply 时与每
   10 分钟各刷一次；llm 服务缺席时整块静默降级。 */
const catalog = { ready: false, official: [] }
const CATALOG_REFRESH_MS = 10 * 60 * 1000

async function refreshCatalog(ctx) {
  try {
    const llm = ctx && typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    if (llm === undefined || llm === null || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      catalog.ready = false
      return
    }
    const providers = llm.listProviders()
    const official = []
    const now = Date.now()
    for (const p of Array.isArray(providers) ? providers : []) {
      const id = p && typeof p.id === 'string' ? p.id : null
      if (id === null || !isOfficialProvider(id)) continue
      let list = []
      try {
        /* 目录成员资格是「建议性」的：某个供应商不回应也不该拖垮整轮核对。 */
        list = await llm.listModels(id)
      } catch (err) { list = [] }
      for (const m of Array.isArray(list) ? list : []) {
        const mid = m && typeof m.id === 'string' ? m.id : null
        if (mid === null) continue
        const fam = familyFor(mid, true)
        official.push({
          provider: id,
          model: mid,
          family: fam === null ? null : fam.key,
          label: fam === null ? mid : fam.label,
          how: fam === null ? null : fam.how,
          inferred: fam !== null && fam.how === 'inferred',
          needsPrice: fam === null || priceAt(fam.key, now) === null
        })
      }
    }
    official.sort((x, y) => String(x.model).localeCompare(String(y.model)))
    catalog.official = official
    catalog.ready = true
  } catch (err) {
    catalog.ready = false
  }
}

/* ===== 手动覆盖与计价模式（本进程内存；启动时由 Host state.json 与客户端灌入） =====
   覆盖结构（六值独立，三档 × 峰谷）：
     { peakCacheHitIn, peakMissIn, peakOut, valleyCacheHitIn, valleyMissIn, valleyOut }
   单位元 / 每 1M tokens。只认这一种结构：客户端在灌入前已把旧结构归一化。 */
const PRICE_FIELDS = ['peakCacheHitIn', 'peakMissIn', 'peakOut', 'valleyCacheHitIn', 'valleyMissIn', 'valleyOut']
const overrides = Object.create(null)

/* 计价模式：
     official —— 手动覆盖逐字段优先，未填字段回落「该时刻生效的纪元价」（默认）
     manual   —— **只认**手动覆盖；六值不全即不计价并在面板点名，绝不回落内置 */
let pricingMode = 'official'

/* 价格（手动覆盖 + 价表纪元）：组装与判定都在 pricing.js 的纯函数里，
   本文件只提供状态。 */
function priceFor(model, phase, time) {
  return priceRow(rowFor(model, time, overrides, pricingMode), phase, pricingMode)
}

/* ===== 会话账户与增量折叠 ===== */
/* 长进程 + 多会话/多子代理时，账户里是每个 (turn,step) 的全量样本，必须有界：
   超出上限淘汰最久未访问的会话（LRU）。 */
const MAX_ACCOUNTS = 128
const MAX_CHILD_ACCOUNTS = 512
const accounts = createAccountCache(MAX_ACCOUNTS)
const childAccounts = createAccountCache(MAX_CHILD_ACCOUNTS)

/* 价格或计价模式一变，已折过的历史事件必须按新价重折：
   账户是「折叠时按当时价表累加」的，只把 cursor 归零会翻倍（旧累加值还在）。
   所以整体丢弃账户；持久化子代理账户以事件数为缓存键，也要一起丢。 */
function bumpPriceRevision() {
  accounts.clear()
  childAccounts.clear()
}

function accountOf(session) {
  const id = String(session.id)
  let acc = accounts.get(id)
  if (acc === undefined) { acc = newAccount(); accounts.set(id, acc) }
  return acc
}

/* 持久化会话树的 list() 快照有短 TTL：summary 每 5 秒一次，没必要每次都全表 list()。
   取 6 秒略大于客户端轮询间隔，让相邻两次 summary 至少共享同一份快照。
   list 失败时沿用上一份成功快照（有的话），避免一次 I/O 抖动把所有子代理打成 0。 */
const CHILD_LIST_TTL_MS = 6000
const CHILD_READ_CONCURRENCY = 4
let childListCache = { at: 0, entries: [] }

function logServices(ctx) {
  return {
    query: ctx.get('sessionQuery'),
    persistence: ctx.get('sessionPersistence')
  }
}

/* 降级原因收集：不静默把读不出的会话当 0。summary 会把它带回给面板显示。 */
function degrade(list, sessionId, reason) {
  const id = String(sessionId)
  if (list.some((entry) => entry.sessionId === id)) return
  list.push({ sessionId: id, reason: String(reason) })
}

function errorText(err) {
  return String((err && err.message) || err)
}

/** rootId 的全部后代（含已结束的子代理）；migration-required 的条目跳过并上报。 */
async function persistedChildren(ctx, rootId, degraded) {
  const sp = ctx.get('sessionPersistence')
  if (sp === undefined || typeof sp.list !== 'function') return []
  const now = Date.now()
  if (now - childListCache.at >= CHILD_LIST_TTL_MS) {
    try {
      childListCache = { at: now, entries: await sp.list() }
    } catch (err) {
      if (childListCache.at === 0) return []
    }
  }
  const { children, skipped } = persistedChildIndex(childListCache.entries, rootId)
  for (const entry of skipped) {
    degrade(degraded, entry.sessionId, '日志格式需迁移（migration-required），未计入')
  }
  return children
}

/** 折叠一个持久化会话（子代理或冷根）的日志；按（id, 事件数）缓存，变化时重折。 */
async function persistedAccount(ctx, id, degraded) {
  const key = String(id)
  let events
  try {
    events = await readPersistedEvents(logServices(ctx), key)
  } catch (err) {
    degrade(degraded, key, '日志读取失败：' + errorText(err))
    const cached = childAccounts.peek(key)
    return cached ? cached.acc : null
  }
  if (events === null) {
    degrade(degraded, key, '没有可用的会话日志读取接口，未计入')
    return null
  }
  const cached = childAccounts.get(key)
  if (cached !== undefined && cached.len === events.length) return cached.acc
  const acc = newAccount()
  for (const event of events) foldEvent(acc, event, priceFor)
  childAccounts.set(key, { len: events.length, acc })
  return acc
}

/* ===== 会话树与汇总 ===== */
function liveSessions(ctx) {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return []
  return sessions.list ? sessions.list() : []
}

async function aggregate(ctx, rootId, degraded) {
  const out = newAggregate()
  /* 根：live store（增量快）；冷会话（已从内存卸载的历史会话）回退持久化日志。 */
  let rootLive = null
  for (const session of liveSessions(ctx)) {
    if (session && session.header && String(session.id) === String(rootId)) { rootLive = session; break }
  }
  if (rootLive !== null) {
    const acc = accountOf(rootLive)
    scanSession(rootLive, acc, priceFor)
    mergeAccount(out, acc, String(rootLive.id), false)
  } else {
    const acc = await persistedAccount(ctx, rootId, degraded)
    if (acc !== null) mergeAccount(out, acc, String(rootId), false)
  }
  /* 子代理：持久化日志（含已结束会话）。并发读取带固定上限，避免一次 summary
     同时打开几十个文件句柄，也避免串行累加到超过客户端 5 秒轮询间隔。 */
  const children = await persistedChildren(ctx, rootId, degraded)
  const childAccs = await mapLimit(children, CHILD_READ_CONCURRENCY, (cid) => persistedAccount(ctx, cid, degraded))
  for (let i = 0; i < children.length; i += 1) {
    const acc = childAccs[i]
    if (acc !== null && acc !== undefined) mergeAccount(out, acc, children[i], true)
  }
  out.childCount = out.sessions.length > 0 ? out.sessions.length - 1 : 0
  return out
}

function statusAt(now) {
  const phase = classifyAt(now)
  return {
    phase,
    endsAt: nextBoundary(now),
    weekendAllValley: weekendAllValley(now),
    holiday: isHolidayDate(now)
  }
}

/* ===== 汇率（USD ↔ CNY；CNY 为官方计价货币） =====
   第三方汇率只影响 USD 展示，不影响 CNY 计费；失败时保持默认/手动值。 */
let fxRate = 7.16
async function refreshFx() {
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(10000) })
    if (!res.ok) return
    const json = await res.json()
    const value = Number(json && json.rates && json.rates.CNY)
    if (Number.isFinite(value) && value > 0) fxRate = value
  } catch (err) {
    /* 静默：保持默认/手动 */
  }
}

/* ===== 响应构造 ===== */
/** 空会话的 tokens 与真实响应同形：总数 + 主会话 / 子代理两份拆分。 */
function emptyTokens() {
  return {
    ...zeroTokens(),
    main: zeroTokens(),
    children: zeroTokens()
  }
}
function emptyCalls() { return { priced: 0, unpriced: 0, nonDeep: 0, recognized: 0, nonOfficial: 0, providerUnknown: 0 } }
function emptyCost() { return { totalCny: 0, peakCny: 0, valleyCny: 0 } }

/* ===== 面板价表（按族分组，族下挂官方目录里的模型名） =====
   行的真源是**官方目录**：官方新增/改名模型后，这里自动跟着变；同一族下的多个
   名字共用一份价格与一份手动覆盖（用户覆盖的是「这个族的价格」）。
   目录不可用（llm 服务缺席）时退回静态族表，面板仍可用。 */
function priceModelsForClient(time) {
  const buckets = new Map()
  const push = (bucketKey, family, label, how, inferred, provider, model) => {
    let bucket = buckets.get(bucketKey)
    if (bucket === undefined) {
      bucket = { key: bucketKey, family, label, how, inferred: false, provider, models: [] }
      buckets.set(bucketKey, bucket)
    }
    if (model !== null && bucket.models.indexOf(model) < 0) bucket.models.push(model)
    if (inferred === true) bucket.inferred = true
    return bucket
  }
  if (catalog.official.length > 0) {
    for (const m of catalog.official) {
      if (m.family === null) push(m.model, null, m.model + '（未定价）', null, false, m.provider, m.model)
      else push(m.family, m.family, labelForFamily(m.family), m.how, m.inferred === true, m.provider, m.model)
    }
  } else {
    for (const family of FAMILIES) push(family.key, family.key, family.label, 'family', false, null, family.key)
  }
  const rows = []
  for (const bucket of buckets.values()) {
    const base = bucket.family === null ? null : baseRow(bucket.family, time)
    /* 覆盖键：有族就用族键（用户覆盖的是「这个族的价格」），无族就用模型 id。
       这个 key 同时是客户端写盘/回填的键，必须与 overrideRecordFor 的查找一致。 */
    const ovKey = bucket.family === null ? bucket.models[0] : bucket.family
    const ov = overrides[ovKey] !== undefined
      ? overrides[ovKey]
      : (bucket.models[0] !== undefined ? overrides[bucket.models[0]] : undefined)
    rows.push({
      key: ovKey,
      family: bucket.family,
      label: bucket.label,
      models: bucket.models,
      provider: bucket.provider,
      how: bucket.how,
      inferred: bucket.inferred === true,
      needsPrice: base === null,
      manual: ov !== undefined,
      base: base === null ? null : {
        valleyCacheHitIn: base.cacheHitIn.valley, valleyMissIn: base.missIn.valley, valleyOut: base.out.valley,
        peakCacheHitIn: base.cacheHitIn.peak, peakMissIn: base.missIn.peak, peakOut: base.out.peak
      },
      override: ov === undefined ? null : {
        valleyCacheHitIn: ov.valleyCacheHitIn, valleyMissIn: ov.valleyMissIn, valleyOut: ov.valleyOut,
        peakCacheHitIn: ov.peakCacheHitIn, peakMissIn: ov.peakMissIn, peakOut: ov.peakOut
      }
    })
  }
  rows.sort((x, y) => String(x.label).localeCompare(String(y.label)))
  return rows
}

/* ===== Host 侧客户端状态（state.json）=====
   客户端启动时先读 localStorage 首屏，再 loadClientState()；宿主有值则覆盖。
   保存走客户端 300ms 防抖的 saveClientState()。宿主启动时也恢复一次，保证
   在客户端打开前，内存里的 mode/prices/rate 就是上次落盘的值。 */
let stateReady = Promise.resolve()

async function restorePersistedState() {
  try {
    const state = await readState(STATE_PLUGIN_ID)
    if (state === null || state.v !== 2) return
    if (state.mode === 'manual' || state.mode === 'official') pricingMode = state.mode
    const prices = state.prices && typeof state.prices === 'object' ? state.prices : {}
    for (const model of Object.keys(prices)) {
      const row = prices[model]
      if (!row || typeof row !== 'object') continue
      const clean = {}
      for (const field of PRICE_FIELDS) {
        const value = Number(row[field])
        if (Number.isFinite(value) && value >= 0) clean[field] = value
      }
      if (Object.keys(clean).length > 0) overrides[model] = clean
    }
    const rate = Number(state.rate)
    if (Number.isFinite(rate) && rate > 0) fxRate = rate
    bumpPriceRevision()
  } catch (err) {
    /* 损坏/不可读：保持默认内存状态；readState 本身已把异常吞成 null。 */
  }
}

/* ===== Remote service ===== */
class DeepseekBillingService extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'deepseekBilling')
  }

  /** 汇总：状态 + 窗口 token/费用。sessionId 由客户端显式传入（当前标签所属会话）；
   *  未打开任何会话（null/空）时返回 empty 占位——不再静默聚合「最近活动会话」。 */
  async summary(input) {
    await stateReady
    const a = input || {}
    const rootId = typeof a.sessionId === 'string' && a.sessionId !== '' ? a.sessionId : null
    const now = Date.now()
    const st = statusAt(now)
    const epoch = epochAt(now)
    const year = bjYear(now)
    const meta = {
      pricingMode,
      peakMultiplier: PEAK_MULTIPLIER,
      /* 当前生效的价表纪元（面板页脚用它交代「这笔钱按哪版价算」）。 */
      epoch: epoch === null ? null : { from: epoch.from, source: epoch.source },
      /* 放假安排缺年份时规则会退化为「只有周末是闲时」，此时如实提示一次。 */
      holiday: { year, calibrated: isCalibratedYear(year) },
      priceModels: priceModelsForClient(now),
      fxRate,
      updatedAt: now
    }

    if (rootId === null) {
      return {
        sessionId: null, empty: true, status: st, childCount: 0,
        tokens: emptyTokens(), calls: emptyCalls(), cost: emptyCost(),
        recognizedModels: [], nonOfficialModels: [], degraded: [], meta
      }
    }
    const degraded = []
    const agg = await aggregate(this.ctx, rootId, degraded)
    const pairs = (map) => (map ? [...map.entries()].map(([model, count]) => ({ model, count })).sort((x, y) => y.count - x.count) : [])
    /* 官方模型但算不出价（纪元缺价 / 只用手动价模式下未配置）：点名并给理由。 */
    const recognizedModels = agg
      ? [...agg.recognizedModels.entries()].map(([model, rec]) => ({ model, label: labelFor(model), count: rec.count, reason: rec.reason })).sort((x, y) => y.count - x.count)
      : []
    /* 非官方渠道：不计价但必须可见，否则「少算的钱」无从发现。 */
    const nonOfficialModels = pairs(agg ? agg.nonOfficialModels : new Map())
    const tok = agg ? agg.tokens : zeroTokens()
    const main = agg ? agg.mainTokens : zeroTokens()
    const child = agg ? agg.childTokens : zeroTokens()
    return {
      status: st,
      sessionId: rootId,
      childCount: agg ? agg.childCount : 0,
      /* tokens 是总数；main / children 是明细卡要分行显示的拆分。 */
      tokens: {
        inMiss: tok.inMiss, inHit: tok.inHit, inWrite: tok.inWrite, out: tok.out, reasoning: tok.reasoning,
        main: { inMiss: main.inMiss, inHit: main.inHit, inWrite: main.inWrite, out: main.out },
        children: { inMiss: child.inMiss, inHit: child.inHit, inWrite: child.inWrite, out: child.out }
      },
      calls: agg ? agg.calls : emptyCalls(),
      recognizedModels,
      nonOfficialModels,
      /* 读不出的会话（migration-required / 日志读取失败）：面板据此提示「有用量未计入」，
         而不是静默显示为 0。 */
      degraded,
      cost: agg
        ? { totalCny: agg.cost.peak + agg.cost.valley, peakCny: agg.cost.peak, valleyCny: agg.cost.valley }
        : emptyCost(),
      meta
    }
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
    await stateReady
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
    await stateReady
    const mode = input && typeof input.mode === 'string' ? input.mode : ''
    if (mode !== 'official' && mode !== 'manual') return { ok: false }
    if (pricingMode !== mode) {
      pricingMode = mode
      bumpPriceRevision()
    }
    return { ok: true, mode: pricingMode }
  }

  /** 手动设置汇率（CNY/USD）。 */
  async setRate(input) {
    await stateReady
    const value = input && input.rate !== undefined ? Number(input.rate) : NaN
    if (!Number.isFinite(value) || value <= 0) return { ok: false }
    fxRate = value
    return { ok: true }
  }

  /** 读取 Host 侧客户端状态（mode / prices / rate）；损坏/缺失时为 null。 */
  async loadClientState() {
    await stateReady
    const state = await readState(STATE_PLUGIN_ID)
    return { state }
  }

  /** 保存 Host 侧客户端状态；非对象/不可 JSON 化/超过 1 MiB 时抛出可读错误。 */
  async saveClientState(state) {
    await stateReady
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

export function apply(ctx) {
  /* 先恢复上次落盘的 mode/prices/rate，再让 Remote 方法开始服务；所有方法都
     await stateReady，避免客户端灌入的值被异步恢复覆盖。 */
  stateReady = restorePersistedState()

  new DeepseekBillingService(ctx)

  /* 模型目录核对：LLM 服务是本插件之外注册的，加载顺序不保证，所以启动时先建
     目录，若此刻拿不到（ready=false）则 30 秒后重试一次，之后每 10 分钟刷新一轮。 */
  const kickCatalog = () => { refreshCatalog(ctx).catch(() => {}) }
  kickCatalog()
  const catalogRetry = setTimeout(() => { if (!catalog.ready) kickCatalog() }, 30 * 1000)
  const catalogTimer = setInterval(kickCatalog, CATALOG_REFRESH_MS)
  ctx.effect(() => () => {
    clearTimeout(catalogRetry)
    if (catalogTimer !== null) { clearInterval(catalogTimer) }
  })

  /* 实时增量：只折叠已建档的会话（其余懒扫描）。这里必须与 scanSession 的
     游标严格衔接，否则 retry 语义会重复计费：llm/retry-started 只清替换槽、
     不冲抵总量，同一条 attempt 若被「监听器折一次 + 下次 scan 再折一次」会翻倍。
     因此只在 session.seq 恰好指向下一条事件（listener 正处理最新一条）时折叠
     并推进游标；落后时交给下一次 summary 从游标补扫。没有 seq 的旧宿主不猜，
     同样交给 scan。 */
  ctx.on('session/event', (session, event) => {
    const acc = accounts.get(String(session.id))
    if (acc === undefined) return
    const seq = typeof session.seq === 'number' && Number.isInteger(session.seq) ? session.seq : null
    if (seq === null || seq - 1 !== acc.cursor) return
    foldEvent(acc, event, priceFor)
    acc.cursor = seq
  })

  /* 汇率刷新：启动即试一次，之后每 6 小时。 */
  refreshFx().catch(() => {})
  const fxTimer = setInterval(() => { refreshFx().catch(() => {}) }, 6 * 3600 * 1000)
  ctx.effect(() => () => { clearInterval(fxTimer) })
}
