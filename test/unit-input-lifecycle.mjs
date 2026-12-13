/** 真实 daemon 命令 + 合成控制器。记录实际 post 次数，不能只检查返回文案。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchArgv } from '../lib/commands/dispatch.js'

async function fixture(t, dir = mkdtempSync(join(tmpdir(), 'maafw-input-'))) {
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  // 每次 import 隔离 daemon 内存，允许两个实例同时使用同一落盘目录。
  const { __test: api } = await import('../src/daemon/framed.mjs?' + randomUUID())
  const { S, pngEncodeRGB } = api
  const posts = []
  const mock = {
    png: pngEncodeRGB(Buffer.alloc(32 * 32 * 3, 30), 32, 32),
    screenshotStatus: 3000,
    post_screencap() {
      return { status: this.screenshotStatus, async wait() {}, get: () => this.png }
    },
  }
  for (const name of ['post_click', 'post_touch_down', 'post_touch_move', 'post_touch_up', 'post_key_down', 'post_key_up']) {
    mock[name] = (...args) => {
      posts.push([name, ...args])
      return { status: mock.fail?.(name, args) ? 4000 : 3000, async wait() {} }
    }
  }
  S.runDir = dir
  S.ctrl = mock
  S.connGen = 1
  S.session = { kind: 'adb', target: 'A' }
  const click = (args = {}) => api.cmdInput({ kind: 'click', x: 1, y: 2, ...args })
  return { ...api, posts, mock, click, dir }
}

test('点击按所见帧检查原图，动作前截图推进 seq 和滚动淘汰不导致误拒', async t => {
  const { S, cmdScreencap, click, posts } = await fixture(t)
  S.l0.rollCap = 1
  const { seq } = await cmdScreencap()
  const r = await click({ expectSeq: seq })
  assert.equal(r.ok, true)
  assert.equal(r.retention.before.seq, seq + 1)
  assert.equal(posts.length, 1)
})

test('原图变化、截图失败、取不到原图、跨连接时，受保护点击均不得下发', async t => {
  const { S, mock, pngEncodeRGB, cmdScreencap, click, posts, hashStr } = await fixture(t)
  const { seq } = await cmdScreencap()
  const expectFrame = hashStr(S.ring.at(-1).hash)
  const expectSeq = seq
  // 不同纯色有相同的相对亮度 hash，按 seq 核对必须仍能识别像素变化。
  mock.png = pngEncodeRGB(Buffer.alloc(32 * 32 * 3, 60), 32, 32)
  assert.equal((await click({ expectSeq })).code, 'EXPECT_FAILED')
  mock.screenshotStatus = 4000
  assert.equal((await click({ expectFrame })).code, 'EXPECT_FAILED')
  mock.screenshotStatus = 3000
  mock.png = null
  assert.equal((await click({ expectSeq })).code, 'EXPECT_FAILED')
  assert.equal((await click({ expectFrame })).code, 'EXPECT_FAILED')
  mock.png = S.l0.roll[0].png
  S.connGen++
  assert.equal((await click({ expectSeq })).code, 'EXPECT_FAILED')
  assert.equal((await click({ expectSeq: 123456 })).code, 'EXPECT_FAILED')
  assert.equal(posts.length, 0)
  const different = (expectFrame[0] === '0' ? '1' : '0') + expectFrame.slice(1)
  assert.equal((await click({ expectFrame: different })).code, 'EXPECT_FAILED')
  assert.equal((await click({ expectFrame })).ok, true)
  assert.equal(posts.length, 1)
})

test('控制器失败保留原生状态和前后截图，命令返回执行失败', async t => {
  const { mock, dir, cmdInput } = await fixture(t)
  mock.fail = () => true
  const client = { call: (cmd, args) => { assert.equal(cmd, 'input'); return cmdInput(args) } }
  const { result } = await dispatchArgv(['click', '1', '2'], { client, cwd: dir })
  assert.equal(result.exitCode, 1)
  assert.equal(result.error.code, 'INPUT_FAILED')
  assert.equal(result.data.status, 4000)
  assert.equal(result.data.step, 'post_click')
  assert.ok(result.data.retention.before.file)
  assert.ok(result.data.retention.after.file)
})

test('折线和组合键中途失败仍释放已按下的触点和键，双击失败不补第二下', async t => {
  const { cmdInput, mock, posts } = await fixture(t)
  mock.fail = name => name === 'post_touch_move'
  const r = await cmdInput({ kind: 'swipe', x1: 1, y1: 2, x2: 5, y2: 6, via: [[3, 4]] })
  assert.equal(r.step, 'post_touch_move')
  assert.deepEqual(posts.splice(0).map(p => p[0]), ['post_touch_down', 'post_touch_move', 'post_touch_up'])
  mock.fail = (name, [code]) => code === 67 || (name === 'post_key_up' && code === 16)
  const keys = await cmdInput({ kind: 'keys', codes: [17, 16, 67, 87] })
  assert.equal(keys.step, 'post_key_down')
  assert.equal(keys.failures.length, 2)
  assert.deepEqual(posts.splice(0), [
    ['post_key_down', 17], ['post_key_down', 16], ['post_key_down', 67], ['post_key_up', 16], ['post_key_up', 17],
  ])
  mock.fail = () => true
  assert.equal((await cmdInput({ kind: 'dbclick', x: 2, y: 4 })).ok, false)
  assert.equal(posts.length, 1)
})

test('两个 daemon 在同一目录留存的动作回执互不覆盖', async t => {
  const a = await fixture(t)
  const b = await fixture(t, a.dir)
  const first = (await a.click()).retention
  b.mock.png = b.pngEncodeRGB(Buffer.alloc(32 * 32 * 3, 80), 32, 32)
  const second = (await b.click()).retention
  for (const side of ['before', 'after']) {
    assert.notEqual(first[side].file, second[side].file)
    assert.deepEqual(readFileSync(first[side].file), a.mock.png)
    assert.deepEqual(readFileSync(second[side].file), b.mock.png)
  }
})

test('跨连接升格采用捕获时身份，重试时拒绝损坏或缺失的库文件', async t => {
  const { S, cmdScreencap, cmdKfPromote } = await fixture(t)
  const { seq } = await cmdScreencap()
  S.connGen++
  S.session = { kind: 'adb', target: 'B' }
  const a = await cmdKfPromote({ seq })
  assert.equal(a.record.session.target, 'A')
  assert.equal(a.record.session.gen, 1)
  S.connGen++
  assert.equal((await cmdKfPromote({ seq })).id, a.id)
  writeFileSync(a.path, 'corrupt')
  const damaged = await cmdKfPromote({ seq })
  assert.equal(damaged.ok, false)
  assert.equal(damaged.status, 'corrupt')
  rmSync(a.path)
  const missing = await cmdKfPromote({ seq })
  assert.equal(missing.ok, false)
  assert.equal(missing.status, 'missing')
})
