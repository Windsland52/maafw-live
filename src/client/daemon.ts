/**
 * MaaFramework 设备 daemon 的客户端（本仓库唯一实现）。
 *
 * daemon 是 `daemon/framed.mjs`：一个独立子进程，经 stdin/stdout 说 JSON 行协议，持有
 * Controller / Resource / Tasker、帧流与环形缓冲。本模块负责 spawn、请求应答配对、超时硬杀
 * 自愈、原生 stderr 日志环、以及帧/事件汇聚——CLI 命令、`maafw-live repl`、宿主插件与任何 headless
 * harness 都用它，避免每个消费者各写一遍同一套管道。
 *
 * 两条不变量：
 *  - 一个 DaemonClient = 一个 daemon 子进程 = 一个设备会话（同一台设备同一时刻只能有一个）。
 *  - 调用超时即认为 daemon 卡死（maa-node 的 wait() 可能同步阻塞 worker），kill 后下次调用自动重生。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { CLEANUP_WAIT_MS, PING_WAIT_MS } from '../runtime/budget.js'

/** daemon 调用失败的稳定标识：调用方与 JSON 消费方据此区分"任务超时 / 调用等待超时 / daemon 无响应"。 */
export type DaemonCallErrorCode =
  | 'CALL_TIMEOUT_ALIVE'
  | 'CALL_TIMEOUT_RESTARTED'
  | 'DAEMON_EXIT'
  | 'SEND_FAILED'

export class DaemonCallError extends Error {
  constructor(message: string, readonly code: DaemonCallErrorCode, readonly cmd?: string) {
    super(message)
    this.name = 'DaemonCallError'
  }
}

/** 帧元数据（像素默认不出 daemon；预览帧落盘后给路径）。 */
export interface FrameMeta {
  seq: number
  t: number
  diff?: number
  w?: number
  h?: number
  preview?: string
}

/** 帧流事件：画面变化/稳定，以及 Tasker 的节点级消息（按帧序对齐）。 */
export interface StreamEvent {
  type: string
  seq?: number
  t: number
  diff?: number
  node?: string | null
  msg?: string
  id?: number | string | null
}

export interface DaemonEvents {
  frames: FrameMeta[]
  events: StreamEvent[]
  /** 流级异常与通知：`stream_error`（设备掉线等）与 `stream_stopped`（控制器销毁导致流被停） */
  errors: string[]
  logs: string[]
  /** 最新预览帧路径（daemon 收到 init 的 runDir 后写入 runDir/preview.png） */
  preview: string | null
}

/**
 * daemon 推送的消息种类。`subscribe` 的回调按种类拿不同载荷：
 * `frame` → FrameMeta、`event` → StreamEvent、`stream_error` → 错误文本、`stream_stopped` → 停流原因。
 */
export type DaemonMessageKind = 'frame' | 'event' | 'stream_error' | 'stream_stopped'

/** `init` 的回执：daemon 身份与落点（客户端 spawn 后立刻握手的那一次）。 */
export interface DaemonInit {
  previewPath: string | null
  daemonId: string
  framesDir: string
  kfQuota: number
}

/**
 * 握手结果。**失败不抛异常**：老实现用 `id:-1` 发出去就不管，回执在分发链里被丢弃，
 * init 失败无从得知；现在如实回报，同时不把"daemon 不回 init"变成调用方的致命错误
 * （协议要求每条请求都有应答，但客户端不该因为对方没回一条就全盘不进）。
 */
export type DaemonInitResult = { ok: true; data: DaemonInit } | { ok: false; error: string }

export interface DaemonClient {
  readonly events: DaemonEvents
  /** spawn 后那次 `init` 握手的回执（framesDir / daemonId / kfQuota）；需要时才会 spawn daemon。 */
  init(): Promise<DaemonInitResult>
  /** 发一条命令并等应答；超时会硬杀 daemon（下次调用自动重生）。 */
  call<T = unknown>(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  /** daemon stderr + 非 JSON stdout 行（maa 原生日志，识别失败根因常在这）。 */
  logTail(n?: number): string[]
  /** 订阅帧/事件/流错误/流停止；返回退订函数。 */
  subscribe(kind: DaemonMessageKind, cb: (message: unknown) => void): () => void
  stats(): { calls: number; restarts: number; alive: boolean; pid: number | null; daemonPath: string }
  /** 停流 + 断开 + 结束子进程。 */
  close(): void
}

export interface SpawnOptions {
  /** 预览帧与临时产物的目录；默认 `MAAFW_LIVE_RUN_DIR`，否则 ~/.maafw-live */
  runDir?: string
  /** 显式 daemon 路径；默认包内 lib/daemon/framed.mjs，可用 MAA_DAEMON 覆盖 */
  daemonPath?: string
  /** 默认调用超时 */
  timeoutMs?: number
  /** 关键帧库磁盘配额（字节，>0 生效；缺省 1GiB，daemon 侧 env MAAFW_KF_QUOTA_BYTES 亦可覆盖） */
  kfQuotaBytes?: number
}

const CAP = { frames: 2000, events: 2000, logs: 400 }
/** MuMu 自带的截图与触控库每个触点都打一组坐标，一次滑动上百行，会把失败原因挤出日志尾部 */
const TOUCH_NOISE = /^\s*(x: -?\d+, y: -?\d+, width: \d+|after convert, x_point: )/
const DEFAULT_TIMEOUT = 30000

/** daemon 预览 / 临时产物目录：`MAAFW_LIVE_RUN_DIR` 覆盖默认 `~/.maafw-live`（测试与验收必须覆盖）。 */
export function defaultRunDir(): string {
  const override = process.env.MAAFW_LIVE_RUN_DIR
  return override && override !== '' ? override : join(homedir(), '.maafw-live')
}

/** 定位 daemon 脚本：显式参数 → MAA_DAEMON → 包内 lib/daemon/framed.mjs。 */
export function resolveDaemonPath(explicit?: string): string {
  const candidates = [explicit, process.env.MAA_DAEMON, fileURLToPath(new URL('../daemon/framed.mjs', import.meta.url))]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  throw new Error('找不到 daemon 脚本，候选：' + candidates.filter(Boolean).join(' | '))
}

function push<T>(list: T[], item: T, cap: number): void {
  list.push(item)
  if (list.length > cap) list.splice(0, list.length - cap)
}

/** 错误对象 → 一行文本（抛出来的形态不可控：Error、字符串、别的什么都有可能） */
const message = (e: unknown): string => String((e as Error)?.message ?? e)

export function spawnDaemon(options: SpawnOptions = {}): DaemonClient {
  const daemonPath = resolveDaemonPath(options.daemonPath)
  const runDir = options.runDir ?? defaultRunDir()
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT
  const kfQuotaBytes = options.kfQuotaBytes

  const events: DaemonEvents = { frames: [], events: [], errors: [], logs: [], preview: null }
  const listeners = new Map<DaemonMessageKind, Set<(m: unknown) => void>>()
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  let child: ChildProcess | null = null
  let exited = false
  let reqId = 0
  let calls = 0
  let restarts = 0
  /** 当前这次 spawn 的 init 握手（daemon 重启会换新的一条） */
  let initResult: Promise<DaemonInitResult> | null = null

  const emit = (kind: DaemonMessageKind, message: unknown): void => {
    for (const cb of listeners.get(kind) ?? []) {
      try { cb(message) } catch { /* 订阅者的异常不能拖垮客户端 */ }
    }
  }

  const log = (line: string): void => { if (line.trim() && !TOUCH_NOISE.test(line)) push(events.logs, line, CAP.logs) }

  const wire = (c: ChildProcess): void => {
    const rl = readline.createInterface({ input: c.stdout!, crlfDelay: Infinity })
    rl.on('line', (line: string) => {
      let m: Record<string, unknown>
      try {
        m = JSON.parse(line) as Record<string, unknown>
      } catch {
        /* 非 JSON 行 = maa 原生日志 */
        log(line)
        return
      }
      const kind = String(m.kind ?? '')
      if (kind === 'reply') {
        lastReplyAt = Date.now()
        const id = Number(m.id)
        const p = pending.get(id)
        if (!p) return
        pending.delete(id)
        clearTimeout(p.timer)
        if (m.ok === false) p.reject(new Error(String(m.error ?? 'daemon error')))
        else p.resolve(m.data)
      } else if (kind === 'frame') {
        const meta = m.meta as FrameMeta
        push(events.frames, meta, CAP.frames)
        if (typeof m.preview === 'string') events.preview = m.preview
        else if (meta && typeof meta.preview === 'string') events.preview = meta.preview
        emit('frame', meta)
      } else if (kind === 'event') {
        const ev = m.ev as StreamEvent
        push(events.events, ev, CAP.events)
        emit('event', ev)
      } else if (kind === 'stream_error') {
        push(events.errors, String(m.error ?? ''), CAP.logs)
        emit('stream_error', m.error)
      } else if (kind === 'stream_stopped') {
        /* daemon 在控制器被销毁（connect 会重建）时主动停流并推这条：它是"你盯着的流没了"的通知，
         * 必须进错误环 + 推给订阅者。曾经只发了不收，调用方只能从 connect 回执间接推断。 */
        push(events.errors, '帧流已停止：' + String(m.reason ?? ''), CAP.logs)
        emit('stream_stopped', m.reason)
      }
    })
    if (c.stderr) readline.createInterface({ input: c.stderr, crlfDelay: Infinity }).on('line', log)
    c.on('error', (e: Error) => push(events.errors, 'child error: ' + e.message, CAP.logs))
    c.on('exit', (code: number | null) => {
      exited = true
      for (const [, p] of pending) {
        clearTimeout(p.timer)
        p.reject(new DaemonCallError('daemon 已退出 (code=' + code + ')，会话失效，请重新 connect', 'DAEMON_EXIT'))
      }
      pending.clear()
    })
  }

  /**
   * spawn 后立刻发 init 并等回执：daemon 身份与落点是宿主真需要的东西（面板要 framesDir、
   * 配额要 kfQuota 才能提前提示），而失败也必须可见——旧实现用 id=-1 发了就不管，
   * 回执被分发链当"未知 id"丢弃，init 失败（比如 runDir 建不出来）完全无从得知。
   * 与 `call` 共用同一条 stdin 管道，所以 init 一定排在后续请求之前。
   */
  const handshake = (c: ChildProcess): Promise<DaemonInitResult> =>
    new Promise<DaemonInitResult>((resolve) => {
      const id = ++reqId
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve({ ok: false, error: 'init 无应答（' + defaultTimeout + 'ms）：对方可能不是本协议的实现' })
      }, defaultTimeout)
      pending.set(id, {
        resolve: (d) => resolve({ ok: true, data: d as DaemonInit }),
        reject: (e) => resolve({ ok: false, error: e.message }),
        timer,
      })
      try {
        c.stdin!.write(JSON.stringify({ id, cmd: 'init', runDir, ...(kfQuotaBytes ? { kfQuotaBytes } : {}) }) + '\n')
      } catch (e) {
        /* spawn 到写入之间子进程就死了 → write 同步抛（EPIPE）。这条也要落到 {ok:false}，
         * 否则 init() 会 reject，而它的契约是"失败如实回报，不抛"。 */
        clearTimeout(timer)
        pending.delete(id)
        resolve({ ok: false, error: 'init 发送失败：' + message(e) })
      }
    })

  const ensure = (): ChildProcess => {
    if (child && !exited) return child
    if (child) restarts += 1
    child = spawn(process.execPath, [daemonPath, '--child'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    exited = false
    wire(child)
    initResult = handshake(child).then((r) => {
      if (!r.ok) push(events.errors, 'init 失败：' + r.error, CAP.logs)
      return r
    })
    return child
  }

  const kill = (): void => {
    if (!child) return
    try { child.kill() } catch { /* ignore */ }
  }

  /* 任意回执到达的时间戳：超时判活用。回复来了=事件循环在转=daemon 没死，
   * 哪怕这条回复不是超时那条调用的。 */
  let lastReplyAt = 0

  /**
   * 超时后的活性探针（设计审查 P0-1）：以前超时即 kill()，REPL / 命名会话里设备连接、
   * 事件环、L0 热缓存（还没升格的不可复现状态）一起陪葬。现在先问 ping——应答说明
   * daemon 活着只是这条调用慢，只失败该次调用；不应答才按"卡死"硬杀重生。
   * 3s 窗：本地管道应答应在毫秒级，3s 已经足够区分"活着但慢"和"事件循环死了"。
   */
  const probeAlive = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const c = child
      if (!c || exited) { resolve(false); return }
      const mark = lastReplyAt
      const id = ++reqId
      const timer = setTimeout(() => {
        pending.delete(id)
        /* 超时窗内任何回执都算活着（ping 排在大消息后面时，先到的回执同样是证据） */
        resolve(lastReplyAt > mark)
      }, PING_WAIT_MS)
      pending.set(id, { resolve: () => { clearTimeout(timer); resolve(true) }, reject: () => { clearTimeout(timer); resolve(lastReplyAt > mark) }, timer })
      try {
        c.stdin!.write(JSON.stringify({ id, cmd: 'ping' }) + '\n')
      } catch { resolve(false) }
    })

  const call = <T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = defaultTimeout): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let c: ChildProcess
      try {
        c = ensure()
      } catch (e) {
        reject(e as Error)
        return
      }
      const id = ++reqId
      calls += 1
      const timer = setTimeout(() => {
        pending.delete(id)
        /* 先探活再定生死：ping 有应答 = daemon 活着只是这条调用超了，只失败该次调用
         * （调用方侧的超时，比如 reco 例数多算得慢）；ping 也没应答才按卡死硬杀。 */
        void probeAlive().then((alive) => {
          if (alive) {
            reject(new DaemonCallError('daemon 调用超时：' + cmd + '（' + timeoutMs +
              'ms 无应答，daemon 仍可应答、进程保留——只是这条调用超了；在跑的任务未受影响，会话无需重连）',
              'CALL_TIMEOUT_ALIVE', cmd))
          } else {
            /* 卡死自愈：事件循环死了（maa-node 的 wait() 可能同步阻塞），硬杀，下次调用自动重生 */
            kill()
            reject(new DaemonCallError('daemon 调用超时：' + cmd + '（' + timeoutMs +
              'ms 无应答，且 ping 探活失败，已重启 daemon，会话需重新 connect）',
              'CALL_TIMEOUT_RESTARTED', cmd))
          }
        })
      }, timeoutMs)
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      try {
        c.stdin!.write(JSON.stringify({ id, cmd, ...args }) + '\n')
      } catch (e) {
        /* 子进程在 spawn 与写入之间就死了 → write 同步抛（EPIPE）。报成可读的失败，
         * 别把 ERR_STREAM_DESTROYED 直接甩给调用方。 */
        clearTimeout(timer)
        pending.delete(id)
        reject(new DaemonCallError('daemon 请求发送失败（' + cmd + '）：' + message(e), 'SEND_FAILED', cmd))
      }
    })

  return {
    events,
    call,
    init() {
      ensure()
      return initResult ?? Promise.resolve({ ok: false, error: '尚未 spawn daemon' })
    },
    logTail(n = 60) { return events.logs.slice(-n) },
    subscribe(kind, cb) {
      const set = listeners.get(kind) ?? new Set()
      set.add(cb)
      listeners.set(kind, set)
      return () => { set.delete(cb) }
    },
    stats: () => ({ calls, restarts, alive: !exited && child !== null, pid: child?.pid ?? null, daemonPath }),
    close() {
      if (!child) return
      try { child.stdin!.write(JSON.stringify({ id: -1, cmd: 'shutdown' }) + '\n') } catch { /* ignore */ }
      const dying = child
      setTimeout(() => { try { dying.kill() } catch { /* ignore */ } }, CLEANUP_WAIT_MS).unref()
    },
  }
}
