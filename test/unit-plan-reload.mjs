/** 会话沿用已解析的项目计划时，接口文件改了要跟上：改任务选项没反应，会被误判成改法不对。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchArgv } from '../lib/commands/dispatch.js'
import { interfaceChanged, loadInterface } from '../lib/interface/index.js'
import { currentSession, describeSession, ensureSession } from '../lib/runtime/session.js'

function fakeClient(replies = {}) {
  const calls = []
  return {
    calls,
    events: { events: [] },
    logTail: () => [],
    stats: () => ({ alive: true, restarts: 0 }),
    call: async (cmd, args) => {
      calls.push({ cmd, ...args })
      return replies[cmd] ?? { ok: true }
    },
  }
}
const cwd = tmpdir()
const send = async (argv, client = fakeClient()) => {
  const { result } = await dispatchArgv(argv, { client, cwd })
  return { result, calls: client.calls }
}

test('会话里改了接口文件：下一次 run 用新内容，不重连；读不了就报错，控制器声明变了要提醒', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-refresh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'res'))
  const task = (timeout) => JSON.stringify({
    task: [{ name: 'T', entry: 'E', option: ['o'] }],
    option: { o: { type: 'select', default_case: 'a', cases: [{ name: 'a', pipeline_override: { E: { timeout } } }] } },
  })
  const main = (extra = {}) => JSON.stringify({
    interface_version: 2, name: 'p', controller: [{ name: 'C', type: 'Adb', ...extra }],
    resource: [{ name: 'R', path: ['res'] }], import: ['tasks.json'],
  })
  const fixed = new Date('2026-10-01T00:00:00Z')
  function write(name, text) {
    const file = join(dir, name)
    writeFileSync(file, text)
    utimesSync(file, fixed, fixed)
  }
  write('interface.json', main())
  write('tasks.json', task(1))

  const client = fakeClient({
    device_list: [{ kind: 'adb', id: 'stub', name: 'Stub' }],
    connect: { ok: true, session: { kind: 'adb', target: 'stub' } },
    run: { ok: true, record: { ok: true, entry: 'E', status: 3000, nodes: [] } },
  })
  await ensureSession(client, { project: dir })
  const run = async () => (await send(['run', 'T'], client)).result
  const lastOverride = () => JSON.stringify(client.calls.filter((c) => c.cmd === 'run').at(-1).override)

  assert.equal((await run()).exitCode, 0)
  assert.match(lastOverride(), /"timeout":1\b/)

  /* import 与主文件各改一个字节，时间戳不变。 */
  write('tasks.json', task(2))
  const second = await run()
  assert.match(lastOverride(), /"timeout":2\b/)
  assert.deepEqual(second.warnings, [])
  write('interface.json', main().replace('"name":"p"', '"name":"q"'))
  assert.equal(currentSession(client).plan.loaded.name, 'q')
  assert.equal(interfaceChanged(dir, currentSession(client).plan.loaded), false)

  writeFileSync(join(dir, 'tasks.json'), '{ "task": [')
  const half = await run()
  assert.ok(half.warnings.some((w) => /tasks\.json/.test(w)), 'import 坏了要说出来：' + JSON.stringify(half.warnings))
  writeFileSync(join(dir, 'tasks.json'), task(3333))

  writeFileSync(join(dir, 'interface.json'), '{ "interface_version": 2, ')
  const broken = await run()
  assert.equal(broken.exitCode, 3)
  assert.equal(broken.error.code, 'PLAN_FAILED')
  assert.match(broken.error.message, /接口文件改动后无法使用/)

  writeFileSync(join(dir, 'interface.json'), main({ display_short_side: 1080 }))
  const changed = await run()
  assert.equal(changed.exitCode, 0, JSON.stringify(changed.error))
  assert.ok(changed.warnings.some((w) => /控制器 C 的声明已改/.test(w)), JSON.stringify(changed.warnings))

  assert.equal(client.calls.filter((c) => c.cmd === 'connect').length, 1, '刷新计划不得重连')
  assert.equal(client.calls.filter((c) => c.cmd === 'run').length, 4, '接口文件读不了时不得下发 run')
  assert.equal(currentSession(client).connected, true)
})

test('控制器声明改了：重连前热键、附加资源、agent 环境都按连接时的声明，其余声明照常换新', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-redeclare-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (controller, resources) => writeFileSync(join(dir, 'interface.json'), JSON.stringify({
    interface_version: 2, name: 'p', controller: [{ name: 'C', ...controller }],
    resource: resources.map((name) => ({ name, path: [name] })),
    agent: { child_exec: 'agent' },
    task: [{ name: 'T', entry: 'E', option: ['hk'] }],
    option: { hk: { type: 'hotkey', hotkeys: [{ name: 'k', default: 'A' }], pipeline_override: { E: { key: '{k}' } } } },
  }))
  write({ type: 'Adb', attach_resource_path: ['old'] }, ['A', 'B'])
  const client = fakeClient({
    device_list: [{ kind: 'adb', id: 'stub', name: 'Stub' }],
    connect: { ok: true, session: { kind: 'adb', target: 'stub' } },
    run: { ok: true, record: { ok: true, entry: 'E', status: 3000, nodes: [] } },
  })
  await ensureSession(client, { project: dir })

  write({ type: 'Win32', attach_resource_path: ['new'] }, ['B', 'A'])
  for (let i = 0; i < 2; i++) {
    const { result } = await send(['run', 'T'], client)
    assert.equal(result.warnings.filter((w) => /控制器 C 的声明已改/.test(w)).length, 1, JSON.stringify(result.warnings))
    const sent = client.calls.findLast((c) => c.cmd === 'run')
    assert.deepEqual(sent.override, [{ E: { key: 29 } }], '29 是 Android 键码，Win32 是 65')
    assert.deepEqual(sent.resourceDirs, [join(dir, 'B'), join(dir, 'old')])
    assert.equal(JSON.parse(sent.agentEnv.PI_CONTROLLER).type, 'Adb')
  }
  const notes = describeSession(currentSession(client), true).filter((l) => /note:.*已选/.test(l))
  assert.equal(notes.length, 1, '旧的资源选择说明要换掉：' + JSON.stringify(notes))
  assert.match(notes[0], /B/)
})

test('项目根后来多出一份更优先的 interface.json 也算改动', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'interface.json'), '{"interface_version":2}')
  const loaded = loadInterface(dir)
  assert.equal(interfaceChanged(dir, loaded), false)
  writeFileSync(join(dir, 'interface.json'), '{"interface_version":2}')
  assert.equal(interfaceChanged(dir, loaded), true)
})

test('读失败的文件不算读过：可能只是正被编辑器占着，下次要再读', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'interface.json'), '{"interface_version":2,"import":["tasks.json"]}')
  writeFileSync(join(dir, 'tasks.json'), '{}')
  assert.equal(interfaceChanged(dir, loadInterface(dir)), false)
  for (const file of ['tasks.json', 'interface.json']) {
    writeFileSync(join(dir, file), '{')
    assert.equal(interfaceChanged(dir, loadInterface(dir)), true, file)
    writeFileSync(join(dir, file), file === 'tasks.json' ? '{}' : '{"interface_version":2}')
  }
})

test('接口文件从 assets/ 换到项目根：重连前附加资源仍按原目录找', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-moved-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'assets'))
  const text = JSON.stringify({
    interface_version: 2, name: 'p', controller: [{ name: 'C', type: 'Adb', attach_resource_path: ['extra'] }],
    resource: [{ name: 'R', path: ['res'] }], task: [{ name: 'T', entry: 'E' }],
  })
  writeFileSync(join(dir, 'assets', 'interface.json'), text)
  const client = fakeClient({
    device_list: [{ kind: 'adb', id: 'stub', name: 'Stub' }],
    connect: { ok: true, session: { kind: 'adb', target: 'stub' } },
    run: { ok: true, record: { ok: true, entry: 'E', status: 3000, nodes: [] } },
  })
  await ensureSession(client, { project: dir })
  writeFileSync(join(dir, 'interface.json'), text)
  await send(['run', 'T'], client)
  assert.deepEqual(client.calls.findLast((c) => c.cmd === 'run').resourceDirs, [join(dir, 'res'), join(dir, 'assets', 'extra')])
})
