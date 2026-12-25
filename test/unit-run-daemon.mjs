/**
 * daemon `run` 的失败路径与停止语义（真绑定 + CustomController，无设备）。
 *
 * 共同的坑：绑定的 `wait()` 在失败时不抛，停止后的返回时机两代还不一样（5.x 立刻返回，
 * 6.x 等动作结束）。桩出来的 Tasker 复现不了，所以这里用真的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { __test } from '../src/daemon/framed.mjs'
import { loadBundles, resourceFailure } from '../src/daemon/resource.mjs'

const { S, handlers, pngEncodeRGB } = __test
const AGENT = {
  exec: process.execPath,
  args: [join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'maa-agent.mjs')],
}

let maa = null
try { maa = createRequire(import.meta.url)('@maaxyz/maa-node') } catch { /* 没有原生绑定就跳过 */ }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const dir = mkdtempSync(join(tmpdir(), 'maafw-run-'))
const bundle = (name, content) => {
  mkdirSync(join(dir, name, 'pipeline'), { recursive: true })
  writeFileSync(join(dir, name, 'pipeline', name + '.json'), typeof content === 'string' ? content : JSON.stringify(content))
  return join(dir, name)
}
const good = bundle('good', {
  Plain: { action: 'DoNothing' },
  Slow: { action: 'Custom', custom_action: 'Slow' },
  StopSelf: { action: 'Custom', custom_action: 'StopSelf', next: ['Plain'] },
  Loop: { action: 'DoNothing', pre_delay: 0, post_delay: 0, next: ['Loop'] },
})

test.before(async () => {
  if (!maa) return
  const png = pngEncodeRGB(Buffer.alloc(64 * 64 * 3, 30), 64, 64)
  const image = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength)
  S.runDir = join(dir, 'run')
  S.ctrl = new maa.CustomController({ connect() { return true }, request_uuid() { return '0' }, screencap() { return image } })
  S.ctrl.screenshot_use_raw_size = true
  await S.ctrl.post_connection().wait()
})
test.after(async () => {
  await handlers.disconnect({})
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  /* CustomController 连过之后绑定一直占着事件循环（destroy 也不放），进程不会自己退 */
  setTimeout(() => process.exit(), 1000).unref()
})
const run = (entry, args = {}) => handlers.run({ entry, resourceDir: good, timeoutMs: 20000, ...args })
const opt = { skip: maa ? false : '没有 @maaxyz/maa-node' }

test('资源链某段加载失败：不提交任务，点名是哪一段、哪个文件；reco 同一口径', opt, async () => {
  const broken = bundle('broken', '{ "Plain": {')
  for (const bad of [broken, join(dir, 'missing')]) {
    const r = await run('Plain', { resourceDirs: [good, bad] })
    assert.equal(r.ok, false, JSON.stringify(r))
    assert.equal(r.code, 'RESOURCE_LOAD')
    assert.ok(r.error.includes('第 2/2 段（' + bad), r.error)
    assert.equal(r.record, undefined)
  }
  await handlers.screencap({ out: join(dir, 'x.png') })
  const args = { resourceDirs: [good, broken], type: 'TemplateMatch', param: { template: 'x.png' } }
  const viaRun = await run('Plain', { resourceDirs: [good, broken] })
  const viaReco = await handlers.reco_test(args)
  assert.equal(viaReco.code, 'RESOURCE_LOAD', JSON.stringify(viaReco))
  assert.equal(viaReco.error, viaRun.error)
  /* 5.x 没有 get_load_detail，只能指到段 */
  if (typeof maa.Resource.prototype.get_load_detail === 'function') {
    assert.match(viaRun.error, /broken\.json/)
    assert.ok(viaRun.errors[0].file)
    assert.deepEqual(viaReco.errors, viaRun.errors)
  }
})

test('agent 可执行文件不存在：run 报 AGENT_CONNECT 且不提交任务；allowNoAgent 才照跑普通节点', opt, async () => {
  const agents = [{ exec: join(dir, 'no-such-python.exe'), args: ['main.py'] }]
  const r = await run('Plain', { agents })
  assert.equal(r.ok, false, JSON.stringify(r))
  assert.equal(r.code, 'AGENT_CONNECT')
  assert.match(r.error, /ENOENT/)
  assert.equal(r.record, undefined)
  assert.equal(S.agentBind, null)

  const forced = await run('Plain', { agents, allowNoAgent: true })
  assert.equal(forced.record.ok, true, JSON.stringify(forced))
  assert.equal(forced.record.agent.ok, false)
  assert.equal(forced.record.agent.code, 'AGENT_CONNECT')
})

test('时限到点：等自定义动作真正结束才放任务槽，紧接着的 run 能正常跑', opt, async () => {
  const r = await run('Slow', { agents: [AGENT], timeoutMs: 1000 })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.record.ok, false)
  assert.equal(r.record.stopped, true)
  assert.equal(r.record.stopReason, 'timeout')
  assert.equal(r.record.stillRunning, undefined)
  assert.notEqual(S.tasker.running, true, '返回时旧任务还在跑')
  const next = await run('Plain')
  assert.equal(next.record.ok, true, JSON.stringify(next))
})

test('run_stop：不限时的任务停得下来，记 run_stop', opt, async () => {
  const from = S.events.length
  let done = false
  const running = run('Slow', { agents: [AGENT], timeoutMs: 0 }).finally(() => { done = true })
  while (!done && !S.events.slice(from).some((e) => e.msg === 'Action.Starting')) await sleep(20)
  await handlers.run_stop({})
  const { record } = await running
  assert.deepEqual([record.ok, record.stopped, record.stopReason], [false, true, 'run_stop'])
  assert.notEqual(S.tasker.running, true)
})

test('任务自己停的（自定义动作 post_stop）：stopped + cancelled，不算普通失败', opt, async () => {
  const { record } = await run('StopSelf', { agents: [AGENT] })
  assert.deepEqual([record.ok, record.stopped, record.stopReason], [false, true, 'cancelled'], JSON.stringify(record))
})

/** 停止时机要精确控制的用例：Tasker 换成桩，资源与截图仍是真的。 */
async function withTasker(tasker, fn) {
  const saved = S.tasker
  S.tasker = {
    running: false, stopping: false, destroy() {}, post_stop() {},
    add_sink() {}, add_context_sink() {}, remove_sink() {}, remove_context_sink() {}, ...tasker,
  }
  try { return await fn(S.tasker) } finally { S.tasker = saved }
}

test('任务自己停下后动作还在收尾：不再等任务时限，不误报成超时', opt, async () => {
  await withTasker({
    post_task() {
      this.running = true
      setTimeout(() => { this.stopping = true }, 100)
      const wait = () => sleep(1200).then(() => { this.running = false })
      return { id: 1, status: 6000, wait }
    },
  }, async () => {
    const { record } = await run('Plain', { timeoutMs: 500 })
    assert.deepEqual([record.stopped, record.stopReason], [true, 'cancelled'], JSON.stringify(record))
  })
})

test('动作超过收尾上限仍没停、截图也排在它后面：照样返回，标 stillRunning', opt, async (t) => {
  let skip = 0
  const now = performance.now.bind(performance)
  t.mock.method(performance, 'now', () => now() + skip)
  const ctrl = S.ctrl
  await withTasker({
    post_stop() {
      S.ctrl = { post_screencap: () => ({ wait: () => new Promise(() => {}) }), get_node_data_parsed: () => null }
      setTimeout(() => { skip = 20000 }, 20)
    },
    post_task() { this.running = true; return { id: 1, status: 0, wait: () => new Promise(() => {}) } },
  }, async () => {
    try {
      const { record } = await run('Plain', { timeoutMs: 500 })
      assert.deepEqual([record.stillRunning, record.stopReason, record.retention.end.ok], [true, 'timeout', false], JSON.stringify(record))
    } finally { S.ctrl = ctrl }
  })
})

test('停止请求来晚了、任务已跑完：算成功，不记停止', opt, async () => {
  await withTasker({
    post_task() {
      this.running = true
      const wait = () => sleep(200).then(() => { this.running = false })
      return { id: 1, status: 3000, wait }
    },
  }, async (tasker) => {
    const running = run('Plain')
    while (!tasker.running) await sleep(5)
    await handlers.run_stop({})
    const { record } = await running
    assert.deepEqual([record.ok, record.stopped, record.stopReason], [true, false, null], JSON.stringify(record))
  })
})

test('资源加载途中 stop、随后加载失败：按停止返回，不报 RESOURCE_LOAD', opt, async () => {
  const running = run('Plain', { resourceDirs: [join(dir, 'missing')] })
  /* 只让微任务前进：此时已投递加载，而原生回执要等下一轮事件循环 */
  for (let i = 0; i < 20; i++) await null
  await handlers.run_stop({})
  const r = await running
  assert.equal(r.record?.stopReason, 'run_stop', JSON.stringify(r))
})

test('agent 握手卡住时 stop：立刻返回，不等满握手期限', opt, async () => {
  const running = run('Plain', { agents: [{ exec: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }] })
  while (!S.agentBind?.clients[0]?.connecting) await sleep(10)
  const t0 = performance.now()
  await handlers.run_stop({})
  const { record } = await running
  assert.equal(record.stopReason, 'run_stop')
  assert.ok(performance.now() - t0 < 15000)
  assert.equal(S.agentBind, null)
})

test('连上的 agent 提前退出，清理其余 agent 期间收到 stop：按停止返回，不报 AGENT_CONNECT', opt, async () => {
  const agents = ['--dies', '--late'].map((name) => ({ ...AGENT, args: [AGENT.args[0], name] }))
  const running = run('Plain', { agents })
  let late = null
  while (!late?.connecting) { await sleep(1); late = S.agentBind?.clients[1] }
  /* 收它之前会先等 connecting：借这一步让停止正好落在清理途中（Linux 上清理不到 1ms，轮询赶不上） */
  late.connecting = { then(done) { void handlers.run_stop({}); done() } }
  const r = await running
  assert.equal(r.record?.stopReason, 'run_stop', JSON.stringify(r))
})

test('前一个 agent 在后一个握手期间退出：不提交任务；allowNoAgent 才照跑', opt, async () => {
  const flag = (name) => ({ ...AGENT, args: [AGENT.args[0], name] })
  const agents = [flag('--dies'), flag('--late')]
  const r = await run('Plain', { agents })
  assert.equal(r.code, 'AGENT_CONNECT', JSON.stringify(r))
  assert.match(r.error, /提前退出/)
  assert.equal(r.record, undefined)
  assert.equal(S.agentBind, null)
  const forced = await run('Plain', { agents, allowNoAgent: true })
  assert.deepEqual([forced.record.ok, forced.record.agent.ok], [true, false], JSON.stringify(forced))
})

test('两个 agent 注册同名动作：框架拒绝第二个，不能说成版本不一致', opt, async () => {
  const r = await run('Plain', { agents: [AGENT, AGENT] })
  assert.equal(r.code, 'AGENT_CONNECT', JSON.stringify(r))
  assert.match(r.error, /同名 custom/)
})

test('旧任务的动作还没停下：run、输入、重连、reco --act 都拒绝，只读识别不受影响', opt, async () => {
  await withTasker({ running: true }, async () => {
    const ctrl = S.ctrl
    for (const [cmd, args] of [
      ['run', { entry: 'Plain', resourceDir: good }],
      ['input', { kind: 'click', x: 1, y: 1 }],
      ['connect', { kind: 'nope' }],
      ['reco_test', { act: true, node: { action: 'DoNothing' }, resourceDir: good }],
    ]) {
      const r = await handlers[cmd](args)
      assert.equal(r.code, 'RUN_BUSY', cmd + '：' + JSON.stringify(r))
    }
    assert.equal(S.ctrl, ctrl, '控制器不能被换掉')
    assert.notEqual((await handlers.reco_test({ resourceDir: good })).code, 'RUN_BUSY')
  })
})

test('绑定给得出加载详情（6.x）时：错误里点名文件与节点，结构化在 errors[]', async () => {
  const errors = [{ code: 'parse', file: 'a.json', node: 'N', field: 'roi' }]
  const res = { post_bundle: () => ({ id: 1, status: 4000, wait: async () => {} }), get_load_detail: () => ({ errors }) }
  const r = resourceFailure(await loadBundles({ Global: { version: 'v6' } }, res, ['x']).catch((e) => e))
  assert.equal(r.code, 'RESOURCE_LOAD')
  assert.match(r.error, /文件 a\.json 节点 N 字段 roi/)
  assert.deepEqual(r.errors, errors)
})

/* 放最后：断开之后控制器就没了 */
test('流水线还在转时断开：等它停下再拆，不会和通知回调互相等到卡死', opt, async () => {
  const from = S.events.length
  const running = run('Loop', { timeoutMs: 0 })
  while (S.events.length < from + 20) await sleep(5)
  assert.equal((await handlers.disconnect({})).ok, true)
  const { record } = await running
  assert.deepEqual([record.stopped, record.stopReason], [true, 'run_stop'])
  assert.deepEqual([S.ctrl, S.tasker], [null, null])
})
