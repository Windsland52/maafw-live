/**
 * 命名会话（`repl --session <name>`）的 IPC 面。
 *
 * 为什么需要它（本仓 G12）：daemon 连接是**进程态**——帧流、L0 热缓存、事件环都活在
 * repl 会话里，而一次性命令退出即销毁。此前想跨命令复用，只能自建常驻驱动
 * （`repl-driver.mjs` 那种：spawn 一个 repl、持续喂 stdin、把 stdout 落盘、再读文件）。
 * 每个使用者都重写一遍同一套东西，且各有各的坑（stdin 不是管道、shim 引号、EOF 即退出）。
 *
 * 这里把那条驱动收进工具本体：`--session <name>` 首次调用时**脱离父进程**起一个常驻
 * repl（daemon 随之长活），后续同 name 的调用把命令行经命名管道送进去、把回执读回来。
 *
 * 三个设计约束（都是踩过的坑，不是偏好）：
 *
 * ① **不能用 stdin 喂**：PowerShell 没法把命名管道当 stdin 递给子进程（本仓
 *    `.live/repl-driver.mjs` 头注释记的就是这条）。所以常驻进程走 `--session-serve`
 *    从**命名管道**读命令，而不是从 stdin。
 *
 * ② **必须脱离父进程**：常驻进程若挂在调用方的作业对象下，父命令一退就被一起收走，
 *    第二次调用就找不到会话了。Windows 上用 detached + unref。
 *
 * ③ **回执要有边界**：管道是字节流，多行回执之间必须能切分。用「一行一条 JSON 信封」，
 *    每条命令带 id，调用方读到自己的 id 为止——不靠 sleep 猜，也不靠读空判断。
 *
 * 命名空间按 **用户 + 会话名** 隔离，会话名做白名单清洗（它要进文件路径与管道名，
 * 不能让 `..` 或路径分隔符穿过去）。
 */
import { createServer, connect, type Server, type Socket } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { cliPackage } from '../pkg.js'
import { EXIT, fail, type CommandResult } from '../protocol.js'
import { clampWaitMs } from './budget.js'
import { beginHostRun, endHostRun } from './host-run.js'

/** 会话名白名单：字母数字与 `-` `_`，1..48 字符。要进管道名与文件路径，必须收紧。 */
export function validSessionName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,48}$/.test(name)
}

/** 会话目录：`~/.maafw-live/sessions/<name>/`（与 frames 同级，都是本工具的本地状态）。 */
export function sessionDir(name: string): string {
  if (!validSessionName(name)) throw new Error('非法会话名')
  return join(homedir(), '.maafw-live', 'sessions', name)
}

/** Windows 命名管道名；其它平台用 Unix domain socket 文件（同一份代码，两个平台都能跑）。
 *
 * ⚠️ 返回 Unix socket **路径**时会落在 `sessionDir(name)/sock` 下，所以调用方必须先确保
 * 该目录存在（`ensureSessionDir`）——`listen()` 对不存在的父目录直接 ENOENT。
 * Windows 命名管道在 `\\.\pipe\` 命名空间里，与文件系统无关，不需要建目录。 */
export function sessionPipePath(name: string): string {
    if (process.platform === 'win32') return `\\\\.\\pipe\\maafw-live-${name}`
    return join(sessionDir(name), 'sock')
}

/** 平台无关的"管道父目录就绪"：Windows 上是空操作（命名管道不走文件系统）。 */
export function ensureSessionDir(name: string): void {
    if (process.platform === 'win32') return
    mkdirSync(sessionDir(name), { recursive: true })
}

export interface SessionMeta {
    name: string
    pid: number
    pipe: string
    startedAt: string
    /** 起会话时给的连接参数，便于诊断"为什么这条会话连的是别的设备" */
    connectArgs: Record<string, unknown>
    /** 起会话的 CLI 版本（npm test / npm install 升级后老会话仍跑旧 lib，版本钉进 meta 让"混版"可见） */
    cliVersion?: string
    /** 每次启动重新分配。强制收尾前用它验证 PID 仍属于这次启动。 */
    instanceId?: string
}

export function sessionMetaPath(name: string): string {
    return join(sessionDir(name), 'meta.json')
}

export function readSessionMeta(name: string): SessionMeta | null {
    const p = sessionMetaPath(name)
    if (!existsSync(p)) return null
    try {
        const meta = JSON.parse(readFileSync(p, 'utf8')) as SessionMeta
        if (meta?.name !== name || meta.pipe !== sessionPipePath(name) || !Number.isSafeInteger(meta.pid) || meta.pid <= 0 ||
            typeof meta.startedAt !== 'string' || !meta.startedAt ||
            (meta.instanceId !== undefined && (typeof meta.instanceId !== 'string' || !/^[a-f0-9-]{36}$/.test(meta.instanceId))) ||
            !meta.connectArgs || typeof meta.connectArgs !== 'object' || Array.isArray(meta.connectArgs)) return null
        return meta
    } catch {
        return null
    }
}

/** 只有没有记录时才允许创建会话。损坏的记录可能仍对应一个运行中的进程。 */
export function lookupSession(name: string): { meta: SessionMeta | null; failure?: CommandResult } {
    const meta = readSessionMeta(name)
    if (meta || !existsSync(sessionMetaPath(name))) return { meta }
    return { meta, failure: fail('SESSION_META_INVALID', '会话记录无法读取或内容无效，已保留原文件',
        '请检查 ' + sessionMetaPath(name), EXIT.FAIL) }
}

/** 进程还活着吗（`process.kill(pid, 0)` 不真发信号，只做存在性检查）。 */
export function pidAlive(pid: number): boolean {
    if (!Number.isFinite(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (e) {
        /* EPERM = 进程存在但没权限发信号，仍算活着；ESRCH 才是没了 */
        return (e as NodeJS.ErrnoException).code === 'EPERM'
    }
}

/** 一条命令的请求/回执信封。`lines` 是 repl 该命令打出的全部输出行（按序）。
 *
 * 协议 v2：请求可以是 `line`（旧，走 REPL 行解释器）或 `exec`（argv，走 dispatchArgv
 * 拿到结构化 CommandResult）——信封丢结构化结果（`--session` 下 `--json` 只剩 {name,pid}）
 * 就是因为只有 line 这条路。 */
export interface ServeRequest {
    id: number
    /** 缺省按 line 处理（兼容旧调用方） */
    kind?: 'line' | 'exec'
    line?: string
    argv?: string[]
    /** exec 中解析相对路径的基准，省略时保持常驻端的工作目录。 */
    cwd?: string
    instanceId?: string
}
export interface ServeReply {
    id: number
    /** 协议 v2：带结构化 `result` 的回执。旧调用方按字段缺失兼容。 */
    v?: 2
    ok: boolean
    lines: string[]
    /** 稳定错误标识（如 SESSION_BUSY）；exec 请求同时会在 result.error.code 里给一份 */
    code?: string
    error?: string
    /** exec 请求的结构化结果（v2）；line 请求没有这个字段 */
    result?: CommandResult
    /** `quit`/`exit` 之后常驻进程会自行收尾 */
    closing?: boolean
}

/** 常驻侧回执的**调用方可见部分**：`lines` 由服务端从已收集的输出填，调用方不必传
 * （显式给 `lines: []` 也不报错——服务端一律以自己的缓冲为准，避免两处都以为自己说了算）。 */
export interface ServeReplyInput {
    ok: boolean
    lines?: string[]
    /** 稳定错误标识（如 SESSION_BUSY） */
    code?: string
    error?: string
    /** exec 请求的结构化结果（v2） */
    result?: CommandResult
    /** `quit`/`exit` 之后常驻进程会自行收尾 */
    closing?: boolean
    /** 回执发出后仍占住 exclusive，直到该 Promise 结束（line `run` 提交后任务仍在跑）。不写入管道。 */
    occupy?: Promise<unknown>
}

/**
 * 命名会话的请求并发类别。分类必须发生在命令执行**之前**：
 * - exclusive：独占设备会话。已有独占命令在跑时立即 SESSION_BUSY，不排队。
 * - control：停止类控制，长命令期间也走独立通道（仍用同一会话/控制器）。
 * - observe：只读缓存观测，可与长命令并行。
 */
export type SessionRequestClass = 'exclusive' | 'control' | 'observe'

/** 常驻侧回调：每条请求各自拿自己的输出缓冲（`out`），不再有全局 current/buffer 回执槽。 */
export interface SessionServerHandlers {
    classify(req: ServeRequest): SessionRequestClass | Promise<SessionRequestClass>
    onLine(line: string, reply: (r: ServeReplyInput) => void, out: (line: string) => void): void
    onExec?(argv: string[], reply: (r: ServeReplyInput) => void, out: (line: string) => void, cwd?: string): void
}

/**
 * 常驻侧：每条请求独立 socket / id / 输出缓冲 / 完成状态。
 *
 * 旧实现只有一个 `current` + 全局 `buffer` + FIFO 队列：`run --timeout 0` 这类长命令
 * 不返回时，后面的 stop 也只能排队——于是"停止"永远要等任务自己结束，等于没有停止通道。
 * 现在按命令与参数分类：
 *   - control（stop / REPL quit·exit）走独立通道，立即执行；
 *   - observe（缓存帧/事件/状态）并行执行，但只能读缓存、不得隐式连接或起新控制器任务；
 *   - exclusive 忙时明确拒绝（SESSION_BUSY），不排队——排队到前一条结束后才执行，
 *     会让调用方在无人知情时迟到执行一个动作/任务。
 * 异步尾巴（旧 line 路径的 `run 完成…`）仍归会话级 unclaimed 队列，只随下一条
 * line/exclusive 回执出现，不串进并行的观测回执。
 */
export class SessionServer {
    private server: Server | null = null
    private readonly sockets = new Set<Socket>()
    private readonly active = new Set<ActiveRequest>()
    /** 当前正在执行的那一条 exclusive 请求（只允许一条；control/observe 不占这个槽） */
    private exclusive: ActiveRequest | null = null
    /** 启动横幅：第一条请求（不论类别）领取一次 */
    private readonly startup: string[] = []
    /** 旧 line 异步命令的迟到输出：只归下一条 line/exclusive，不串给观测 */
    private readonly unclaimed: string[] = []

    constructor(private readonly handlers: SessionServerHandlers, private readonly instanceId?: string) {}

    /** 连接横幅等：第一条命令领取一次，与异步收尾分属两个队列。 */
    pushStartup(line: string): void {
        this.startup.push(line)
        if (this.startup.length > 200) this.startup.splice(0, this.startup.length - 200)
    }

    private pushUnclaimed(line: string): void {
        this.unclaimed.push(line)
        if (this.unclaimed.length > 200) this.unclaimed.splice(0, this.unclaimed.length - 200)
    }

    /** 每条请求自己的输出槽；回执之后才到的输出进会话级待认领队列（异步尾巴）。 */
    private outFor(req: ActiveRequest): (line: string) => void {
        return (line: string): void => {
            if (req.replied) this.pushUnclaimed(line)
            else req.buffer.push(line)
        }
    }

    private reply(req: ActiveRequest, r: ServeReplyInput): void {
        if (req.replied) return
        req.replied = true
        const payload: ServeReply = {
            id: req.id, v: 2, ok: r.ok,
            ...(r.code ? { code: r.code } : {}),
            ...(r.error ? { error: r.error } : {}),
            ...(r.closing ? { closing: true } : {}),
            ...(r.result ? { result: r.result } : {}),
            /* 一律以服务端缓冲为准：调用方给的 lines 只是形状占位，不能覆盖实际输出 */
            lines: req.buffer,
        }
        if (!req.closed && !req.socket.destroyed) {
            try {
                req.socket.write(JSON.stringify(payload) + '\n')
            } catch {
                /* 调用方可能已断开（超时先走），不影响会话继续 */
            }
        }
        /* line `run` 立即回「已提交」，但独占槽要等到任务 Promise 结束才放：
         * 否则交互式 `repl --session` 的 line 路径会在 daemon 仍在跑时放行 click。 */
        if (this.exclusive === req) {
            const occupy = r.occupy
            const held = req
            const release = (): void => {
                if (this.exclusive === held) this.exclusive = null
                endHostRun(held.hostRunId)
            }
            if (occupy) {
                void Promise.resolve(occupy).finally(release)
            } else {
                release()
            }
        }
        this.active.delete(req)
    }

    /** exclusive 忙时的明确拒绝：不排队、不静默拖到前一条结束再执行。 */
    private rejectBusy(req: ServeRequest, socket: Socket): void {
        const msg = '会话忙：另一条独占命令正在执行（id=' + String(this.exclusive?.id ?? '?') +
            '）。stop / quit 与缓存观测可并行；其它命令请等它结束或先 stop。'
        const hint = '先 maafw-live stop --session <name> 停掉在跑任务；仍占槽再用 repl --session <name> --session-stop 收掉会话；观测可试 frame status / events'
        const payload: ServeReply = req.kind === 'exec'
            ? {
                id: req.id, v: 2, ok: false, code: 'SESSION_BUSY', error: msg,
                lines: [],
                result: fail('SESSION_BUSY', msg, hint, EXIT.FAIL),
            }
            : { id: req.id, v: 2, ok: false, code: 'SESSION_BUSY', error: msg, lines: [] }
        try {
            socket.write(JSON.stringify(payload) + '\n')
        } catch {
            /* 调用方已断开 */
        }
    }

    private async handle(req: ServeRequest, socket: Socket): Promise<void> {
        if (req.instanceId && req.instanceId !== this.instanceId) {
            const error = '会话已经切换，请重新获取会话状态'
            socket.write(JSON.stringify({ id: req.id, ok: false, lines: [], error,
                result: fail('SESSION_CHANGED', error, undefined, EXIT.FAIL) }) + '\n')
            return
        }
        let klass: SessionRequestClass = 'exclusive'
        try {
            klass = await this.handlers.classify(req)
        } catch {
            /* 分类失败按未知命令保守处理：独占、忙时拒绝 */
            klass = 'exclusive'
        }
        if (klass === 'exclusive' && this.exclusive) {
            this.rejectBusy(req, socket)
            return
        }
        const active: ActiveRequest = {
            id: req.id, socket, buffer: [], replied: false, closed: false, klass,
        }
        this.active.add(active)
        if (klass === 'exclusive') {
            this.exclusive = active
            /* run 在 ensureSession 期间也要能被 stop 取消：身份在独占请求进入时就分配。 */
            active.hostRunId = beginHostRun()
        }
        /* 启动横幅给第一条请求；异步尾巴只给 line/exclusive（观测/控制回执不掺旧任务输出） */
        if (this.startup.length) active.buffer.push(...this.startup.splice(0, this.startup.length))
        if (klass === 'exclusive' || (req.kind !== 'exec' && klass !== 'observe')) {
            if (this.unclaimed.length) active.buffer.push(...this.unclaimed.splice(0, this.unclaimed.length))
        }
        const finish = (r: ServeReplyInput): void => this.reply(active, r)
        const out = this.outFor(active)
        try {
            if (req.kind === 'exec' && this.handlers.onExec) {
                this.handlers.onExec(req.argv ?? [], finish, out, req.cwd)
            } else if (req.kind === 'exec') {
                finish({ ok: false, code: 'SESSION_UNSUPPORTED', error: '这个常驻进程不支持 exec 请求（请重启会话）' })
            } else {
                this.handlers.onLine(String(req.line ?? ''), finish, out)
            }
        } catch (e) {
            finish({ ok: false, error: e instanceof Error ? e.message : String(e) })
        }
    }

    listen(pipe: string): Promise<void> {
        return new Promise((resolve, reject) => {
            /* POSIX 下 socket 是**文件**：进程被强杀时文件会留下，再 listen 就是 EADDRINUSE
             * （Windows 命名管道随进程消失，没有这个问题）。所以先清掉残留的 socket 文件——
             * 但只清"确实是 socket"的，不误删普通文件。 */
            if (process.platform !== 'win32') {
                try {
                    if (lstatSync(pipe).isSocket()) rmSync(pipe, { force: true })
                } catch {
                    /* 不存在或不是 socket：都不用管 */
                }
            }
            const server = createServer((socket) => {
                this.sockets.add(socket)
                socket.setEncoding('utf8')
                let buf = ''
                socket.on('data', (chunk: string) => {
                    buf += chunk
                    let i
                    while ((i = buf.indexOf('\n')) >= 0) {
                        const raw = buf.slice(0, i)
                        buf = buf.slice(i + 1)
                        if (!raw.trim()) continue
                        let req: ServeRequest
                        try {
                            req = JSON.parse(raw) as ServeRequest
                            if (!Number.isSafeInteger(req?.id) || (req.cwd !== undefined && typeof req.cwd !== 'string') ||
                                (req.kind === 'exec' && (!Array.isArray(req.argv) || !req.argv.every(v => typeof v === 'string')))) {
                                throw new Error('invalid request')
                            }
                        } catch {
                            socket.write(JSON.stringify({ id: -1, ok: false, lines: [], code: 'BAD_JSON', error: '请求不是合法 JSON' }) + '\n')
                            continue
                        }
                        void this.handle(req, socket)
                    }
                })
                socket.on('error', () => this.sockets.delete(socket))
                socket.on('close', () => {
                    this.sockets.delete(socket)
                    /* 调用方断开：标记该 socket 上的请求已关闭，但仍允许命令自然收尾
                     *（exclusive 槽要等命令真正结束才释放——不能让下一条独占命令并发进来）。 */
                    for (const a of this.active) if (a.socket === socket) a.closed = true
                })
            })
            server.on('error', reject)
            server.listen(pipe, () => {
                this.server = server
                resolve()
            })
        })
    }

    close(): void {
        for (const s of this.sockets) {
            try {
                s.destroy()
            } catch {
                /* ignore */
            }
        }
        this.sockets.clear()
        for (const a of this.active) a.closed = true
        try {
            this.server?.close()
        } catch {
            /* ignore */
        }
    }
}

interface ActiveRequest {
    id: number
    socket: Socket
    buffer: string[]
    replied: boolean
    closed: boolean
    klass: SessionRequestClass
    /** exclusive 请求进入时分配的 host 取消身份；stop 按它取消 ensureSession 之后的提交 */
    hostRunId?: number
}

/** 会话请求超时（区别于"会话不可达"）：任务可能仍在常驻进程里跑。 */
export class SessionTimeoutError extends Error {
    readonly code = 'SESSION_TIMEOUT'
    constructor(message: string) {
        super(message)
        this.name = 'SessionTimeoutError'
    }
}

export class SessionIoError extends Error {
    readonly code = 'SESSION_IO'
    constructor(name: string, cause?: Error) {
        super('会话 ' + name + ' 在收到回执前断开，执行结果未知，请先查状态，不要重复提交' +
            (cause ? '：' + cause.message : ''), { cause })
        this.name = 'SessionIoError'
    }
}

let requestSeq = 0
function nextRequestId(): number {
    requestSeq = (requestSeq + 1) % 1000
    return (Date.now() % 1_000_000) * 1000 + requestSeq
}

/** 调用侧公共实现：一条连接只发一条请求，只认属于这条请求 id 的回执。 */
async function sendRequest(meta: SessionMeta, payload: Record<string, unknown>, timeoutMs: number): Promise<ServeReply> {
    const wait = clampWaitMs(timeoutMs)
    return await new Promise<ServeReply>((resolve, reject) => {
        const sock = connect(meta.pipe)
        const id = nextRequestId()
        let buf = ''
        let settled = false
        const done = (fn: () => void): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            try {
                sock.destroy()
            } catch {
                /* ignore */
            }
            fn()
        }
        const timer = setTimeout(() => {
            done(() => reject(new SessionTimeoutError(
                `会话 '${meta.name}' 在 ${wait}ms 内没有回执（会话可能卡在一条长命令上；任务可能仍在运行，` +
                `用 maafw-live stop --session ${meta.name} 停止，或 frame status / events 查询；不要重复提交同一任务）`)))
        }, wait)
        sock.setEncoding('utf8')
        sock.on('connect', () => sock.write(JSON.stringify({ id, instanceId: meta.instanceId, ...payload }) + '\n'))
        sock.on('data', (chunk: string) => {
            buf += chunk
            let i
            while ((i = buf.indexOf('\n')) >= 0) {
                const raw = buf.slice(0, i)
                buf = buf.slice(i + 1)
                if (!raw.trim()) continue
                let rep: ServeReply
                try {
                    rep = JSON.parse(raw) as ServeReply
                } catch {
                    continue
                }
                if (rep?.id !== id) continue
                done(() => resolve(rep))
                return
            }
        })
        const disconnected = (e?: Error) => done(() => reject(new SessionIoError(meta.name, e)))
        sock.once('error', disconnected)
        sock.once('end', () => disconnected())
        sock.once('close', () => disconnected())
    })
}

/** 调用侧：把一条命令送到已存在的会话，等它那条回执。 */
export async function sendToSession(
    meta: SessionMeta,
    line: string,
    timeoutMs: number,
): Promise<ServeReply> {
    return await sendRequest(meta, { kind: 'line', line }, timeoutMs)
}

/** 调用侧（v2）：把一条 argv 送到会话，等它那条带结构化 result 的回执。
 * 与 sendToSession 共用同一条管道/协议，只是 kind/载荷不同。 */
export async function sendToSessionExec(
    meta: SessionMeta,
    argv: string[],
    timeoutMs: number,
    cwd?: string,
): Promise<ServeReply> {
    return await sendRequest(meta, { kind: 'exec', argv, cwd }, timeoutMs)
}

/** 起一个脱离父进程的常驻会话（`--session-serve` 模式）。
 *
 * `stdio` 不能是 `'ignore'`：常驻进程起不来时（最典型的是 POSIX 上残留 socket 导致
 * listen 失败），调用方只会看到"管道 20s 内不可连"，真因被吞掉——而 `listen` 的 EADDRINUSE
 * 与"连接参数错"是完全不同的两件事。所以把它自己的 stdout/stderr 落到会话目录的
 * `serve.log`，失败时读回来当诊断依据。 */
export function spawnSessionServer(name: string, cliEntry: string, connectArgs: Record<string, unknown>): SessionMeta {
    const dir = sessionDir(name)
    mkdirSync(dir, { recursive: true })
    const pipe = sessionPipePath(name)
    const logPath = join(dir, 'serve.log')
    let out: number | 'ignore' = 'ignore'
    try {
        out = openSync(logPath, 'a')
    } catch {
        out = 'ignore'
    }
    const instanceId = randomUUID()
    const args = [cliEntry, 'repl', '--session-serve', name, '--session-id', instanceId, ...connectArgsToArgv(connectArgs)]
    const child = spawn(process.execPath, args, {
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
    })
    child.unref()
    if (typeof out === 'number') {
        try {
            closeSync(out)
        } catch {
            /* ignore */
        }
    }
    const meta: SessionMeta = {
        name,
        pid: child.pid ?? 0,
        pipe,
        startedAt: new Date().toISOString(),
        connectArgs,
        instanceId,
        cliVersion: cliPackage().version,
    }
    writeFileSync(sessionMetaPath(name), JSON.stringify(meta, null, 2))
    return meta
}

/** 读常驻进程自己的日志尾部（诊断"为什么起不来"）。 */
export function sessionServeLogTail(name: string, lines = 12): string[] {
    const p = join(sessionDir(name), 'serve.log')
    if (!existsSync(p)) return []
    try {
        const all = readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '')
        return all.slice(-lines)
    } catch {
        return []
    }
}

/** 连接参数 → argv（会话常驻进程用同一套 CLI 旗标启动，不另造一套参数面）。
 *  布尔值只发裸旗标：`--raw true` 里的 `true` 会被 parseArgs 当成位置参数（用法错误），
 *  而且"false"是字符串真值，传成参数就把语义反了。 */
export function connectArgsToArgv(a: Record<string, unknown>): string[] {
    const out: string[] = []
    for (const [k, v] of Object.entries(a)) {
        if (v === undefined || v === null || v === false) continue
        if (v === true) { out.push('--' + k); continue }
        out.push('--' + k, String(v))
    }
    return out
}

/** 等管道可连（常驻进程起来要时间；轮询到超时为止，不靠固定 sleep）。 */
export async function waitPipeReady(pipe: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const ok = await new Promise<boolean>((resolve) => {
            const sock = connect(pipe)
            sock.on('connect', () => {
                sock.destroy()
                resolve(true)
            })
            sock.on('error', () => {
                sock.destroy()
                resolve(false)
            })
        })
        if (ok) return true
        if (Date.now() > deadline) return false
        await new Promise((r) => setTimeout(r, 100))
    }
}

/** 仅在管道无法正常关闭时使用。确认这次启动的随机标识，避免误杀复用 PID 的进程。 */
function isOwnedServer(meta: SessionMeta): boolean {
    if (!meta.instanceId || !/^[a-f0-9-]{36}$/.test(meta.instanceId)) return false
    const check = process.platform === 'win32'
        ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
            '(Get-CimInstance Win32_Process -Filter "ProcessId=' + meta.pid + '").CommandLine'],
            { encoding: 'utf8', timeout: 4000, windowsHide: true })
        : spawnSync('ps', ['-ww', '-p', String(meta.pid), '-o', 'args='], { encoding: 'utf8', timeout: 4000 })
    if (check.status !== 0) return false
    const argv = check.stdout.trim().split(/\s+/)
    const i = argv.indexOf('--session-serve')
    return i > 0 && argv[i - 1] === 'repl' && argv[i + 1] === meta.name &&
        argv[i + 2] === '--session-id' && argv[i + 3] === meta.instanceId
}

async function exited(pid: number, ms: number): Promise<boolean> {
    const until = performance.now() + ms
    while (pidAlive(pid)) {
        if (performance.now() >= until) return false
        await delay(50)
    }
    return true
}

/** 先请常驻端自行清理 daemon 和 agent。只清掉调用者读到的这一代会话。 */
export async function stopSession(meta: SessionMeta, closing = false): Promise<CommandResult | undefined> {
    const { name, pid } = meta
    const failed = (reason: string) => fail('SESSION_STOP_FAILED', '会话 ' + name + ' 未能收尾：' + reason,
        '请检查会话状态和 serve.log', EXIT.FAIL)
    const unchanged = () => {
        const current = readSessionMeta(name)
        return current?.pid === pid && current.startedAt === meta.startedAt && current.instanceId === meta.instanceId
    }
    if (!unchanged()) return failed('会话记录已改变')
    if (pidAlive(pid)) {
        if (!closing) {
            try { closing = (await sendToSession(meta, 'quit', 2000)).closing === true }
            catch { /* 管道已断开时仍要核实进程是否已退出 */ }
        }
        if (!await exited(pid, closing ? 5000 : 250)) {
            if (!unchanged() || !isOwnedServer(meta)) return failed('无法确认 pid ' + pid + ' 归属，保留现场')
            try {
                if (process.platform === 'win32') {
                    const r = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 8000, windowsHide: true })
                    if (r.status !== 0 && pidAlive(pid)) return failed(r.error?.message ?? 'taskkill 退出码 ' + r.status)
                } else process.kill(pid, 'SIGTERM')
            } catch (e) {
                if (pidAlive(pid)) return failed(String(e))
            }
            if (!await exited(pid, 2000)) return failed('进程仍然存活')
        }
    }
    if (!unchanged()) return failed('会话记录已改变')
    try {
        const dir = sessionDir(name)
        const pipe = sessionPipePath(name)
        if (process.platform !== 'win32' && existsSync(pipe) && lstatSync(pipe).isSocket()) rmSync(pipe)
        rmSync(join(dir, 'serve.log'), { force: true })
        rmSync(sessionMetaPath(name), { force: true })
        try { rmdirSync(dir) } catch (e) {
            // 目录中有调用方放的其它文件时保留。
            if ((e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e
        }
    } catch (e) {
        return failed(String(e))
    }
}
