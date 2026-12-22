/**
 * 命令分发的唯一实现：argv → CommandResult。
 *
 * 为什么单列一个模块：一次性 CLI（index.ts）与命名会话常驻进程（repl --session-serve）
 * 必须把 argv 走**同一条**解析→闸门→run 路径——会话里再写一份 switch 就必然漂移
 *（设计审查 P0-3：REPL 的 connect project 选不了 controller、run 不吃 --option，就是这么来的）。
 *
 * 与入口（index.ts main）的分工：这里只做"argv 落到哪个命令、给它什么 ctx、拿回什么结果"；
 * 顶层 help/version/建议、--session 转发、emit 输出是入口的事，不在这里。
 */
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DaemonClient } from '../client/daemon.js'
import { GLOBAL_OPTIONS, readGlobalFlags, type GlobalFlags } from '../flags.js'
import { UsageError } from '../option-args.js'
import {
  EXIT, fail, type Command, type CommandContext, type CommandResult, type SessionAccess,
} from '../protocol.js'

/* 命令注册表延迟 import：commands/index 会把全部命令模块求值一遍（含 repl.ts——
 * 而 repl.ts 又 import 本模块）。顶层静态 import 就是"谁先进来谁炸"的循环
 * （Cannot access before initialization）。函数体里第一次调用时才加载注册表，
 * 此时模块图早已稳定；同一条 import 只付一次。 */
let registryPromise: Promise<typeof import('./index.js')> | null = null
function registry(): Promise<typeof import('./index.js')> {
  registryPromise ??= import('./index.js')
  return registryPromise
}

export interface DispatchEnv {
  /** 复用既有 daemon（命名会话 / REPL 注入）；一次性路径留空，由 withDaemon 现起现关。 */
  client?: DaemonClient
  /** 解析命令自身 --cwd 的基准目录。 */
  cwd: string
}

export interface DispatchOutcome {
  cmd: Command | null
  /** emit 需要的全局旗标（--json / --color 也在这里解析过） */
  flags: GlobalFlags
  result: CommandResult
}

/**
 * 只解析、不执行的结果。命名会话要先知道一条请求的并发类别，再决定它走哪条通道；
 * 分类必须基于**解析后的命令与参数**（`--watch`、别名、位置参数都不能绕过），
 * 所以它与 `dispatchArgv` 共用同一个 `planDispatch`，不另写一份业务解析。
 */
export interface DispatchPlan {
  cmd: Command | null
  flags: GlobalFlags
  ctx?: CommandContext
  /** 解析阶段就失败（未知命令 / 参数错 / 未实现旗标 / 会话闸门）时的结果 */
  result?: CommandResult
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 负数位置参数的记号：parseArgs 会把 `-120` 拆成短选项，加上它就不以 `-` 开头了。 */
const NEGATIVE = '\u0000'

/** 给独立的 `-数字` 打记号。紧跟取值选项的不动，那是选项的值，由 parseArgs 自己判。 */
function markNegatives(args: string[], options: ParseArgsOptionsConfig): string[] {
  return args.map((a, i) => {
    if (!/^-\.?\d/.test(a)) return a
    const prev = args[i - 1]
    return prev?.startsWith('--') && options[prev.slice(2)]?.type === 'string' ? a : NEGATIVE + a
  })
}

/**
 * 把一条 argv 解析成"该跑哪个命令、给它什么 ctx"。永不抛异常：BAD_ARGUMENTS /
 * UNKNOWN_COMMAND / SESSION_REQUIRED / FLAG_NOT_IMPLEMENTED 都收敛成 CommandResult。
 *
 * `--help` 在这里也收敛成结果（不执行命令），调用方无需再判。
 */
export async function planDispatch(argv: string[], env: DispatchEnv): Promise<DispatchPlan> {
  const { findCommand, suggestCommand } = await registry()
  const head = argv[0] ?? ''
  const cmd = findCommand(head)
  if (!cmd) {
    const suggestion = suggestCommand(head)
    return {
      cmd: null,
      flags: readGlobalFlags({}, env.cwd),
      result: {
        exitCode: EXIT.USAGE,
        error: {
          code: 'UNKNOWN_COMMAND',
          message: `未知命令：${head}`,
          ...(suggestion ? { hint: `是否想执行 ${suggestion}？` } : {}),
        },
      },
    }
  }

  const options = { ...GLOBAL_OPTIONS, ...(cmd.options ?? {}) }
  let parsed: { values: Record<string, unknown>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: markNegatives(argv.slice(1), options),
      options,
      allowPositionals: true,
      strict: true,
    }) as { values: Record<string, unknown>; positionals: string[] }
    parsed.positionals = parsed.positionals.map((v) => (v.startsWith(NEGATIVE) ? v.slice(1) : v))
  } catch (e) {
    return { cmd, flags: readGlobalFlags({}, env.cwd), result: fail('BAD_ARGUMENTS', message(e), `用法：${cmd.usage}`, EXIT.USAGE) }
  }

  const cwd = typeof parsed.values.cwd === 'string' ? resolve(env.cwd, parsed.values.cwd) : env.cwd
  const flags = readGlobalFlags(parsed.values, cwd)
  if (parsed.values.cwd !== undefined && !isDirectory(cwd)) {
    return { cmd, flags, result: fail('CWD_NOT_FOUND', '工作目录不存在：' + cwd, undefined, EXIT.ENV) }
  }

  /* 预留旗标没有消费者：传了就退 2 而不是静默吞掉——"以为在试跑其实已经落盘"
   * 是 agent 最坏的失败模式。`--limit`/`--verbose` 例外：events 自己消费同名列；
   * verbose 已接 describeSession 的 note 行门控。 */
  const unimpl: string[] = []
  if (flags.dryRun) unimpl.push('--dry-run')
  if (parsed.values.limit !== undefined && !(cmd.options && 'limit' in cmd.options)) unimpl.push('--limit')
  if (unimpl.length > 0) {
    return {
      cmd, flags,
      result: fail(
        'FLAG_NOT_IMPLEMENTED',
        `未实现的旗标：${unimpl.join(' ')}（接受但不生效是最坏的失败模式，所以直接报错）`,
        '要"只校验不落盘"用 validate；要截断输出用命令自己的分页参数',
        EXIT.USAGE,
      ),
    }
  }

  if (flags.help) {
    /* usage.ts 也 import commands/index（顶层 usage 列表）：同一条环，同样延迟到
     * 真用到才求值（只有 --help 才需要）。 */
    const { commandUsage } = await import('../usage.js')
    return { cmd, flags, result: { exitCode: EXIT.OK, human: commandUsage(cmd) } }
  }

  const ctx: CommandContext = {
    positionals: parsed.positionals,
    values: parsed.values,
    flags,
    cwd,
    ...(env.client ? { client: env.client } : {}),
  }

  const max = (typeof cmd.maxPositionals === 'function' ? cmd.maxPositionals(ctx) : cmd.maxPositionals) ?? 0
  if (ctx.positionals.length > max) {
    return {
      cmd, flags,
      result: fail('BAD_ARGUMENTS', '多余的位置参数：' + ctx.positionals.slice(max).map((v) => JSON.stringify(v)).join(' ') +
        '（' + cmd.name + (max ? ' 这里最多收 ' + max + ' 个）' : ' 不收位置参数）'), '用法：' + cmd.usage, EXIT.USAGE),
    }
  }

  /* requiresSession 闸门：一次性形态（env.client 为空）下跑的是刚起的空 daemon，
   * 这类命令只能给出假信号（stop 停空 daemon 回 ok、frame get 恒 NO_FRAME）——
   * 退 2 + 指路，比"看起来成功了"安全得多。会话内（env.client 已注入）天然放行。 */
  const needsSession =
    !env.client &&
    (typeof cmd.requiresSession === 'function' ? cmd.requiresSession(ctx) : cmd.requiresSession === true)
  if (needsSession) {
    return {
      cmd, flags,
      result: fail(
        'SESSION_REQUIRED',
        cmd.name + ' 需要会话态（一次性命令的 daemon 用完即关，这条命令依赖的会话内状态不存在）',
        '先起会话：maafw-live repl --session <name> --project <dir>，然后 ' + cmd.name + ' --session <name>（或直接在 REPL 里用）',
        EXIT.USAGE,
      ),
    }
  }

  return { cmd, flags, ctx }
}

/**
 * 分发一条 argv（含命令名，即 `argv[0]` 是命令名）。
 * 永不抛异常：BAD_ARGUMENTS / UNKNOWN_COMMAND / SESSION_REQUIRED / UNEXPECTED 都收敛成
 * CommandResult——会话常驻进程不能因为一条坏命令挂掉。
 */
export async function dispatchArgv(argv: string[], env: DispatchEnv): Promise<DispatchOutcome> {
  const plan = await planDispatch(argv, env)
  if (plan.result !== undefined || !plan.cmd || !plan.ctx) {
    return { cmd: plan.cmd, flags: plan.flags, result: plan.result ?? fail('UNEXPECTED', '分发计划缺少命令或上下文') }
  }
  try {
    return { cmd: plan.cmd, flags: plan.flags, result: await plan.cmd.run(plan.ctx) }
  } catch (e) {
    if (e instanceof UsageError) {
      return { cmd: plan.cmd, flags: plan.flags, result: fail('BAD_ARGUMENTS', e.message, '用法：' + plan.cmd.usage, EXIT.USAGE) }
    }
    return {
      cmd: plan.cmd, flags: plan.flags,
      result: fail('UNEXPECTED', message(e), '这是未预期异常，请把 --json 输出一并反馈', EXIT.FAIL),
    }
  }
}

/** 读取命令声明的会话并发类别；未声明、未知命令一律按独占（保守）处理。 */
export function sessionAccessOf(cmd: Command | null, ctx: CommandContext | undefined): SessionAccess {
  if (!cmd || !ctx) return 'exclusive'
  const a = cmd.sessionAccess
  return typeof a === 'function' ? a(ctx) : (a ?? 'exclusive')
}

export function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
