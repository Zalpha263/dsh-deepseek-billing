// dsh-deepseek-billing — Host state-store 测试（零依赖，node:test）
//
// 覆盖：<DSH_HOME>/storages/dsh-deepseek-billing/state.json 的往返、缺失/损坏/
// 超大文件读取返回 null、非对象/不可 JSON 化/超上限写入抛错、原子写不留 .tmp。
//
// 运行：node test/state-store.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  MAX_STATE_BYTES,
  STATE_PLUGIN_ID,
  readState,
  resolveDshHome,
  statePath,
  writeState
} from '../lib/state-store.js'

/** 每个用例一个隔离的 DSH_HOME；结束后恢复环境并删临时目录。 */
async function isolatedHome(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-billing-state-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

test('resolveDshHome：显式 DSH_HOME 优先，空白视为未设置，支持 ~ 展开', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/custom-home' }), resolve('/tmp/custom-home'))
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome({}), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '~/billing-home' }), join(homedir(), 'billing-home'))
})

test('statePath：位于 <DSH_HOME>/storages/<plugin>/state.json', async (t) => {
  const dir = await isolatedHome(t)
  assert.equal(statePath(STATE_PLUGIN_ID), join(dir, 'storages', STATE_PLUGIN_ID, 'state.json'))
})

test('writeState → readState 往返（含 mode / prices / rate）', async (t) => {
  await isolatedHome(t)
  const state = {
    v: 2,
    mode: 'manual',
    prices: { flash: { valleyMissIn: 1, peakMissIn: 2 }, pro: { valleyOut: 3 } },
    rate: 7.25
  }
  await writeState(STATE_PLUGIN_ID, state)
  assert.deepEqual(await readState(STATE_PLUGIN_ID), state)
})

test('缺失文件返回 null（不抛）', async (t) => {
  await isolatedHome(t)
  assert.equal(await readState(STATE_PLUGIN_ID), null)
})

test('损坏 JSON / 非对象 JSON 返回 null', async (t) => {
  const dir = await isolatedHome(t)
  const file = statePath(STATE_PLUGIN_ID)
  await mkdir(join(dir, 'storages', STATE_PLUGIN_ID), { recursive: true })
  await writeFile(file, '{not json', 'utf8')
  assert.equal(await readState(STATE_PLUGIN_ID), null)
  await writeFile(file, '[1,2,3]', 'utf8')
  assert.equal(await readState(STATE_PLUGIN_ID), null)
  await writeFile(file, 'null', 'utf8')
  assert.equal(await readState(STATE_PLUGIN_ID), null)
})

test('超过 1 MiB 的文件读取返回 null，写入抛可读错误且不落盘', async (t) => {
  const dir = await isolatedHome(t)
  const file = statePath(STATE_PLUGIN_ID)
  await mkdir(join(dir, 'storages', STATE_PLUGIN_ID), { recursive: true })
  await writeFile(file, JSON.stringify({ blob: 'x'.repeat(MAX_STATE_BYTES) }), 'utf8')
  assert.equal(await readState(STATE_PLUGIN_ID), null)
  await rm(file, { force: true })

  await assert.rejects(
    () => writeState(STATE_PLUGIN_ID, { blob: 'x'.repeat(MAX_STATE_BYTES) }),
    /too large/
  )
  const names = await readdir(join(dir, 'storages', STATE_PLUGIN_ID))
  assert.deepEqual(names, [], '超限写入不应留下 state.json 或 .tmp')
})

test('非对象 / 不可无损 JSON 化（undefined / -0 / BigInt / 环）写入抛错', async (t) => {
  await isolatedHome(t)
  await assert.rejects(() => writeState(STATE_PLUGIN_ID, null), /plain object/)
  await assert.rejects(() => writeState(STATE_PLUGIN_ID, []), /plain object/)
  await assert.rejects(() => writeState(STATE_PLUGIN_ID, { a: undefined }), /losslessly/)
  await assert.rejects(() => writeState(STATE_PLUGIN_ID, { a: -0 }), /losslessly/)
  await assert.rejects(() => writeState(STATE_PLUGIN_ID, { a: 1n }), /losslessly/)
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  await assert.rejects(() => writeState(STATE_PLUGIN_ID, cyclic), /losslessly/)
})

test('原子写：成功后只留 state.json，没有 .tmp', async (t) => {
  const dir = await isolatedHome(t)
  await writeState(STATE_PLUGIN_ID, { v: 2, mode: 'official', prices: {} })
  const names = await readdir(join(dir, 'storages', STATE_PLUGIN_ID))
  assert.deepEqual(names, ['state.json'])
  const raw = await readFile(statePath(STATE_PLUGIN_ID), 'utf8')
  assert.equal(JSON.parse(raw).mode, 'official')
})

test('重复写覆盖旧内容（rename 替换）', async (t) => {
  await isolatedHome(t)
  await writeState(STATE_PLUGIN_ID, { v: 2, mode: 'official', prices: {} })
  await writeState(STATE_PLUGIN_ID, { v: 2, mode: 'manual', prices: { flash: {} } })
  assert.equal((await readState(STATE_PLUGIN_ID)).mode, 'manual')
})
