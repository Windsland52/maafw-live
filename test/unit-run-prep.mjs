/**
 * prepareProjectRun：项目模式 run 的唯一装配点。
 *
 * 为什么要有这层单测：REPL 与一次性 CLI 曾经各拼一套 run 参数——REPL 只吃 `--override`，
 * interface 的 option / default_case / preset 在会话里静默不生效。口径收口后这里钉住
 * 入口解析、task 适用性、四级链 + 用户覆盖、preset 与警示。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dispatchArgv } from '../lib/commands/dispatch.js'
import { ensureSession } from '../lib/runtime/session.js'
import { loadInterface } from '../lib/interface/load.js'
import { resolveResourcePaths } from '../lib/interface/plan.js'
import { prepareProjectRun } from '../lib/runtime/actions.js'
import { maaNodeVersion } from '../lib/pkg.js'
import { userDataDir } from '../lib/runtime/pi-env.js'

function writeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maafw-run-prep-'))
  fs.writeFileSync(path.join(dir, 'interface.json'), JSON.stringify({
    interface_version: 2,
    name: 'run-prep',
    version: '1.2.3',
    controller: [{ name: 'C1', type: 'Adb', option: ['ctlOpt'] }],
    resource: [{ name: 'R1', path: ['res'], option: ['resOpt'] }],
    task: [{ name: '启动', entry: 'StartUp', option: ['taskOpt'] }],
    option: {
      gOpt: { type: 'select', cases: [{ name: 'on', pipeline_override: { Node: { g: 1 } } }], default_case: 'on' },
      resOpt: { type: 'select', cases: [{ name: 'on', pipeline_override: { Node: { res: 2 } } }], default_case: 'on' },
      ctlOpt: { type: 'select', cases: [{ name: 'on', pipeline_override: { Node: { ctl: 3 } } }], default_case: 'on' },
      taskOpt: {
        type: 'select',
        cases: [
          { name: 'a', pipeline_override: { Node: { task: 'a' } } },
          { name: 'b', pipeline_override: { Node: { task: 'b' } } },
        ],
        default_case: 'a',
      },
    },
    global_option: ['gOpt'],
    preset: [{ name: 'P1', task: [{ name: '启动', option: { taskOpt: 'b' } }] }],
  }, null, 2))
  return dir
}

function projectOf(dir, controller = 'C1', resourceName) {
  const loaded = loadInterface(dir)
  const resource = resolveResourcePaths(loaded, controller, resourceName)
  return { loaded, plan: null, controllerName: controller, resource }
}

test('入口解析 + 四级链 + preset + 用户 override 合成同一条链', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const prep = prepareProjectRun({
    project: projectOf(dir),
    entry: '启动',
    presetName: 'P1',
    override: { Node: { user: 9 } },
  })
  assert.equal(prep.ok, true, JSON.stringify(prep))
  if (!prep.ok) return
  assert.equal(prep.entry, 'StartUp', 'task 名要解析成 pipeline 入口')
  assert.equal(prep.taskName, '启动')
  assert.deepEqual(prep.args.resourceDirs, [path.join(dir, 'res')])
  /* 分层数组（上游已核：层间字段继承靠数组形态保边界）：task 基底（无）+ 四级 option
   * 各占一层 + 用户 --override 在尾部=最高优先级。 */
  assert.deepEqual(prep.args.override, [
    { Node: { g: 1 } },
    { Node: { res: 2 } },
    { Node: { ctl: 3 } },
    { Node: { task: 'b' } },
    { Node: { user: 9 } },
  ], 'global→resource→controller→task，preset 覆盖 default_case，用户 --override 最后')
  assert.ok(prep.applied.some((l) => /taskOpt=b（task\.option，via preset）/.test(l)), JSON.stringify(prep.applied))
  assert.deepEqual(prep.args.agents, [], '没有 agent 声明时也要给 daemon 一个空数组（旧线形保持）')
})

test('task.controller 不匹配：拒绝装配，不发出带错控制器的 run', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const project = projectOf(dir)
  project.loaded.tasks[0].controller = ['OTHER']
  const prep = prepareProjectRun({ project, entry: '启动' })
  assert.equal(prep.ok, false)
  if (prep.ok) return
  assert.equal(prep.code, 'TASK_NOT_APPLICABLE')
  assert.match(prep.error, /不支持当前控制器 C1/)
})

test('task.resource 不匹配：只告警，不阻断（适用性由调用方判断）', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const project = projectOf(dir)
  project.loaded.tasks[0].resource = ['R9']
  const prep = prepareProjectRun({ project, entry: '启动' })
  assert.equal(prep.ok, true, JSON.stringify(prep))
  if (!prep.ok) return
  assert.ok(prep.warns.some((w) => w.includes('声明资源 R9，当前选中的是 R1')), JSON.stringify(prep.warns))
})

test('项目没有资源路径：RESOURCE_NOT_FOUND，不构造空 run', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const project = projectOf(dir)
  project.resource = { paths: [], names: [], selected: null }
  const prep = prepareProjectRun({ project, entry: '启动' })
  assert.equal(prep.ok, false)
  if (prep.ok) return
  assert.equal(prep.code, 'RESOURCE_NOT_FOUND')
})

test('preset 不存在：告警继续，用 default_case 取值', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const prep = prepareProjectRun({ project: projectOf(dir), entry: '启动', presetName: 'NOPE' })
  assert.equal(prep.ok, true)
  if (!prep.ok) return
  assert.ok(prep.warns.some((w) => /preset NOPE 不存在/.test(w)), JSON.stringify(prep.warns))
  /* 分层数组：taskOpt 层是数组尾，default_case=a */
  assert.equal(prep.args.override.at(-1).Node.task, 'a', 'preset 缺失时回到 default_case')
})

test('多个资源都适用：run 把"选了哪个、还有谁适用"升成 warning（--json 侧也看得到）', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const loaded = loadInterface(dir)
  loaded.resources.push({ name: 'R2', paths: ['res2'], controllers: [] })
  const resource = resolveResourcePaths(loaded, 'C1')
  const prep = prepareProjectRun({ project: { loaded, plan: null, controllerName: 'C1', resource }, entry: '启动' })
  assert.equal(prep.ok, true, JSON.stringify(prep))
  if (!prep.ok) return
  assert.ok(
    prep.warns.some((w) => w.includes('R1') && w.includes('R2') && w.includes('--resource')),
    'note 行只到 human 输出，机器消费面要的是 warnings：' + JSON.stringify(prep.warns),
  )
})

test('--option 按次取值进链：CLI 值压过 default_case', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const prep = prepareProjectRun({ project: projectOf(dir), entry: '启动', optionCases: { taskOpt: 'b' } })
  assert.equal(prep.ok, true, JSON.stringify(prep))
  if (!prep.ok) return
  assert.equal(prep.args.override.at(-1).Node.task, 'b', 'default_case 是 a，CLI 给 b 应生效（taskOpt 层在数组尾）')
})

test('agent 子进程环境：PI_* 按当前选择生成，含 PI_USER_DATA_DIR 与当前 maa-node 实际版本', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const prep = prepareProjectRun({ project: projectOf(dir), entry: '启动' })
  assert.equal(prep.ok, true, JSON.stringify(prep))
  if (!prep.ok) return
  const env = prep.args.agentEnv
  assert.equal(env.PI_CLIENT_NAME, 'maafw-live')
  assert.equal(env.PI_INTERFACE_VERSION, 'v2.11.0', '兑现到哪一档就报哪一档：v2.11 起注入 PI_USER_DATA_DIR')
  assert.equal(env.PI_VERSION, '1.2.3', '顶层 version 是项目版本，不是 interface_version=2')
  assert.equal(JSON.parse(env.PI_CONTROLLER).name, 'C1', 'PI_CONTROLLER 是被选中那条的完整对象')
  assert.equal(JSON.parse(env.PI_RESOURCE).name, 'R1')
  assert.equal(env.PI_USER_DATA_DIR, userDataDir(), 'v2.11.0 起注入 PI_USER_DATA_DIR')
  assert.ok(path.isAbsolute(env.PI_USER_DATA_DIR), 'PI_USER_DATA_DIR 必须是绝对路径')
  assert.equal(path.basename(env.PI_USER_DATA_DIR), '.maafw-live', '指向本工具的用户目录')
  assert.equal(env.PI_CLIENT_MAAFW_VERSION, maaNodeVersion(), 'PI_CLIENT_MAAFW_VERSION 报实际加载的 maa-node 版本')
  assert.match(env.PI_CLIENT_MAAFW_VERSION, /^6\./, '本仓依赖 6.x 绑定')
  assert.ok(!JSON.stringify(env).includes('\n'), 'PI_CONTROLLER / PI_RESOURCE 必须是单行紧凑 JSON')
})

test('--option 写错选项名、字段、取值或写法 → OPTION_INVALID，不能落回资源原值照跑', (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const project = projectOf(dir)
  project.loaded.options.mat = { name: 'mat', type: 'input', cases: [], inputs: [{ name: 'target', pipelineType: 'int' }] }
  for (const [optionCases, optionFields, expected] of [
    [{ taskOptt: 'b' }, {}, /taskOptt 没有在 interface 里定义/],
    [{ toString: 'b' }, {}, /toString 没有在 interface 里定义/],
    [{ taskOpt: 'B' }, {}, /taskOpt 没有取值 B（可选：a \/ b）/],
    [{ taskOpt: ['a', 'b'] }, {}, /只能给一个取值/],
    [{ taskOpt: [] }, {}, /只能给一个取值/],
    [{}, { taskOpt: { value: 'b' } }, /要写成 taskOpt=<取值>（可选：a \/ b）/],
    [{ mat: '5' }, {}, /要写成 mat\.<字段>=<值>（字段：target）/],
    [{}, { mat: { targte: '5' } }, /没有字段 targte（可选：target）/],
    [{}, { mat: { target: 'abc' } }, /mat\.target 的值不是 int/],
  ]) {
    const prep = prepareProjectRun({ project, entry: '启动', optionCases, optionFields })
    assert.equal(prep.code, 'OPTION_INVALID', JSON.stringify({ optionCases, optionFields }))
    assert.match(prep.error, expected)
  }
  assert.equal(prepareProjectRun({ project, entry: '启动', optionCases: { taskOpt: 'b' }, optionFields: { mat: { target: '5' } } }).ok, true)
})

test('run / timing 的 --option 写错 → 退 2，pretask 与设备连接都不发生；会话复用同样退 2', async (t) => {
  const dir = writeProject()
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const file = path.join(dir, 'interface.json')
  const mark = path.join(dir, 'pretask-ran')
  fs.writeFileSync(file, JSON.stringify({
    ...JSON.parse(fs.readFileSync(file, 'utf8')),
    pretask: [{ exec: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`] }],
  }))
  const calls = []
  const client = {
    stats: () => ({ alive: true, restarts: 0 }),
    call: async (cmd) => {
      calls.push(cmd)
      return cmd === 'device_list' ? [{ kind: 'adb', id: 'stub', name: 'Stub' }] : { ok: true, session: {} }
    },
  }
  for (const argv of [['run'], ['run', '--no-pretask'], ['timing']]) {
    const { result } = await dispatchArgv([...argv, '--project', dir, '--entry', '启动', '--option', 'taskOpt=B'], { client, cwd: dir })
    assert.equal(result.exitCode, 2, JSON.stringify(result))
    assert.equal(result.error.code, 'OPTION_INVALID')
  }
  assert.deepEqual(calls, [])
  assert.equal(fs.existsSync(mark), false)

  const text = fs.readFileSync(path.join(dir, 'interface.json'), 'utf8')
  fs.writeFileSync(path.join(dir, 'interface.json'), '{ 坏了')
  const broken = await dispatchArgv(['run', '--project', dir, '--entry', '启动', '--option', 'taskOpt=a'], { client, cwd: dir })
  assert.notEqual(broken.result.error.code, 'OPTION_INVALID', '接口文件读不出来不是选项写错')
  fs.writeFileSync(path.join(dir, 'interface.json'), text)

  await ensureSession(client, { project: dir })
  calls.length = 0
  const { result } = await dispatchArgv(['run', '--entry', '启动', '--option', 'taskOpt=B'], { client, cwd: dir })
  assert.equal(result.exitCode, 2, JSON.stringify(result))
  assert.equal(result.error.code, 'OPTION_INVALID')
  assert.deepEqual(calls, [])
})
