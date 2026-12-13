/**
 * `--session <name>` 转发：一次性 CLI 把 argv 送进命名会话的常驻进程执行。
 *
 * 为什么命令自己不用关心：转发发生在命令分发**之前**（index.ts 的拦截），命令拿到的
 * 是会话侧 dispatchArgv 注入 client 后跑出来的同一个 CommandResult——信封、退出码、
 * data 与直接执行同形（设计审查 P0-3 L2）。
 *
 * 死会话自愈：meta 在但 pid 已死时，用 meta.connectArgs 原样重起（连接参数在
 * 起会话时就存了），调用方不必记得这条会话当初怎么连的。
 *
 * 预算：转发等待按命令推导（run 的任务时限 + 启动/收尾余量；其它命令沿用保守上限）。
 * `run --timeout 0` 的任务不自动停止，转发等待上限是 24h 的**等待上限**，不是任务时限。
 */
import { cliPackage } from '../pkg.js'
import {
  pidAlive, lookupSession, sendToSessionExec, sessionServeLogTail, SessionTimeoutError,
  spawnSessionServer, stopSession, validSessionName, waitPipeReady,
} from './session-ipc.js'
import { EXIT, fail, type CommandResult } from '../protocol.js'
import { SESSION_START_WAIT_MS, forwardWaitForArgv } from './budget.js'

/**
 * 从命令行 argv（含命令名）剥掉 `--session` 旗标本体，剩下的就是要送去会话执行的命令。
 */
export function stripSessionFlag(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]
    if (t === '--session') { i++; continue }
    if (t.startsWith('--session=')) continue
    out.push(t)
  }
  return out
}

/** 混版提示的稳定前缀：human 与 JSON warnings 共用同一条事实，不另起一套说法。 */
export const SESSION_VERSION_WARNING_PREFIX = 'session-version-mismatch:'

/**
 * 会话创建版本与当前 CLI 不一致时的 warning（无 meta.cliVersion 不虚构不一致）。
 * 返回 null 表示同版或缺少版本元数据。
 */
export function sessionVersionWarning(meta: { cliVersion?: string }, name: string): string | null {
  const running = cliPackage().version
  if (!meta.cliVersion || meta.cliVersion === running) return null
  return SESSION_VERSION_WARNING_PREFIX + ' 会话 ' + JSON.stringify(name) + ' 由 maafw-live ' +
    meta.cliVersion + ' 起，当前 CLI 是 ' + running + '——行为可能已漂移（repl --session ' + name + ' --session-stop 后重连可拿到新代码）'
}

/**
 * 转发一条命令到命名会话。返回的 CommandResult 就当作本命令的结果——
 * 调用方（index.ts）直接 emit，不再二次加工。
 */
export async function forwardToSession(name: string, argv: string[], cwd?: string): Promise<CommandResult> {
  if (!validSessionName(name)) return fail('BAD_ARGUMENTS', '会话名只允许字母数字与 - _（1..48 字符）', undefined, EXIT.USAGE)
  const record = lookupSession(name)
  if (record.failure) return record.failure
  let meta = record.meta
  if (!meta) {
    return fail(
      'SESSION_NOT_FOUND',
      `会话 '${name}' 不存在（没有 meta）`,
      `先起会话：maafw-live repl --session ${name} --project <dir>（或 --kind win32 --target <title>）`,
      EXIT.USAGE,
    )
  }
  const mayStart = !pidAlive(meta.pid)
  if (mayStart) {
    /* 死会话自愈：清掉残留后用 meta 里存的连接参数原样重起 */
    const savedArgs = meta.connectArgs
    const cleanup = await stopSession(meta)
    if (cleanup) return cleanup
    meta = spawnSessionServer(name, process.argv[1] ?? '', savedArgs)
    const ready = await waitPipeReady(meta.pipe, SESSION_START_WAIT_MS)
    if (!ready) {
      const tail = sessionServeLogTail(name)
      const stopped = await stopSession(meta)
      if (stopped) return stopped
      return fail(
        'SESSION_NOT_READY',
        `会话 '${name}' 已死且自动重起失败：管道 ${meta.pipe} ${SESSION_START_WAIT_MS}ms 内不可连`,
        (tail.length ? '常驻进程日志尾部：\n    ' + tail.join('\n    ') : '重起参数 ' + JSON.stringify(savedArgs)),
        EXIT.FAIL,
      )
    }
  }
  const waitMs = forwardWaitForArgv(argv, mayStart)
  try {
    const rep = await sendToSessionExec(meta, argv, waitMs, cwd)
    if (rep.result) {
      /* rep.lines = 待认领输出（异步收尾、连接横幅）+ 本命令 human。直接当 human 用：
       * 比只看 result.human 多了异步尾巴，与非转发形态观感一致。 */
      if (rep.lines.length) rep.result.human = rep.lines
      /* 混版可见：meta 里记了起会话的 CLI 版本——npm test / npm install 升级后老会话仍跑
       * 旧 lib，行为会漂；不硬断（旧会话仍能服务），human 留一行 + warnings 给机器消费。 */
      const warning = sessionVersionWarning(meta, name)
      if (warning) {
        rep.result.human = [
          '⚠ ' + warning.slice(SESSION_VERSION_WARNING_PREFIX.length).trim(),
          ...(rep.result.human ?? []),
        ]
        /* 不覆盖业务结果自己的 warnings */
        rep.result.warnings = [warning, ...(rep.result.warnings ?? [])]
      }
      return rep.result
    }
    /* exec 回执却没有 result：常驻进程版本过旧（起会话用的还是旧包），让它明说怎么修 */
    return fail(
      'SESSION_REPLY',
      `会话 '${name}' 的回执里没有结构化结果（常驻进程是旧版本起的）`,
      `maafw-live repl --session ${name} --session-stop 后重试`,
      EXIT.FAIL,
    )
  } catch (e) {
    if (e instanceof SessionTimeoutError) {
      return fail(
        'SESSION_TIMEOUT',
        `会话 '${name}' 的调用等待超时：${e.message}`,
        `任务可能仍在运行：用 maafw-live stop --session ${name} 停止，用 frame status / events 查询；不要重复提交同一任务`,
        EXIT.FAIL,
      )
    }
    return fail(
      'SESSION_IO',
      `会话 '${name}' 不可达：${e instanceof Error ? e.message : String(e)}`,
      `用 maafw-live repl --session ${name} --session-status 查状态；死了会自动重起`,
      EXIT.FAIL,
    )
  }
}
