import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dispatchArgv } from '../lib/commands/dispatch.js'
import { currentSession, ensureSession } from '../lib/runtime/session.js'
import { sessionDir, sessionMetaPath, sessionPipePath, sendToSessionExec, stopSession } from '../lib/runtime/session-ipc.js'

const uniqueName = () => 'review-' + randomUUID().slice(0, 12)

test('daemon 重启或重新连接失败时清除旧连接状态', async () => {
  const stats = { alive: true, restarts: 0 }
  const client = {
    stats: () => stats,
    call: async (_cmd, args) => args.target === 'bad'
      ? { ok: false, error: '连接失败' }
      : { ok: true, session: { target: args.target } },
  }
  const connect = target => ensureSession(client, { kind: 'adb', target })
  await connect('A')
  assert.equal(currentSession(client)?.session.target, 'A')
  stats.restarts++
  assert.equal(currentSession(client), undefined)
  await connect('B')
  await assert.rejects(connect('bad'), /连接失败/)
  assert.equal(currentSession(client), undefined)
})

test('未收到完整回执时对端主动关闭，立即报告 SESSION_IO，避免重复提交', async t => {
  const name = uniqueName()
  const dir = mkdtempSync(join(tmpdir(), 'maafw-eof-'))
  const pipe = process.platform === 'win32' ? sessionPipePath(name) : join(dir, 'socket')
  let requests = 0
  const server = createServer(socket => socket.once('data', () => {
    requests++
    socket.end('{"id":')
  }))
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  server.listen(pipe)
  await once(server, 'listening')
  await assert.rejects(sendToSessionExec({ name, pipe }, ['run', 'A', '--timeout', '0'], 1500),
    e => e.code === 'SESSION_IO' && /结果未知/.test(e.message))
  assert.equal(requests, 1)
})

test('过期 meta 指向无关进程时拒绝强杀并保留诊断记录', { timeout: 15000 }, async t => {
  const name = uniqueName()
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const closed = once(child, 'close')
  t.after(async () => {
    child.kill()
    await closed
    rmSync(sessionDir(name), { recursive: true, force: true })
  })
  const meta = { name, pid: child.pid, pipe: sessionPipePath(name), startedAt: new Date().toISOString(),
    instanceId: randomUUID(), connectArgs: {} }
  mkdirSync(sessionDir(name), { recursive: true })
  writeFileSync(sessionMetaPath(name), JSON.stringify(meta))
  const failure = await stopSession(meta)
  assert.equal(failure?.error?.code, 'SESSION_STOP_FAILED')
  assert.equal(existsSync(sessionMetaPath(name)), true)
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
  process.kill(child.pid, 0)
})

test('run 抛错时仍释放 watch 的定时器并保留原始错误', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-watch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const set = t.mock.method(globalThis, 'setInterval')
  const clear = t.mock.method(globalThis, 'clearInterval')
  const client = { call: async () => { throw new Error('run failed') } }
  const { result } = await dispatchArgv(['run', 'T', '--resource-dir', dir, '--watch', 'agent.log'], { client, cwd: dir })
  assert.equal(result.exitCode, 1)
  assert.match(result.error.message, /run failed/)
  assert.equal(set.mock.callCount(), 1)
  assert.ok(clear.mock.calls.some(c => c.arguments[0] === set.mock.calls[0].result))
})
