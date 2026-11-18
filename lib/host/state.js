// dsh-deepseek-billing — Host 进程内状态（唯一可变真源）
//
// 为什么单独成模块：这些变量都是「本进程一份」的可变状态 —— 手动覆盖、计价模式、
// 汇率、会话账户表、启动就绪 promise。Remote 方法、会话聚合与面板价表都要读它们；
// 散在 index.js 里会让拆文件变成循环 import，所以这里只放状态本身与直接操作状态的
// 函数，业务编排见 index.js，聚合见 aggregate.js，响应见 responses.js。

import { priceRow, rowFor } from '../pricing.js'
import { createAccountCache, newAccount } from '../usage-fold.js'

/* ===== 手动覆盖与计价模式（本进程内存；启动时由 Host state.json 与客户端灌入） =====
   覆盖结构（六值独立，三档 × 峰谷）：
     { peakCacheHitIn, peakMissIn, peakOut, valleyCacheHitIn, valleyMissIn, valleyOut }
   单位元 / 每 1M tokens。只认这一种结构：客户端在灌入前已把旧结构归一化。 */
export const PRICE_FIELDS = ['peakCacheHitIn', 'peakMissIn', 'peakOut', 'valleyCacheHitIn', 'valleyMissIn', 'valleyOut']
export const overrides = Object.create(null)

/* 计价模式：
     official —— 手动覆盖逐字段优先，未填字段回落「该时刻生效的纪元价」（默认）
     manual   —— **只认**手动覆盖；六值不全即不计价并在面板点名，绝不回落内置 */
let pricingMode = 'official'
export function getPricingMode() { return pricingMode }
export function setPricingMode(mode) { pricingMode = mode }

/* 价格（手动覆盖 + 价表纪元）：组装与判定都在 pricing.js 的纯函数里，
   本文件只提供状态。 */
export function priceFor(model, phase, time) {
  return priceRow(rowFor(model, time, overrides, pricingMode), phase, pricingMode)
}

/* ===== 会话账户与增量折叠 =====
   长进程 + 多会话/多子代理时，账户里是每个 (turn,step) 的全量样本，必须有界：
   超出上限淘汰最久未访问的会话（LRU）。 */
const MAX_ACCOUNTS = 128
const MAX_CHILD_ACCOUNTS = 512
export const accounts = createAccountCache(MAX_ACCOUNTS)
export const childAccounts = createAccountCache(MAX_CHILD_ACCOUNTS)

/* 价格或计价模式一变，已折过的历史事件必须按新价重折：
   账户是「折叠时按当时价表累加」的，只把 cursor 归零会翻倍（旧累加值还在）。
   所以整体丢弃账户；持久化子代理账户以事件数为缓存键，也要一起丢。 */
export function bumpPriceRevision() {
  accounts.clear()
  childAccounts.clear()
}

/** 取（或首次建档）某个 live 会话的账户；账户表有上限，按 LRU 淘汰。 */
export function accountOf(session) {
  const id = String(session.id)
  let acc = accounts.get(id)
  if (acc === undefined) { acc = newAccount(); accounts.set(id, acc) }
  return acc
}

/* ===== 汇率（USD ↔ CNY；CNY 为官方计价货币） =====
   第三方汇率只影响 USD 展示，不影响 CNY 计费；失败时保持默认/手动值。 */
const DEFAULT_FX_RATE = 7.16
let fxRate = DEFAULT_FX_RATE
export function getFxRate() { return fxRate }
export function setFxRate(value) { fxRate = value }

export async function refreshFx() {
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

/* ===== 启动就绪 =====
   apply 时把 state.json 的恢复 promise 放进来；所有 Remote 方法先 await 它，
   否则客户端灌入的 mode/prices 会被异步恢复覆盖（写入顺序反了）。 */
let stateReady = Promise.resolve()
export function getStateReady() { return stateReady }
export function setStateReady(promise) { stateReady = promise }
