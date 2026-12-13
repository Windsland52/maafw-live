/**
 * 准备阶段 stop：run 身份在校验之后立刻分配，stop 按 id 生效。
 * 不得在 captureNow('run-start') 期间丢掉停止旗再 post_task。
 *
 * 真 daemon 脚本 + 合成 Controller/Tasker；Resource 走 maa-node（没有就 skip）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnDaemon } from '../lib/client/daemon.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const FRAMED = join(ROOT, 'src', 'daemon', 'framed.mjs')

function maaAvailable() {
  try {
    createRequire(import.meta.url)('@maaxyz/maa-node')
    return true
  } catch {
    return false
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function untilRunEvent(client, running, runlog, event) {
  const deadline = Date.now() + 20000
  let outcome
  running.then(result => { outcome = JSON.stringify(result) }, err => { outcome = String(err) })
  for (;;) {
    const events = readLog(runlog)
    if (outcome !== undefined || Date.now() > deadline) {
      assert.fail('等待 ' + event + ' 时' + (outcome === undefined ? '超时' : '任务已结束 ' + outcome) +
        '\n事件 ' + JSON.stringify(events) + '\ndaemon 日志 ' + client.logTail(12).join('\n'))
    }
    if (events.some(x => x.event === event)) return
    await sleep(25)
  }
}

function readLog(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => {
    try { return JSON.parse(l) } catch { return null }
  }).filter(Boolean)
}

test('准备阶段 stop：不 post_task，回执 stopped=true', async (t) => {
  if (!maaAvailable()) {
    t.skip('没有 @maaxyz/maa-node，跳过真 Resource 加载路径')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'maafw-stop-prep-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ } })

  const runlog = join(dir, 'prep.jsonl')
  const wrapper = join(dir, 'prep-daemon.mjs')
  const framedHref = JSON.stringify(pathToFileURL(FRAMED).href)
  const logPath = JSON.stringify(runlog)
  const nl = JSON.stringify('\n')
  writeFileSync(wrapper, [
    "import fs from 'node:fs'",
    'const { __test: { S } } = await import(' + framedHref + ')',
    'const log = (e) => fs.appendFileSync(' + logPath + ', JSON.stringify({ event: e, t: Date.now() }) + ' + nl + ')',
    "S.ctrl = { post_screencap() { log('capture'); return { wait: () => new Promise((r) => setTimeout(r, 600)), get: () => null } }, destroy() {} }",
    'let job = null',
    'S.tasker = {',
    '  add_sink() { return 1 }, add_context_sink() { return 2 }, remove_sink() {}, remove_context_sink() {}, destroy() {},',
    '  post_task() {',
    "    log('task-started')",
    '    let finish',
    '    let state = 2000',
    '    const promise = new Promise((r) => { finish = r })',
    '    job = { finish: () => { state = 4000; finish() } }',
    '    setTimeout(() => { state = 3000; finish() }, 200)',
    '    return { wait: () => promise, get status() { return state } }',
    '  },',
    "  post_stop() { log('stop'); if (job) job.finish() },",
    '}',
    '',
  ].join('\n'))
  const resource = join(dir, 'resource')
  mkdirSync(join(resource, 'pipeline'), { recursive: true })
  writeFileSync(join(resource, 'pipeline', 'test.json'), JSON.stringify({
    Test: { recognition: 'DirectHit', action: 'DoNothing' },
  }))

  const client = spawnDaemon({ daemonPath: wrapper, runDir: join(dir, 'daemon-run') })
  t.after(() => {
    try { client.close() } catch { /* ignore */ }
  })
  await client.init()
  const running = client.call('run', { resourceDir: resource, entry: 'Test', timeoutMs: 0 }, 30000)
  await untilRunEvent(client, running, runlog, 'capture')
  const stopReply = await client.call('run_stop', {}, 3000)
  const runReply = await running
  const events = readLog(runlog)
  assert.equal(stopReply.ok, true, JSON.stringify(stopReply))
  assert.equal(runReply.record.stopped, true, '准备阶段 stop 必须落到 stopped:true：' + JSON.stringify(runReply))
  assert.equal(runReply.record.stopReason, 'run_stop', '准备期手动停必须是 run_stop，不是 timeout：' + JSON.stringify(runReply))
  assert.ok(!events.some((x) => x.event === 'task-started'), 'stop 之后不得 post_task：' + JSON.stringify(events))
})

function writePrepWrapper(dir, captureMs, taskHangMs) {
  const runlog = join(dir, 'prep.jsonl')
  const wrapper = join(dir, 'prep-daemon.mjs')
  const framedHref = JSON.stringify(pathToFileURL(FRAMED).href)
  const logPath = JSON.stringify(runlog)
  const nl = JSON.stringify('\n')
  writeFileSync(wrapper, [
    "import fs from 'node:fs'",
    'const { __test: { S } } = await import(' + framedHref + ')',
    'const log = (e) => fs.appendFileSync(' + logPath + ', JSON.stringify({ event: e, t: Date.now() }) + ' + nl + ')',
    'S.ctrl = { post_screencap() { log(\'capture\'); return { wait: () => new Promise((r) => setTimeout(r, ' + Number(captureMs) + ')), get: () => null } }, destroy() {} }',
    'let job = null',
    'S.tasker = {',
    '  add_sink() { return 1 }, add_context_sink() { return 2 }, remove_sink() {}, remove_context_sink() {}, destroy() {},',
    '  post_task() {',
    "    log('task-started')",
    '    let finish',
    '    let state = 2000',
    '    const promise = new Promise((r) => { finish = r })',
    '    job = { finish: () => { state = 4000; finish() } }',
    '    setTimeout(() => { state = 3000; finish() }, ' + Number(taskHangMs) + ')',
    '    return { wait: () => promise, get status() { return state } }',
    '  },',
    "  post_stop() { log('stop'); if (job) job.finish() }",
    '}',
    '',
  ].join('\n'))
  return { wrapper, runlog }
}

test('任务时限到点自停：stopReason=timeout', async (t) => {
  if (!maaAvailable()) {
    t.skip('没有 @maaxyz/maa-node，跳过真 Resource 加载路径')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'maafw-stop-timeout-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ } })
  const { wrapper, runlog } = writePrepWrapper(dir, 20, 5000)
  const resource = join(dir, 'resource')
  mkdirSync(join(resource, 'pipeline'), { recursive: true })
  writeFileSync(join(resource, 'pipeline', 'test.json'), JSON.stringify({
    Test: { recognition: 'DirectHit', action: 'DoNothing' },
  }))
  const client = spawnDaemon({ daemonPath: wrapper, runDir: join(dir, 'daemon-run') })
  t.after(() => { try { client.close() } catch { /* ignore */ } })
  await client.init()
  const runReply = await client.call('run', { resourceDir: resource, entry: 'Test', timeoutMs: 400 }, 30000)
  const events = readLog(runlog)
  assert.equal(runReply.record.stopped, true, JSON.stringify(runReply))
  assert.equal(runReply.record.stopReason, 'timeout', '自身 timeout 必须标 timeout：' + JSON.stringify(runReply))
  assert.ok(events.some((x) => x.event === 'task-started'), '超时截断发生在任务已启动之后')
})

test('执行期手动 stop：即使 duration≥timeout 也是 run_stop', async (t) => {
  if (!maaAvailable()) {
    t.skip('没有 @maaxyz/maa-node，跳过真 Resource 加载路径')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'maafw-stop-exec-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ } })
  const { wrapper, runlog } = writePrepWrapper(dir, 20, 5000)
  const resource = join(dir, 'resource')
  mkdirSync(join(resource, 'pipeline'), { recursive: true })
  writeFileSync(join(resource, 'pipeline', 'test.json'), JSON.stringify({
    Test: { recognition: 'DirectHit', action: 'DoNothing' },
  }))
  const client = spawnDaemon({ daemonPath: wrapper, runDir: join(dir, 'daemon-run') })
  t.after(() => { try { client.close() } catch { /* ignore */ } })
  await client.init()
  const running = client.call('run', { resourceDir: resource, entry: 'Test', timeoutMs: 2000 }, 30000)
  await untilRunEvent(client, running, runlog, 'task-started')
  const stopReply = await client.call('run_stop', {}, 3000)
  const runReply = await running
  assert.equal(stopReply.ok, true)
  assert.equal(runReply.record.stopped, true, JSON.stringify(runReply))
  assert.equal(runReply.record.stopReason, 'run_stop', '执行期手动停不得标 timeout：' + JSON.stringify(runReply))
})

test('hostRunId：cmdRun 尚未分配 runId 时，先前的 run_stop 仍拒绝提交', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-stop-hostid-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ } })
  const runlog = join(dir, 'prep.jsonl')
  const wrapper = join(dir, 'hostid-daemon.mjs')
  const framedHref = JSON.stringify(pathToFileURL(FRAMED).href)
  const logPath = JSON.stringify(runlog)
  const nl = JSON.stringify('\n')
  writeFileSync(wrapper, [
    "import fs from 'node:fs'",
    'const { __test: { S } } = await import(' + framedHref + ')',
    'const log = (e) => fs.appendFileSync(' + logPath + ', JSON.stringify({ event: e, t: Date.now() }) + ' + nl + ')',
    "S.ctrl = { post_screencap() { log('capture'); throw new Error('host-stop 之后不该 capture') }, destroy() {} }",
    'S.tasker = {',
    '  add_sink() { return 1 }, add_context_sink() { return 2 }, remove_sink() {}, remove_context_sink() {}, destroy() {},',
    "  post_task() { log('task-started'); throw new Error('host-stop 之后不该 post_task') },",
    "  post_stop() { log('stop') }",
    '}',
    '',
  ].join('\n'))
  const client = spawnDaemon({ daemonPath: wrapper, runDir: join(dir, 'daemon-run') })
  t.after(() => { try { client.close() } catch { /* ignore */ } })
  await client.init()
  const stopReply = await client.call('run_stop', { hostRunId: 7 }, 3000)
  const runReply = await client.call('run', {
    resourceDir: join(dir, 'resource'), entry: 'Test', timeoutMs: 500, hostRunId: 7,
  }, 10000)
  const events = readLog(runlog)
  assert.equal(stopReply.ok, true, JSON.stringify(stopReply))
  assert.equal(runReply.record.stopped, true, JSON.stringify(runReply))
  assert.equal(runReply.record.stopReason, 'run_stop', JSON.stringify(runReply))
  assert.equal(runReply.record.status, null)
  assert.ok(!events.some((x) => x.event === 'task-started'), 'hostRunId 已取消则不得 post_task：' + JSON.stringify(events))
  assert.ok(!events.some((x) => x.event === 'capture'), 'hostRunId 已取消则不得进入准备截图：' + JSON.stringify(events))
})
