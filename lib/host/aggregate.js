// dsh-deepseek-billing — Host 侧会话聚合（live 增量折叠 + 持久化子代理树）
//
// summary 每 5 秒一次，这里每个缓存都是为这个节奏设计的：账户按 (id, 事件数) 记忆、
// 持久化 list() 有 6 秒 TTL、子代理读取有固定并发上限。
//
// 降级不静默：读不出的会话（migration-required / 日志读取失败 / 无读取接口）统一
// 记进 degraded 交给面板点名，绝不当作 0。

import {
  foldEvent,
  mapLimit,
  mergeAccount,
  newAccount,
  newAggregate,
  persistedChildIndex,
  readPersistedEvents,
  scanSession
} from '../usage-fold.js'
import { accountOf, childAccounts, priceFor } from './state.js'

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

export async function aggregate(ctx, rootId, degraded) {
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
