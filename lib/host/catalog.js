// dsh-deepseek-billing — Host 侧官方模型目录缓存
//
// 模型清单的唯一真源是 DSH 自己：ctx.llm.listProviders() 给出已注册的 provider
// 路由，ctx.llm.listModels(provider) 给出该路由广告的模型目录。
// 本插件**只**消费官方渠道（pricing.js 的 OFFICIAL_PROVIDERS）；外部 provider 不拉
// 目录、不展示、不计价，避免把外部同名模型按官方价结算。
//
// 注意 listModels 不保证是纯内存操作：API key 路由的目录来自适配器配置，而
// deepseek-account 路由的目录来自账户的远端 /models 列表（带缓存/超时，未登录时
// 可能为空）。因此刷新失败时保留上一份目录并静默降级，绝不阻塞 summary。
//
// 刷新是异步的，而 summary() 是同步热路径，所以这里只维护一份只读缓存；缓存在
// apply 时与每 10 分钟各刷一次；llm 服务缺席时整块静默降级。

import { familyFor, isOfficialProvider, priceAt } from '../pricing.js'

/** 目录缓存：ready=false 表示这一轮没拿到（llm 缺席或全部失败），面板退回静态族表。 */
export const catalog = { ready: false, official: [] }
/** 目录刷新周期（summary 是同步热路径，不能每次现拉）。 */
export const CATALOG_REFRESH_MS = 10 * 60 * 1000

/** 刷新一轮目录；llm 服务缺席或整轮失败时保留上一份并置 ready=false（不抛）。 */
export async function refreshCatalog(ctx) {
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
