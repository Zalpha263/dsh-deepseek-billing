// dsh-deepseek-billing — summary 响应组装（只做组合，不碰 I/O）
//
// 面板只信这里产出的载荷：峰谷状态、token 拆分、计费口径、点名列表与价表行。
// 计价本身在 pricing.js / usage-fold.js 里完成，本文件只把结果拼成客户端契约的形状。

import {
  FAMILIES,
  PEAK_MULTIPLIER,
  baseRow,
  classifyAt,
  epochAt,
  isHolidayDate,
  labelFor,
  labelForFamily,
  nextBoundary,
  weekendAllValley
} from '../pricing.js'
import { bjYear, isCalibratedYear } from '../holidays.js'
import { zeroTokens } from '../usage-fold.js'
import { aggregate } from './aggregate.js'
import { catalog } from './catalog.js'
import { getFxRate, getPricingMode, overrides } from './state.js'

/** 面板要的三件事：峰谷相位、下一次换档时刻、周末/法定假日标记。 */
export function statusAt(now) {
  const phase = classifyAt(now)
  return {
    phase,
    endsAt: nextBoundary(now),
    weekendAllValley: weekendAllValley(now),
    holiday: isHolidayDate(now)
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
export function priceModelsForClient(time) {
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

/**
 * 组装一次 summary 的完整载荷。rootId=null（未打开会话）时返回 empty 占位 ——
 * 不再静默聚合「最近活动会话」。sessionId 由客户端显式传入（当前标签所属会话）。
 */
export async function buildSummary(ctx, rootId) {
  const now = Date.now()
  const st = statusAt(now)
  const epoch = epochAt(now)
  const year = bjYear(now)
  const meta = {
    pricingMode: getPricingMode(),
    peakMultiplier: PEAK_MULTIPLIER,
    /* 当前生效的价表纪元（面板页脚用它交代「这笔钱按哪版价算」）。 */
    epoch: epoch === null ? null : { from: epoch.from, source: epoch.source },
    /* 放假安排缺年份时规则会退化为「只有周末是闲时」，此时如实提示一次。 */
    holiday: { year, calibrated: isCalibratedYear(year) },
    priceModels: priceModelsForClient(now),
    fxRate: getFxRate(),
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
  const agg = await aggregate(ctx, rootId, degraded)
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
