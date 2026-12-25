/**
 * 会话装配：一次性命令如何在同一个 daemon 里先连上设备、再干活、最后收尾。
 *
 * 为什么需要它：daemon 的连接是进程态——命令跑完进程就退出，连接随之消失。所以涉及设备的
 * 命令（screencap / frame / run / click…）必须能在同一次调用里先完成连接，否则它们只会在
 * REPL 里可用。传入 --project（推荐，走 interface.json 规划）或 --kind/--target（手动）
 * 即可；两者都不给时交给命令自己处理。
 */
import { resolve } from 'node:path'
import type { DaemonClient } from '../client/daemon.js'
import { interfaceChanged, loadInterface, resolveResourcePaths } from '../interface/index.js'
import { planProject, connect, disconnect, type ProjectPlan } from './actions.js'
import { runPretasks } from './pretask.js'

export interface SessionOptions {
  /** Maa 项目目录：按 interface.json 的 controller[] 规划连接 */
  project?: string
  /** 项目模式下指定控制器名 */
  controller?: string
  resource?: string
  /** 项目模式下的窗口 / adb 地址覆盖（持久化选择由面板负责，CLI 不做持久化） */
  hwnd?: string
  address?: string
  /** 手动路径 */
  kind?: string
  target?: string
  shortSide?: number
  longSide?: number
  rawSize?: boolean
  /**
   * 跑 interface.json 的 pretask。**显式开启**：只有"启动工作"类命令（run / 交互式与命名
   * 会话的起连 / REPL connect project）该跑——观测与输入类命令（click / frame / wait / screencap）
   * 经 ensureSession 隐式连接，跑一遍"重启游戏"类 pretask 会把正要观测的现场毁掉（设计审查 P0-2）。
   * `false` 也显式关闭（`--no-pretask`）。未传 = 不跑。
   */
  pretask?: boolean
  /** run 的按次取值：pretask 的末位 JSON 也用这两份 */
  optionCases?: Record<string, string | string[]>
  optionFields?: Record<string, Record<string, string>>
  /** CLI 的 --cwd：`--resource` 给相对路径时按它解析（不是 interface.json 目录、不是 process.cwd()） */
  cwd?: string
}

export interface SessionState {
  connected: boolean
  plan?: ProjectPlan
  session?: Record<string, unknown> | null
  notes?: string[]
  /** 本次连接重建了控制器、因而停掉了上一轮的帧流（daemon 回执 streamStopped）：调用方要接着看帧就重开流 */
  streamStopped?: boolean
}

/** REPL 和转发的 argv 共用一份连接状态。daemon 重启后原计划不能跟到新连接。 */
interface SavedSession {
  state: SessionState
  generation: number
  /** 重新解析资源要用的连接参数；`--option` 的取值不留（可能有密码字段） */
  options: Pick<SessionOptions, 'project' | 'resource' | 'cwd'>
}
const sessions = new WeakMap<DaemonClient, SavedSession>()

/** 随接口文件变的说明：资源选了哪份、哪些声明有问题（加载成功也可能有字段缺失、task/option 被跳过）。 */
const projectNotes = (p: Pick<ProjectPlan, 'loaded' | 'resource'>): string[] =>
  [...(p.resource?.notes ?? []), ...p.loaded.problems.map((x) => 'interface 告警：' + x.message)]

/**
 * 接口文件改过就重新解析。资源每次 run 都重新加载，计划却留在会话里：不刷新的话，改 pipeline 立刻
 * 生效、改任务和选项没反应，会被误判成改法不对。
 */
function refreshPlan(saved: SavedSession): void {
  const old = saved.state.plan
  const { project, resource: resourceName, cwd } = saved.options
  if (!old || !project || !interfaceChanged(project, old.loaded)) return
  const loaded = loadInterface(project)
  /* 顶层就没读进来（正写到一半、语法错）：宁可让 run 报错，也不拿旧内容跑出一个假结果 */
  const broken = loaded.version === null && !loaded.controllers.length

  /* 设备还连在旧声明上：热键映射、附加资源、agent 环境都得跟它一致，新声明等重连再用 */
  const isLive = (c: { name: string }): boolean => c.name === old.controllerName
  const live = old.loaded.controllers.filter(isLive)
  const redeclared = !broken && JSON.stringify(loaded.controllers.filter(isLive)) !== JSON.stringify(live)
  const { dir } = old.loaded
  /* 主文件换了目录时，旧声明里的相对路径仍按原来的目录算 */
  const kept = !dir || dir === loaded.dir ? live
    : live.map((c) => ({ ...c, attachResourcePath: c.attachResourcePath?.map((p) => resolve(dir, p)) }))
  loaded.controllers = [...kept, ...loaded.controllers.filter((c) => !isLive(c))]

  const resource = resolveResourcePaths(loaded, old.controllerName ?? undefined, resourceName, cwd)
  /* import 文件坏了只算告警：不说出来，任务和选项会整段消失而 run 照跑 */
  resource.notes = projectNotes({ loaded, resource })
  if (redeclared) {
    resource.notes.push('接口文件里控制器 ' + String(old.controllerName) + ' 的声明已改，当前连接仍用旧声明：重新 connect --project 才生效')
  }
  const stale = projectNotes(old)
  saved.state = {
    ...saved.state,
    plan: { ...old, loaded, resource, error: broken ? '接口文件改动后无法使用：' + (loaded.problems[0]?.message ?? '内容为空') : undefined },
    notes: [...(saved.state.notes ?? []).filter((n) => !stale.includes(n)), ...resource.notes],
  }
}

export function currentSession(client: DaemonClient): SessionState | undefined {
  const saved = sessions.get(client)
  if (!saved) return undefined
  const stats = client.stats()
  if (stats.alive && stats.restarts === saved.generation) {
    refreshPlan(saved)
    return saved.state
  }
  sessions.delete(client)
  return undefined
}

export async function disconnectSession(client: DaemonClient): ReturnType<typeof disconnect> {
  const r = await disconnect(client).catch((e: unknown) => { sessions.delete(client); throw e })
  /* 任务停不下来时没有断开，连接还在 */
  if (r.ok) sessions.delete(client)
  return r
}

async function reconnect(client: DaemonClient, options: SessionOptions, args: Record<string, unknown>, plan?: ProjectPlan, notes?: string[]): Promise<SessionState> {
  // 在真正重建控制器时失效。规划失败并未触碰原控制器。
  const previous = sessions.get(client)
  sessions.delete(client)
  const conn = await connect(client, args)
  if (conn.ok === false && conn.code === 'RUN_BUSY') {
    // daemon 在重建前就拒绝了请求。保留原来的 generation，让重启后的会话仍会失效。
    if (previous && !sessions.has(client)) sessions.set(client, previous)
    throw new SessionError(conn.error ?? '任务运行中，无法重新连接', conn.code)
  }
  if (conn.ok === false) throw new SessionError(conn.error ?? '连接失败', 'CONNECT_FAILED')
  const state: SessionState = {
    connected: true, session: conn.session ?? null,
    ...(plan ? { plan, notes } : {}),
    ...(conn.streamStopped === true ? { streamStopped: true } : {}),
  }
  const { project, resource, cwd } = options
  sessions.set(client, { state, options: { project, resource, cwd }, generation: client.stats().restarts })
  return state
}

export class SessionError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'SessionError'
  }
}

/** 需要设备时连一次；项目模式下先规划控制器再连（拒绝猜设备）。 */
export async function ensureSession(client: DaemonClient, o: SessionOptions): Promise<SessionState> {
  if (!o.project && !o.kind) return { connected: false }

  if (o.project) {
    /* pretask 要先于 planProject 的设备扫描：'启动模拟器'类 pretask 跑完设备才出现，
     * 排在扫描之后冷启动永远跑不到（P0-2）。过滤所需的 controller / resource 名都能离线推出来
     * （controller 覆盖或第一个声明；resource 覆盖或第一个），不需要先扫设备。 */
    const preNotes: string[] = []
    if (o.pretask === true) {
      const loaded = loadInterface(o.project)
      if (!loaded.file) throw new SessionError(loaded.problems[0]?.message ?? '未找到 interface.json', 'PLAN_FAILED')
      const pre = await runPretasks({
        loaded,
        controllerName: o.controller ?? loaded.controllers[0]?.name ?? null,
        resourceName: o.resource ?? loaded.resources[0]?.name ?? null,
        ...(o.optionCases ? { optionCases: o.optionCases } : {}),
        ...(o.optionFields ? { optionFields: o.optionFields } : {}),
      })
      preNotes.push(...pre.notes, ...pre.warns.map((w) => 'pretask 警告：' + w))
      if (!pre.ok && pre.error) throw new SessionError(pre.error.message, pre.error.code)
    }
    const planned = await planProject(client, o.project, {
      controller: o.controller,
      hwnd: o.hwnd,
      address: o.address,
      resource: o.resource,
      manualTarget: o.target ?? undefined,
      ...(o.cwd ? { cwd: o.cwd } : {}),
    })
    if (!planned.plan) throw new SessionError(planned.error ?? '控制器规划失败', 'PLAN_FAILED')
    if (!planned.plan.ok) {
      const cands = (planned.plan.candidates ?? []).map((d) => d.name || d.id).slice(0, 10)
      throw new SessionError(
        planned.plan.error + (cands.length ? '（候选：' + cands.join(' / ') + '）' : ''),
        planned.plan.code || 'PLAN_FAILED',
      )
    }
    if (planned.resource?.error) {
      throw new SessionError(planned.resource.error, 'RESOURCE_NOT_FOUND')
    }
    /* pretask 的位置是契约的一部分：PI 要求它在**连接 Controller 之前**跑完，非零退出即中止启动。
     * 放到 connect 之后就不再是同一件事（控制器已经建出来了）。 */
    return reconnect(client, o, { ...planned.plan.connect }, planned,
      [...(planned.plan.notes ?? []), ...projectNotes(planned), ...preNotes])
  }

  const target = o.target ?? (o.kind === 'adb' ? o.address : undefined)
  return reconnect(client, o, {
    kind: o.kind,
    ...(target ? { target } : {}),
    ...(o.shortSide ? { shortSide: o.shortSide } : {}),
    ...(o.longSide ? { longSide: o.longSide } : {}),
    ...(o.rawSize ? { rawSize: true } : {}),
  })
}

/**
 * 离线资源解析：只读 interface.json 拿资源目录，不扫设备、不连接。
 *
 * 为什么需要它：从关键帧库留存帧裁模板这条动线**不需要设备**（这正是"不可复现状态"的意义——
 * 设备早已不在那个画面上）。但自匹配要加载资源，而资源声明在项目里。项目此刻只是资源的
 * 来源，不是连接的对象，所以走 interface 的规划函数而不走 planProject（后者要扫设备）。
 *
 * 返回的是**整条链**（`resource.path[]` 按序叠加，末尾追加当前控制器的 `attach_resource_path`），
 * 与在线规划同一份 `resolveResourcePaths`：只写 `resource.path` 会让 attach 进来的一段凭空消失。
 */
export function offlineResource(
  project: string,
  controller?: string,
  resource?: string,
  /** `--resource` 相对路径的解析基准（CLI 的 --cwd） */
  cwd?: string,
): { paths: string[]; names: string[]; selected: string | null; controllerName: string | null; error?: string } {
  const loaded = loadInterface(project)
  if (!loaded.file) {
    return {
      paths: [], names: [], selected: null, controllerName: null,
      error: loaded.problems[0]?.message ?? '未找到 interface.json',
    }
  }
  const controllerName = controller ?? loaded.controllers[0]?.name ?? null
  const plan = resolveResourcePaths(loaded, controllerName ?? undefined, resource, cwd)
  /* --resource 名字没匹配上且不是目录：离线路径同样拒绝（自匹配拿错资源集，
   * 裁出来的模板整个不对）。 */
  if (plan.error) return { paths: [], names: [], selected: null, controllerName, error: plan.error }
  return { paths: plan.paths, names: plan.names, selected: plan.selected, controllerName }
}

/**
 * 连接结果的行渲染（human 输出与 --json 共用一份事实）。
 * `verbose=false` 时压制 `note:` 行（多资源选择、连接来源等建议性说明）——
 * 一次性命令每条都打同一串 note 是噪音；事实行（已连接/分辨率/资源路径）不受门控。
 */
export function describeSession(s: SessionState, verbose = false): string[] {
  const lines: string[] = []
  if (!s.connected) return lines
  const sess = s.session ?? {}
  lines.push(
    '已连接：' + String(sess.kind ?? '?') + ' ' + String(sess.target ?? '') +
      (sess.name ? ' (' + String(sess.name) + ')' : ''),
  )
  const res = sess.resolution as { w?: number; h?: number } | null | undefined
  if (res && res.w) lines.push('  分辨率：' + res.w + 'x' + res.h)
  if (s.plan) {
    lines.push('  控制器：' + s.plan.controllerName + '（来自 interface.json）')
    if (s.plan.resource?.paths.length) lines.push('  资源：' + s.plan.resource.paths.join(' , '))
  }
  if (verbose) for (const n of s.notes ?? []) lines.push('  note: ' + n)
  return lines
}
