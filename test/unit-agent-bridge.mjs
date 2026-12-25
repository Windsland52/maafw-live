/**
 * setupAgents 的 sink 注册（headless 单测，无 --child、无设备、无真 maa）。
 *
 * 回归的是 2026-11-07 M9A 8-bit 适配会话撞出的真 bug：桥接只 bind_resource，
 * agent 侧 context.tasker.controller 的 reverse request 带空 controller_id →
 * "controller not found"，custom action 的 post_click/post_screencap 静默失败。
 * 修复 = connect() 之前注册 resource/controller/tasker 三个 sink。
 *
 * 这里用假 Client 记录调用顺序，断言 sink 必须在 bind_resource 之后、connect 之前。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { __test } from '../src/daemon/framed.mjs'

const { setupAgents, cleanupAgents, releaseUnadoptedRunResource, S } = __test

/** 假 maa 模块：Client 记录调用序列，connect 前把已注册 sink 存进 calls */
function fakeMaa(calls) {
  class FakeClient {
    constructor(identifier) { this._calls = calls; this._ident = identifier || 'stub-ident' }
    get identifier() { return this._ident }
    bind_resource(res) { this._calls.push(['bind_resource', res]) }
    register_resource_sink(o) { this._calls.push(['register_resource_sink', o]) }
    register_controller_sink(o) { this._calls.push(['register_controller_sink', o]) }
    register_tasker_sink(o) { this._calls.push(['register_tasker_sink', o]) }
    connect() { this._calls.push(['connect']); return Promise.resolve() }
    disconnect() { this._calls.push(['disconnect']) }
    destroy() {}
    get connected() { return true }
    get alive() { return true }
    /* 与真绑定同口径：只收十进制字符串，给数字直接抛 */
    set timeout(ms) {
      if (typeof ms !== 'string') throw new Error('expect string<uint64_t>, got ' + ms)
      this._calls.push(['timeout', ms])
    }
    get custom_action_list() { return ['ActA'] }
    get custom_recognition_list() { return ['RecoB'] }
  }
  return { Client: FakeClient }
}

/** 假 spawn：回一个可 kill 的 EventEmitter 子进程 */
function fakeSpawnFactory(calls) {
  return (exec, argv, opts) => {
    calls.push(['spawn', exec, argv])
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => { calls.push(['kill', exec]) }
    return child
  }
}

async function reset() {
  /* S.agentBind 会跨用例留着上一次绑定的对象；每个用例开始先收再置空，避免 reuse 分支 */
  await cleanupAgents()
  S.agentBind = null
}

function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function untilDead(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('子进程仍存活 pid=' + pid)
}

/** 真 node 挂起进程：cleanupAgents 的 taskkill 必须能收到真实 pid。 */
function lingeringSpawn(calls) {
  return () => {
    calls.push(['spawn'])
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  }
}

test('agent 桥接：三个 sink 在 bind_resource 之后、connect 之前注册', async () => {
  await reset()
  const calls = []
  const fakeRes = { tag: 'res' }
  const fakeCtrl = { tag: 'ctrl' }
  const fakeTasker = { tag: 'tasker' }
  const r = await setupAgents(fakeRes, [{ exec: 'python', args: ['agent/main.py'] }], 'cwd', null,
    { resource: fakeRes, controller: fakeCtrl, tasker: fakeTasker },
    fakeMaa(calls), fakeSpawnFactory(calls))

  assert.equal(r.ok, true)
  const names = calls.map((c) => c[0])
  const iBind = names.indexOf('bind_resource')
  const iConnect = names.indexOf('connect')
  const iRes = names.indexOf('register_resource_sink')
  const iCtrl = names.indexOf('register_controller_sink')
  const iTask = names.indexOf('register_tasker_sink')
  assert.ok(iBind >= 0 && iConnect > iBind, 'connect 必须在 bind 之后')
  assert.ok(iRes > iBind && iRes < iConnect, 'resource sink 要在 connect 前')
  assert.ok(iCtrl > iBind && iCtrl < iConnect, 'controller sink 要在 connect 前')
  assert.ok(iTask > iBind && iTask < iConnect, 'tasker sink 要在 connect 前')
  /* identifier 要作为末位参数传给子进程（agent 侧 sys.argv[-1]） */
  const sp = calls.find((c) => c[0] === 'spawn')
  assert.deepEqual(sp[2].slice(-1), ['stub-ident'])
  /* 回执如实报告已注册 sink */
  assert.deepEqual(r.sinks.registered.sort(), ['controller', 'resource', 'tasker'])
  assert.equal(r.sinks.errors.length, 0)
  assert.deepEqual(r.actions, ['ActA'])
})

test('agent 桥接：某个 sink 注册抛错不阻断，但回执必须点名', async () => {
  await reset()
  const calls = []
  const m = fakeMaa(calls)
  const orig = m.Client.prototype
  /* 让 controller sink 抛错：模拟绑定不支持该 sink 的老版本 */
  class FlakyClient extends m.Client {
    register_controller_sink(o) { throw new Error('binding lacks register_controller_sink') }
  }
  const flaky = { Client: FlakyClient }
  const r = await setupAgents({ tag: 'res' }, [{ exec: 'python', args: ['a.py'] }], 'cwd', null,
    { resource: { tag: 'res' }, controller: { tag: 'c' }, tasker: { tag: 't' } },
    flaky, fakeSpawnFactory(calls))
  assert.equal(r.ok, true, 'sink 单点失败不该让桥接整体失败')
  assert.deepEqual(r.sinks.registered.sort(), ['resource', 'tasker'])
  assert.equal(r.sinks.errors.length, 1)
  assert.match(r.sinks.errors[0], /controller/)
})

test('agent 桥接：connect 后 connected/alive 为假按失败报', async () => {
  await reset()
  const calls = []
  class DeadClient extends fakeMaa(calls).Client {
    get connected() { return false }
    get alive() { return false }
  }
  const r = await setupAgents({ tag: 'res' }, [{ exec: 'python', args: ['a.py'] }], 'cwd', null,
    { resource: { tag: 'res' }, controller: { tag: 'c' }, tasker: { tag: 't' } },
    { Client: DeadClient }, fakeSpawnFactory(calls))
  assert.equal(r.ok, false)
  assert.match(r.error, /握手失败/)
})

test('agent 桥接：握手被拒报 AGENT_VERSION_MISMATCH，写明两边版本', async () => {
  await reset()
  class RefusedClient extends fakeMaa([]).Client {
    get connected() { return false }
  }
  const spawnFn = (...a) => {
    const child = fakeSpawnFactory([])(...a)
    /* 真 agent（6.1）在握手被拒时打的那行 */
    setTimeout(() => child.stderr.emit('data', 'Protocol version mismatch client: [req.version=v5.14.2] [req.protocol=8] ' +
      'server: ["v6.1.0-rc.1"=v6.1.0-rc.1] [kProtocolVersion=9]'), 20)
    return child
  }
  const r = await setupAgents({}, [{ exec: 'python', args: ['a.py'] }], 'cwd', null, {},
    { Client: RefusedClient, Global: { version: 'v5.14.2' } }, spawnFn)
  assert.equal(r.code, 'AGENT_VERSION_MISMATCH', JSON.stringify(r))
  assert.match(r.error, /v5\.14\.2/)
  assert.match(r.error, /v6\.1\.0-rc\.1/)
})

test('agent 桥接：握手有时限，连上后放开——时限也管自定义动作，留着会掐断长动作', async () => {
  await reset()
  const calls = []
  await setupAgents({}, [{ exec: 'python', args: ['a.py'] }], 'cwd', null, {}, fakeMaa(calls), fakeSpawnFactory(calls))
  const seq = calls.filter((c) => c[0] === 'timeout' || c[0] === 'connect')
  assert.deepEqual(seq.map((c) => c[0]), ['timeout', 'connect', 'timeout'])
  assert.equal(seq[0][1], '60000')
  assert.ok(Number(seq[2][1]) > 24 * 3600 * 1000, '连上后不得再有分钟级上限：' + seq[2][1])
})

test('agent 桥接：后一个 agent 失败时，先起来的也要收掉', async () => {
  await reset()
  let n = 0
  class SecondFails extends fakeMaa([]).Client {
    connect() { return n++ === 0 ? Promise.resolve() : Promise.reject(new Error('refused')) }
  }
  const pids = []
  const spawnFn = () => {
    const child = lingeringSpawn([])()
    pids.push(child.pid)
    return child
  }
  const d = { exec: 'python', args: ['a.py'] }
  const r = await setupAgents({}, [d, d], 'cwd', null, {}, { Client: SecondFails }, spawnFn)
  assert.equal(r.code, 'AGENT_CONNECT', JSON.stringify(r))
  assert.equal(S.agentBind, null)
  assert.equal(pids.length, 2)
  for (const pid of pids) await untilDead(pid)
})

test('agent 桥接：握手途中 cleanupAgents（shutdown / 宿主退出）能收掉子进程并让握手返回', async () => {
  await reset()
  let release = null
  class Hanging extends fakeMaa([]).Client {
    connect() { return new Promise((r) => { release = r }) }
    /* 真绑定：握手挂着时把时限改小，原生调用才会返回 */
    set timeout(ms) { if (ms === '1') { release?.(); throw new Error('Client set_timeout failed') } }
    get connected() { return false }
  }
  const pids = []
  const spawnFn = () => {
    const child = lingeringSpawn([])()
    pids.push(child.pid)
    return child
  }
  const d = { exec: 'python', args: ['a.py'] }
  const pending = setupAgents({}, [d, d], 'cwd', null, {}, { Client: Hanging }, spawnFn)
  assert.ok(S.agentBind, '起了就要登记，不能等连上')
  await cleanupAgents()
  const r = await pending
  assert.equal(r.code, 'AGENT_CONNECT', JSON.stringify(r))
  assert.match(r.error, /已取消/)
  assert.equal(pids.length, 1, '取消后不得再启动后面的 agent')
  await untilDead(pids[0])
})

test('agent 桥接：interface 声明的固定 identifier 交给 Client 并追加为子进程末参', async () => {
  await reset()
  const calls = []
  const r = await setupAgents({ tag: 'res' }, [{ exec: 'python', args: ['a.py'], identifier: 'fixed-ident-1' }], 'cwd', null,
    { resource: { tag: 'res' }, controller: { tag: 'c' }, tasker: { tag: 't' } },
    fakeMaa(calls), fakeSpawnFactory(calls))
  assert.equal(r.ok, true)
  const sp = calls.find((c) => c[0] === 'spawn')
  assert.deepEqual(sp[2].slice(-1), ['fixed-ident-1'], 'schema：identifier 用来建 socket，声明了就用声明值')
})

test('准备阶段 abort：未 adopt 时先收 agent 再 destroy Resource', async (t) => {
  await reset()
  const prevRunRes = S.runRes
  t.after(async () => { await cleanupAgents(); S.runRes = prevRunRes })
  const calls = []
  let destroyed = false
  const fakeRes = { tag: 'new-res', destroy() { destroyed = true; calls.push(['destroy']) } }
  S.runRes = { tag: 'old-res' }
  const r = await setupAgents(fakeRes, [{ exec: 'python', args: ['agent/main.py'] }], 'cwd', null,
    { resource: fakeRes, controller: { tag: 'c' }, tasker: { tag: 't' } },
    fakeMaa(calls), lingeringSpawn(calls))
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.ok(S.agentBind, 'setupAgents 应记下绑定')
  const pid = S.agentBind.clients[0].child.pid
  assert.ok(pidAlive(pid), '桥接子进程应还活着')
  await releaseUnadoptedRunResource(fakeRes)
  assert.equal(S.agentBind, null, 'abort 必须清掉 agentBind')
  assert.equal(destroyed, true, '尚未 adopt 的 Resource 必须 destroy')
  await untilDead(pid)
})

test('准备阶段 abort：已 adopt 的 Resource 不 destroy，仍收 agent', async (t) => {
  await reset()
  const prevRunRes = S.runRes
  t.after(async () => { await cleanupAgents(); S.runRes = prevRunRes })
  const calls = []
  let destroyed = false
  const fakeRes = { tag: 'adopted', destroy() { destroyed = true } }
  S.runRes = fakeRes
  const r = await setupAgents(fakeRes, [{ exec: 'python', args: ['agent/main.py'] }], 'cwd', null,
    { resource: fakeRes, controller: { tag: 'c' }, tasker: { tag: 't' } },
    fakeMaa(calls), lingeringSpawn(calls))
  assert.equal(r.ok, true, JSON.stringify(r))
  const pid = S.agentBind.clients[0].child.pid
  assert.ok(pidAlive(pid), '桥接子进程应还活着')
  await releaseUnadoptedRunResource(fakeRes)
  assert.equal(S.agentBind, null)
  assert.equal(destroyed, false, '已 adopt 的 Resource 留给下一轮 adoptRunResource')
  await untilDead(pid)
})

test('agent 桥接：stdout/stderr 落盘到 <runDir>/runs/agent-*.log 并在回执 logs 中返回', async (t) => {
  await reset()
  const prevRunDir = S.runDir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maafw-live-agent-log-'))
  S.runDir = tmpDir
  let childRef = null
  t.after(async () => {
    await cleanupAgents()
    S.runDir = prevRunDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
  const calls = []
  const spawnWithRef = (exec, argv, opts) => {
    childRef = fakeSpawnFactory(calls)(exec, argv, opts)
    return childRef
  }
  const r = await setupAgents({ tag: 'res' }, [{ exec: 'python', args: ['agent/main.py'] }], 'cwd', null,
    { resource: { tag: 'res' }, controller: { tag: 'c' }, tasker: { tag: 't' } },
    fakeMaa(calls), spawnWithRef)

  assert.equal(r.ok, true)
  assert.ok(Array.isArray(r.logs) && r.logs.length === 1, '应返回 1 个日志路径')
  const logPath = r.logs[0]
  const runsDir = path.join(tmpDir, 'runs')
  const rel = path.relative(runsDir, logPath)
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), '日志应落在 <runDir>/runs 下')

  childRef.stdout.emit('data', Buffer.from('当前主线进度: 12-1\n', 'utf8'))
  childRef.stderr.emit('data', Buffer.from('stderr line\n', 'utf8'))
  const logStream = S.agentBind.clients[0].logStream
  const block = Buffer.alloc(64 * 1024, 'A')
  for (let i = 0; i < 32; i++) childRef.stdout.emit('data', block)
  childRef.stdout.readableEnded = childRef.stderr.readableEnded = true
  childRef.stdout.emit('end')
  childRef.stderr.emit('end')
  await cleanupAgents()
  assert.equal(logStream.writableFinished, true, '清理返回时即可退出进程')
  assert.equal(logStream.writableLength, 0)

  const content = fs.readFileSync(logPath, 'utf8')
  const prefix = '当前主线进度: 12-1\nstderr line\n'
  assert.ok(content.startsWith(prefix))
  assert.equal(content.length, prefix.length + 32 * block.length)
})
