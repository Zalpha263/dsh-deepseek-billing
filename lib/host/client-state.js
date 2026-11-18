// dsh-deepseek-billing — 启动时从 Host state.json 恢复 mode / prices / rate
//
// 宿主启动先恢复一次，保证在客户端打开前，内存里的 mode/prices/rate 就是上次落盘
// 的值；随后客户端的 loadClientState 读到的也是同一份。损坏/不可读时保持默认内存
// 状态（readState 已把异常吞成 null）。

import { STATE_PLUGIN_ID, readState } from '../state-store.js'
import { PRICE_FIELDS, bumpPriceRevision, overrides, setFxRate, setPricingMode } from './state.js'

export async function restorePersistedState() {
  try {
    const state = await readState(STATE_PLUGIN_ID)
    if (state === null || state.v !== 2) return
    if (state.mode === 'manual' || state.mode === 'official') setPricingMode(state.mode)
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
    if (Number.isFinite(rate) && rate > 0) setFxRate(rate)
    bumpPriceRevision()
  } catch (err) {
    /* 损坏/不可读：保持默认内存状态；readState 本身已把异常吞成 null。 */
  }
}
