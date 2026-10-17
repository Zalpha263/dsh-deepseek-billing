// dsh-deepseek-billing — 客户端半区冒烟测试（零依赖，node:test）
//
// 为什么需要它：客户端是手写的 `__ModuleLoader__` bundle，语法检查（node --check）
// 只能证明「能解析」，证明不了「能挂载」。本文件用一个最小 DOM/React/ModuleLoader
// 桩把真实 bundle 跑起来，覆盖：
//   ① bundle 注册与导出（id / inject / apply）
//   ② apply(ctx)：remote 贡献的 7 个描述符（含 Host 持久化两方法）
//   ③ React 正文组件 → mountPanel → renderData（带载荷）→ renderForm
//   ④ 轮询竞态：in-flight 锁、响应 sessionId 校验、会话切换作废旧响应
//   ⑤ Host 持久化：宿主状态覆盖 localStorage、旧宿主静默回退、保存防抖
//
// 运行：node test/client-smoke.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')

/* ---------- 最小 DOM / React / ModuleLoader 桩 ---------- */
function makeEl(tag) {
  return {
    tagName: tag, children: [], style: {}, className: '', textContent: '', title: '', value: '', dataset: {}, handlers: {},
    appendChild(c) { this.children.push(c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1) },
    setAttribute(k, v) { this[k] = v },
    getAttribute(k) { return this[k] },
    addEventListener(k, fn) { (this.handlers[k] = this.handlers[k] || []).push(fn) },
    removeEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
    contains() { return false },
    closest() { return null },
    replaceChildren() { this.children = [] },
    get firstElementChild() { return this.children[0] || null },
    get offsetWidth() { return 400 }
  }
}
const walk = (el, out = []) => { out.push(el); for (const c of el.children || []) if (c && c.children) walk(c, out); return out }

/** 可预置、可检查的 localStorage 桩。 */
function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    raw: (key) => (map.has(key) ? map.get(key) : null)
  }
}

/** 载入 bundle：先执行顶层（注册 entry），再调用 factory 取导出。
 *  timers 记录 setInterval/setTimeout 以便测试手动触发防抖/轮询。 */
function loadBundle(options = {}) {
  let entry = null
  const timers = { intervals: [], timeouts: [] }
  const win = {
    __ModuleLoader__: { load: (e) => { entry = e } },
    addEventListener() {}, removeEventListener() {},
    setInterval: (fn, ms) => { timers.intervals.push({ fn, ms, cancelled: false }); return timers.intervals.length },
    clearInterval: (id) => { const t = timers.intervals[id - 1]; if (t) t.cancelled = true },
    setTimeout: (fn, ms) => { timers.timeouts.push({ fn, ms, cancelled: false, ran: false }); return timers.timeouts.length },
    clearTimeout: (id) => { const t = timers.timeouts[id - 1]; if (t) t.cancelled = true },
    innerWidth: 1200, innerHeight: 800,
    localStorage: options.storage || makeStorage()
  }
  const document = { createElement: makeEl, head: makeEl('head'), body: makeEl('body'), querySelector: () => null, addEventListener() {} }
  const hooks = { effect: null, effectDeps: null, ref: { current: null } }
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [v, () => {}],
    useRef: () => hooks.ref,
    useEffect: (fn, deps) => { hooks.effect = fn; hooks.effectDeps = deps }
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'React', SOURCE)(win, document, React)
  assert.ok(entry !== null, 'bundle 未调用 __ModuleLoader__.load')
  const exported = entry.factory((name) => (name === 'react' ? React : {}))
  return { entry, exported, hooks, timers, storage: win.localStorage }
}

/* ---------- 与宿主契约一致的假 summary 载荷 ---------- */
const SESSION = 'session-00000000-0000-0000-0000-000000000abc'
const SUMMARY = {
  status: { phase: 'peak', endsAt: Date.now() + 3600000, weekendAllValley: false, holiday: false },
  sessionId: SESSION, childCount: 1,
  tokens: {
    inMiss: 1000, inHit: 5000, inWrite: 100, out: 300, reasoning: 100,
    main: { inMiss: 400, inHit: 2000, inWrite: 40, out: 100 },
    children: { inMiss: 600, inHit: 3000, inWrite: 60, out: 200 }
  },
  calls: { priced: 3, unpriced: 1, nonDeep: 2, recognized: 1, nonOfficial: 4, providerUnknown: 1 },
  recognizedModels: [{ model: 'deepseek-v9-flash', label: 'Flash · v9', count: 1, reason: 'no-price-in-epoch' }],
  nonOfficialModels: [{ model: 'gpt-5', count: 4 }],
  degraded: [],
  cost: { totalCny: 0.42, peakCny: 0.3, valleyCny: 0.12 },
  meta: {
    pricingMode: 'official', peakMultiplier: 2,
    epoch: { from: 2, source: 'epoch-2' },
    priceModels: [
      {
        key: 'flash', family: 'flash', label: 'Flash', models: ['deepseek-flash', 'deepseek-v4-flash'],
        how: 'prefix', inferred: false, needsPrice: false, manual: false,
        base: { valleyCacheHitIn: 0.02, valleyMissIn: 1, valleyOut: 4, peakCacheHitIn: 0.04, peakMissIn: 2, peakOut: 8 }, override: null
      },
      {
        key: 'pro', family: 'pro', label: 'Pro', models: ['deepseek-v4-pro'],
        how: 'prefix', inferred: false, needsPrice: false, manual: true,
        base: { valleyCacheHitIn: 0.15, valleyMissIn: 4.5, valleyOut: 13.5, peakCacheHitIn: 0.3, peakMissIn: 9, peakOut: 27 },
        override: { valleyCacheHitIn: 0.2, valleyMissIn: 5, valleyOut: 14, peakCacheHitIn: 0.4, peakMissIn: 10, peakOut: 28 }
      },
      { key: 'deepseek-v9-flash', family: null, label: 'deepseek-v9-flash（未定价）', models: ['deepseek-v9-flash'], how: null, inferred: false, needsPrice: true, manual: false, base: null, override: null }
    ],
    holiday: { year: 2026, calibrated: true },
    fxRate: 7.16, updatedAt: Date.now()
  }
}

/** 用桩上下文跑一次完整挂载，返回面板容器与调用记录。 */
async function mountPanelWith(payload = SUMMARY, options = {}) {
  const { exported, hooks, timers, storage } = loadBundle({ storage: options.storage })
  let bodyComp = null
  const mounted = []
  const calls = []
  const slots = {
    inject: (n, cb) => { if (cb) cb(); return () => {} },
    register: (def, comp) => { if (def.name === 'sidebar.right.pane.tab') bodyComp = comp; return () => {} }
  }
  const ok = (value) => Promise.resolve({ ok: true, value })
  const summaryImpl = options.summary || (() => ok(payload))
  const namespace = {
    summary: (input) => { calls.push(['summary', input]); return summaryImpl(input) },
    status: () => ok(payload && payload.status),
    setPrices: (input) => { calls.push(['setPrices', input]); return ok({ ok: true }) },
    setPricingMode: (input) => { calls.push(['setPricingMode', input]); return ok({ ok: true }) },
    setRate: (input) => { calls.push(['setRate', input]); return ok({ ok: true }) }
  }
  if (options.legacyHost !== true) {
    namespace.loadClientState = () => {
      calls.push(['loadClientState'])
      return ok({ state: options.hostState === undefined ? null : options.hostState })
    }
    namespace.saveClientState = (state) => { calls.push(['saveClientState', state]); return ok({ ok: true }) }
  }
  const ctx = {
    effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
    get: (k) => (k === 'slots' ? slots : (k === 'sidebarRightTabs' ? { register: () => () => {} } : (k === 'remote.deepseekBilling' ? namespace : undefined))),
    inject: (deps, cb) => { if (cb) cb(); return () => {} },
    remote: { $mount: async (c) => { mounted.push(c); return () => {} } }
  }
  await exported.apply(ctx)
  assert.ok(bodyComp !== null, '正文组件未注册到 sidebar.right.pane.tab')
  const sessionId = options.sessionId !== undefined ? options.sessionId : (payload && payload.sessionId)
  bodyComp({ sessionId })
  const box = makeEl('div')
  hooks.ref.current = box
  const dispose = hooks.effect()
  await new Promise((resolve) => setTimeout(resolve, 20))
  return { exported, mounted, box, dispose, calls, namespace, hooks, timers, storage, bodyComp }
}

const coinOf = (box) => walk(box).find((n) => typeof n.className === 'string' && n.className.indexOf('pvcst-coin') >= 0)
const summaryCalls = (calls) => calls.filter((c) => c[0] === 'summary')

test('bundle 注册：id / exports / inject', () => {
  const { entry, exported } = loadBundle()
  assert.equal(entry.id, 'dsh-deepseek-billing')
  assert.equal(typeof exported.apply, 'function')
  assert.deepEqual(exported.inject, ['slots', 'remote'])
})

test('apply：remote 贡献挂载七个方法（含 Host 持久化）', async () => {
  const { mounted } = await mountPanelWith()
  assert.equal(mounted.length, 1)
  const methods = mounted[0].descriptors.map((d) => d.method)
  assert.deepEqual(methods, ['summary', 'status', 'setPrices', 'setPricingMode', 'setRate', 'loadClientState', 'saveClientState'])
  for (const d of mounted[0].descriptors) {
    assert.equal(d.result.mode, 'strict', d.method + ' 必须是 strict codec')
    assert.equal(typeof d.result.create, 'function', d.method + ' 的 strict codec 必须带 create()')
  }
  const save = mounted[0].descriptors.find((d) => d.method === 'saveClientState')
  assert.equal(save.parameters.length, 1)
  assert.equal(save.parameters[0].name, 'state', 'saveClientState 的 wire 参数名必须与宿主方法参数一致')
})

test('mountPanel 不抛错，且 renderData 反映三类点名与纪元出处', async () => {
  const { box } = await mountPanelWith()
  const nodes = walk(box)
  const foot = nodes.find((n) => typeof n.textContent === 'string' && n.textContent.indexOf('价表：') === 0)
  assert.ok(foot, '页脚未渲染')
  assert.match(foot.textContent, /epoch-2/, '页脚应显示当前纪元出处')
  assert.match(foot.textContent, /会话 00000abc/, '页脚应显示会话 id 后 8 位')
  assert.match(foot.textContent, /含 1 个子代理会话/, '页脚应显示子代理数量')
  assert.match(foot.textContent, /非官方渠道/, '页脚应点名非官方渠道（钱没算进来）')
  assert.match(foot.textContent, /算不出价/, '页脚应点名官方模型缺价')
})

test('renderData：缓存写入单列并计入总消耗；不可读会话在页脚提示', async () => {
  const payload = {
    ...SUMMARY,
    degraded: [{ sessionId: 'child-x', reason: '日志格式需迁移（migration-required），未计入' }]
  }
  const { box } = await mountPanelWith(payload)
  const labels = walk(box).filter((n) => typeof n.className === 'string' && n.className.indexOf('pvcst-rowlabel') >= 0).map((n) => n.textContent)
  assert.ok(labels.includes('输入 · 缓存写入'), '应有缓存写入行')
  const values = walk(box).filter((n) => typeof n.className === 'string' && n.className.indexOf('pvcst-rowval') >= 0).map((n) => n.textContent)
  assert.ok(values.some((v) => v === '6400 tok'), '总消耗应含缓存写入（收到 ' + values.join(',') + '）')
  const foot = walk(box).find((n) => typeof n.textContent === 'string' && n.textContent.indexOf('价表：') === 0)
  assert.match(foot.textContent, /1 个会话日志不可读/)
  assert.match(foot.textContent, /migration-required/)
})

test('renderForm：按官方目录出行、带来源徽标、每行六个输入框', async () => {
  const { box } = await mountPanelWith()
  const before = walk(box)
  const toggle = before.find((n) => n.children && n.children[0] && n.children[0].textContent === '价格配置')
  assert.ok(toggle, '找不到「价格配置」按钮')
  toggle.children[0].handlers.click[0]() // 展开表单
  const after = walk(box)
  const rows = after.filter((n) => typeof n.className === 'string' && n.className.indexOf('pvcst-formmodel') === 0)
  assert.equal(rows.length, 3, '三行：Flash / Pro / 未定价模型')
  assert.match(rows[0].textContent, /内置/)
  assert.match(rows[1].textContent, /手动/)
  assert.match(rows[2].textContent, /缺价/)
  assert.equal(after.filter((n) => n.tagName === 'input').length, 18, '3 行 × 6 个输入框')
  const labels = after.filter((n) => n.tagName === 'button').map((b) => b.textContent)
  assert.ok(labels.includes('内置价表优先') && labels.includes('只用手动价'), '应有计价模式按钮')
  assert.ok(labels.includes('恢复内置价'), '手动行应有恢复按钮')
})

test('明细卡：总消耗之外再分主会话与子代理两行', async () => {
  const { box } = await mountPanelWith()
  const labels = walk(box).filter((n) => typeof n.className === 'string' && n.className.indexOf('pvcst-rowlabel') >= 0).map((n) => n.textContent)
  assert.ok(labels.includes('总消耗'), '应有总消耗行')
  assert.ok(labels.includes('主会话消耗'), '应有主会话消耗行')
  assert.ok(labels.includes('子代理总消耗'), '应有子代理总消耗行')
  const values = walk(box).filter((n) => typeof n.className === 'string' && n.className.indexOf('pvcst-rowval') >= 0).map((n) => n.textContent)
  /* 计费口径 = 命中 + 未命中 + 缓存写入 + 输出：总 6400、主会话 2540、子代理 3860 */
  assert.ok(values.some((v) => v === '6400 tok'), '总消耗应为 6400 tok（收到 ' + values.join(',') + '）')
  assert.ok(values.some((v) => v === '2540 tok'), '主会话应为 2540 tok')
  assert.ok(values.some((v) => v === '3860 tok'), '子代理应为 3860 tok')
})

test('切换计价模式会下发 setPricingMode', async () => {
  const { box, calls } = await mountPanelWith()
  const toggle = walk(box).find((n) => n.children && n.children[0] && n.children[0].textContent === '价格配置')
  toggle.children[0].handlers.click[0]()
  const manualBtn = walk(box).find((n) => n.tagName === 'button' && n.textContent === '只用手动价')
  assert.ok(manualBtn, '找不到「只用手动价」按钮')
  manualBtn.handlers.click[0]()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const call = calls.find((c) => c[0] === 'setPricingMode')
  assert.ok(call, '未调用 setPricingMode')
  assert.equal(call[1].mode, 'manual')
})

test('宿主 state 覆盖 localStorage（宿主权威），并回写本地缓存', async () => {
  const storage = makeStorage({
    'dsh-deepseek-billing.state': JSON.stringify({ v: 2, mode: 'manual', prices: { pro: { valleyOut: 99 } } })
  })
  const hostState = { v: 2, mode: 'official', prices: { flash: { valleyMissIn: 3 } }, rate: 7.3 }
  const { calls } = await mountPanelWith(SUMMARY, { storage, hostState })
  const resetIndex = calls.findIndex((c) => c[0] === 'setPrices' && c[1] && c[1].reset === true)
  assert.ok(resetIndex >= 0, '宿主有值时应先 reset 掉 localStorage 灌入的旧覆盖')
  const localApply = calls.findIndex((c) => c[0] === 'setPrices' && c[1] && c[1].model === 'pro')
  assert.ok(localApply >= 0 && localApply < resetIndex, 'localStorage 首屏应先应用，随后被宿主覆盖')
  const hostApply = calls.findIndex((c) => c[0] === 'setPrices' && c[1] && c[1].model === 'flash' && c[1].field === 'valleyMissIn')
  assert.ok(hostApply > resetIndex, '宿主状态应在 reset 之后重建')
  assert.ok(calls.some((c) => c[0] === 'setRate' && c[1].rate === 7.3), '宿主 rate 应灌入')
  const saved = JSON.parse(storage.raw('dsh-deepseek-billing.state'))
  assert.equal(saved.mode, 'official')
  assert.deepEqual(saved.prices, { flash: { valleyMissIn: 3 } })
  assert.equal(saved.rate, 7.3)
})

test('旧宿主（无 loadClientState/saveClientState）静默回退 localStorage-only', async () => {
  const storage = makeStorage({
    'dsh-deepseek-billing.state': JSON.stringify({ v: 2, mode: 'manual', prices: {} })
  })
  const { calls, box } = await mountPanelWith(SUMMARY, { storage, legacyHost: true })
  assert.ok(summaryCalls(calls).length >= 1, '面板仍应正常请求 summary')
  assert.ok(calls.some((c) => c[0] === 'setPricingMode' && c[1].mode === 'manual'), 'localStorage 仍应生效')
  assert.ok(!calls.some((c) => c[0] === 'loadClientState'), '不应调用旧宿主没有的方法')
  assert.ok(box.children.length > 0)
})

test('轮询 in-flight 锁：慢请求未回来时不叠加 summary 请求', async () => {
  let resolveSummary = null
  const pending = new Promise((resolve) => { resolveSummary = resolve })
  const { timers, calls } = await mountPanelWith(SUMMARY, { summary: () => pending })
  const pollTimer = timers.intervals.find((t) => t.ms === 5000)
  assert.ok(pollTimer, '应有 5 秒轮询 interval')
  pollTimer.fn()
  pollTimer.fn()
  pollTimer.fn()
  assert.equal(summaryCalls(calls).length, 1, 'in-flight 期间不得再发请求')
  resolveSummary({ ok: true, value: SUMMARY })
  await new Promise((resolve) => setTimeout(resolve, 10))
  pollTimer.fn()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(summaryCalls(calls).length, 2, '请求完成后应恢复轮询')
})

test('响应 sessionId 与请求不一致时丢弃（不张冠李戴）', async () => {
  let round = 0
  const summary = (input) => {
    round += 1
    return Promise.resolve({
      ok: true,
      value: round === 1
        ? { ...SUMMARY, sessionId: 'session-other', cost: { totalCny: 99 } }
        : { ...SUMMARY, sessionId: input.sessionId, cost: { totalCny: 1.2345 } }
    })
  }
  const { box, timers, calls } = await mountPanelWith(SUMMARY, { summary })
  assert.equal(coinOf(box).textContent, '…', '错误会话的响应必须被丢弃')
  timers.intervals.find((t) => t.ms === 5000).fn()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.match(coinOf(box).textContent, /1\.2345/, '正确会话的响应应渲染')
  assert.ok(summaryCalls(calls).every((c) => c[1].sessionId === SESSION))
})

test('会话切换：effect 依赖 sessionId，旧面板 dispose 后旧响应作废', async () => {
  let resolveOld = null
  const { box, dispose, hooks, bodyComp } = await mountPanelWith(SUMMARY, {
    sessionId: SESSION,
    summary: () => new Promise((resolve) => { resolveOld = resolve })
  })
  assert.deepEqual(hooks.effectDeps, [SESSION], 'effect 必须以 sessionId 为依赖')
  bodyComp({ sessionId: 'session-new' })
  assert.deepEqual(hooks.effectDeps, ['session-new'], '会话切换后 effect 依赖应更新')
  /* 模拟 React 在依赖变化时先执行上一次 effect 的清理。 */
  dispose()
  resolveOld({ ok: true, value: { ...SUMMARY, sessionId: SESSION, cost: { totalCny: 42 } } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(coinOf(box).textContent, '…', '已 dispose 的面板不得再写入旧会话数据')
})

test('保存：成功后立即写 localStorage，并 300ms 防抖调用 saveClientState', async () => {
  const storage = makeStorage()
  const { box, calls, timers } = await mountPanelWith(SUMMARY, { storage })
  const toggle = walk(box).find((n) => n.children && n.children[0] && n.children[0].textContent === '价格配置')
  toggle.children[0].handlers.click[0]()
  const saveBtn = walk(box).find((n) => n.tagName === 'button' && n.textContent === '保存')
  saveBtn.handlers.click[0]()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const local = JSON.parse(storage.raw('dsh-deepseek-billing.state'))
  assert.equal(local.v, 2)
  assert.equal(local.prices.flash.valleyMissIn, 1, '保存应把表单当前六个值写入本地')
  const hostTimer = timers.timeouts.filter((t) => t.ms === 300 && !t.cancelled).pop()
  assert.ok(hostTimer, '应安排 300ms 防抖保存')
  hostTimer.fn()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const saved = calls.filter((c) => c[0] === 'saveClientState').pop()
  assert.ok(saved, '应调用 saveClientState')
  assert.equal(saved[1].v, 2)
  assert.equal(saved[1].prices.flash.valleyMissIn, 1)
})
