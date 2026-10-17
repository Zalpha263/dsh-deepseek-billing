// dsh-deepseek-billing — Host 侧客户端状态持久化（Billing 的 mode / prices / rate）
//
// 为什么由 Host 落盘：桌面版以 `--port 0` 启动，GUI origin 每次重启都变，浏览器
// localStorage 因此会丢。0.2.1 官方主题已改为 Host settings 持久化，本插件照此
// 做最小实现：客户端仍保留 localStorage 作为快速首屏与回退，Host 是权威副本。
//
// 文件位置：<DSH_HOME>/storages/dsh-deepseek-billing/state.json
//   DSH_HOME = 非空 process.env.DSH_HOME（支持 ~ 展开），否则 <homedir>/.dsh
// 写入策略：先写 state.json.tmp 再 rename（同目录原子替换），避免半截文件。
// 读取策略：缺失 / 损坏 / 超大 / 非对象一律返回 null，绝不把异常抛给调用方。
// 大小上限 1 MiB（只存六个价格字段、模式与汇率，正常只有几 KiB）。

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 本插件在 storages/ 下的目录名（与 package name 一致）。 */
export const STATE_PLUGIN_ID = 'dsh-deepseek-billing'
/** state.json 的大小上限。 */
export const MAX_STATE_BYTES = 1024 * 1024

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** 解析 DSH_HOME：显式环境变量优先（空白视为未设置），否则 ~/.dsh。 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return resolve(fromEnv !== '' ? expandHome(fromEnv) : join(homedir(), '.dsh'))
}

/** state.json 的绝对路径；测试可通过 DSH_HOME 隔离。 */
export function statePath(pluginId = STATE_PLUGIN_ID, env = process.env) {
  return join(resolveDshHome(env), 'storages', pluginId, 'state.json')
}

/** JSON 能无损表示的值吗？（拒绝 undefined / 函数 / Symbol / BigInt / NaN /
 *  Infinity / -0 / 稀疏数组 / 类实例 / 环）。写入前校验，避免落盘后回读变形。 */
function isLosslessJson(value, seen) {
  if (value === null) return true
  const type = typeof value
  if (type === 'string' || type === 'boolean') return true
  if (type === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (type !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  let ok = true
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && ok; i += 1) ok = i in value && isLosslessJson(value[i], seen)
  } else {
    const proto = Object.getPrototypeOf(value)
    ok = (proto === Object.prototype || proto === null)
    if (ok) {
      for (const key of Object.keys(value)) {
        if (!isLosslessJson(value[key], seen)) { ok = false; break }
      }
    }
  }
  seen.delete(value)
  return ok
}

/** 读取 Host 侧状态；缺失/损坏/超大/非对象返回 null（调用方回退 localStorage）。 */
export async function readState(pluginId = STATE_PLUGIN_ID) {
  try {
    const raw = await readFile(statePath(pluginId), 'utf8')
    if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) return null
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch (err) {
    return null
  }
}

/** 原子写入 Host 侧状态。非对象 / 不可 JSON 化 / 超上限时抛可读错误。 */
export async function writeState(pluginId, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('state must be a plain object')
  }
  if (!isLosslessJson(value, new Set())) {
    throw new Error('state contains a value JSON cannot represent losslessly')
  }
  const text = JSON.stringify(value)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_STATE_BYTES) {
    throw new Error('state is too large (' + bytes + ' bytes; limit ' + MAX_STATE_BYTES + ')')
  }
  const file = statePath(pluginId)
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file)
  } catch (err) {
    try { await rm(tmp, { force: true }) } catch (cleanupErr) { /* best-effort */ }
    throw new Error('failed to persist state: ' + String((err && err.message) || err))
  }
}
