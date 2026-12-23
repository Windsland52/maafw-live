/**
 * 输入注入命令：click / swipe / key / text。
 *
 * 全部经 maafw 控制器本体注入（不直接调 adb），坐标是控制器分辨率空间——默认短边 720，
 * 与 pipeline 里 roi / 模板图同一坐标系。要设备就必须给 --project（推荐）或 --kind。
 */
import { EXIT, fail, type Command, type CommandContext, type CommandResult } from '../protocol.js'
import { input, withDaemon } from '../runtime/actions.js'
import { describeSession, ensureSession, type SessionOptions } from '../runtime/session.js'
import { integerOption, numberList, numberOption, parseNumber, UsageError } from '../option-args.js'
import { CONNECT_OPTIONS, daemonFail, sessionOptions } from './runtime.js'

function needSession(o: SessionOptions, ctx?: CommandContext): CommandResult | null {
  /* 会话侧（--session 转发 / REPL）ctx.client 已注入、设备已连，连接参数再强要 argv
   * 会拒掉 `click x y --session <名>` 这种本来合法的用法。 */
  if (ctx?.client) return null
  if (!o.project && !o.kind) {
    return fail('BAD_ARGUMENTS', '要设备才能注入输入：给 --project <dir>（推荐）或 --kind win32|adb|gamepad',
      'CLI 不做连接持久化；多步操作用 maafw-live repl 连接一次后连续注入', EXIT.USAGE)
  }
  return null
}

/** 位置参数里的坐标 / 键码。个数或数字不对就退 2：这一步放过去就是设备上一次真实输入。 */
function numbers(ctx: CommandContext, names: string[]): number[] {
  const { positionals } = ctx
  if (positionals.length !== names.length) throw new UsageError('需要 ' + names.length + ' 个数字：' + names.map((n) => '<' + n + '>').join(' '))
  return names.map((name, i) => parseNumber(name, positionals[i]))
}

async function inject(
  ctx: CommandContext,
  o: SessionOptions,
  payload: Record<string, unknown>,
  human: (r: Record<string, unknown>) => string[],
  timeoutMs = 20000,
  expectGuard = false,
): Promise<CommandResult> {
  try {
    return await withDaemon(ctx, async (client) => {
      const s = await ensureSession(client, o)
      const r = await input(client, payload, timeoutMs)
      /* daemon 回执恒 ok:true 包 handler 返回值——"业务拒绝"（{ok:false,code,...}）落在 data，
       * 不抛错。必须查 r.ok===false：帧身份守卫拒发就在这里，不能再走"已点击"成功路径。 */
      if (r.ok === false) {
        const msg = String(r.error ?? 'daemon 拒绝')
        if (expectGuard && /帧身份守卫|EXPECT_FAILED/.test(msg + String(r.code ?? ''))) {
          return { ...fail('EXPECT_FAILED', msg, '重看当前画面再点', EXIT.FINDINGS), data: r }
        }
        const exit = r.code === 'INPUT_FAILED' ? EXIT.FAIL : r.code === 'BAD_ARGUMENTS' ? EXIT.USAGE : EXIT.FINDINGS
        return { ...fail(String(r.code ?? 'INPUT_REJECTED'), msg, undefined, exit), data: r }
      }
      /* 动作回执帧（daemon 已落盘到 runDir/action-frames/）：一次性 CLI 下 seq 没有消费者
       * （frame_get 不可达），路径才是能复核"动作前后"的东西。 */
      const ret = (r.retention ?? {}) as Record<string, Record<string, unknown>>
      const files = [ret.before?.file, ret.after?.file].filter((f): f is string => typeof f === 'string')
      const evidence = files.length ? ['证据帧：' + files.join(' 、')] : []
      return { exitCode: EXIT.OK, human: [...describeSession(s, ctx.flags.verbose), ...human(r), ...evidence], data: r }
    })
  } catch (e) {
    /* 帧身份守卫拒发：daemon 回 ok:false 经 client.call 变 Error（只带 error 文本）。
     * 用文本前缀识别——守卫错误都以"帧身份守卫"开头；落到 FINDINGS（画面已变是"发现"，不是崩）。 */
    if (expectGuard && /帧身份守卫/.test(String((e as Error)?.message ?? e))) {
      return fail('EXPECT_FAILED', String((e as Error)?.message ?? e), '重看当前画面再点', EXIT.FINDINGS)
    }
    return daemonFail(e)
  }
}

export const clickCommand: Command = {
  name: 'click',
  maxPositionals: 2,
  summary: '点击一个坐标（控制器分辨率空间，默认短边 720）',
  usage: 'maafw-live click <x> <y> [--project <dir>|--kind ...] [--contact n] [--pressure n]\n' +
    '       [--expect-seq N | --expect-frame <hash>]——帧身份守卫：画面已变则拒发输入（FINDINGS 退出）',
  options: {
    ...CONNECT_OPTIONS, contact: { type: 'string' }, pressure: { type: 'string' },
    'expect-seq': { type: 'string' }, 'expect-frame': { type: 'string' },
  },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [x, y] = numbers(ctx, ['x', 'y'])
    const expectSeq = integerOption(ctx.values, 'expect-seq')
    const expectFrame = ctx.values['expect-frame']
    if (expectFrame !== undefined && (typeof expectFrame !== 'string' || !/^[01]{64}$/.test(expectFrame))) {
      return fail('BAD_ARGUMENTS', '--expect-frame 必须是 frame get 返回的 64 位二进制串', undefined, EXIT.USAGE)
    }
    /* 帧身份守卫在一次性 CLI 下必然失败：daemon 随命令死，seq 从 1 起——守卫核对的"当前帧"
     * 只能是这一帧本身。要跨命令的帧身份得用常驻会话（maafw-live repl --session <名>，
     * 会话侧注入 ctx.client，与 withDaemon 的新建路径区分开）。 */
    if ((expectSeq !== undefined || expectFrame !== undefined) && ctx.client === undefined) {
      return fail('EXPECT_FAILED',
        '帧身份守卫（--expect-seq / --expect-frame）需要常驻会话——一次性命令的 daemon 每条都重启，seq 从 1 起，守卫永远核不到你存的那帧。要跨命令核帧用：maafw-live repl --session <名> --cmd "click x y --expect-seq N"',
        undefined, EXIT.FINDINGS)
    }
    if ((expectSeq !== undefined || expectFrame !== undefined) && (o.project || o.kind)) {
      return fail('BAD_ARGUMENTS', '守卫点击不能同时重建设备连接，请在原会话内点击', undefined, EXIT.USAGE)
    }
    return inject(
      ctx,
      o,
      { kind: 'click', x, y, contact: numberOption(ctx.values, 'contact') ?? 0, pressure: numberOption(ctx.values, 'pressure') ?? 1,
        ...(expectSeq !== undefined ? { expectSeq } : {}),
        ...(expectFrame ? { expectFrame } : {}) },
      (r) => ['已点击 (' + x + ', ' + y + ')，' + String(r.ms) + 'ms'],
      20000,
      true,
    )
  },
}

export const swipeCommand: Command = {
  name: 'swipe',
  maxPositionals: 4,
  summary: '滑动（起点到终点，控制器分辨率空间）；--via 给中途路径点 = 一条笔画画折线',
  usage: 'maafw-live swipe <x1> <y1> <x2> <y2> [--duration ms] [--via "x,y;x,y"] [--project <dir>|--kind ...]\n' +
    '       带 --via 时走 touch_down→逐点 touch_move→touch_up（中途不抬手）——连线/谱曲/拖拽排序要的就是这个',
  options: {
    ...CONNECT_OPTIONS, duration: { type: 'string' }, contact: { type: 'string' },
    pressure: { type: 'string' }, via: { type: 'string' },
  },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [x1, y1, x2, y2] = numbers(ctx, ['x1', 'y1', 'x2', 'y2'])
    const via = ctx.values.via === undefined ? undefined
      : String(ctx.values.via).split(';').map((point) => numberList('--via', point, 'x,y') as number[])
    return inject(
      ctx,
      o,
      {
        kind: 'swipe', x1, y1, x2, y2,
        duration: numberOption(ctx.values, 'duration') ?? 300,
        contact: numberOption(ctx.values, 'contact') ?? 0,
        pressure: numberOption(ctx.values, 'pressure') ?? 1,
        ...(via ? { via } : {}),
      },
      (r) => [via
        ? '已折线滑动 (' + x1 + ',' + y1 + ') → ' + via.map((p) => '(' + p.join(',') + ')').join(' → ')
          + ' → (' + x2 + ',' + y2 + ')，' + String(r.ms) + 'ms（一条笔画，' + String(via.length) + ' 个路径点）'
        : '已滑动 (' + x1 + ',' + y1 + ') → (' + x2 + ',' + y2 + ')，' + String(r.ms) + 'ms'],
    )
  },
}

export const keyCommand: Command = {
  name: 'key',
  maxPositionals: 1,
  summary: '按键（Android KeyEvent 码：3=Home、4=返回、187=最近任务）',
  usage: 'maafw-live key <code> [--project <dir>|--kind ...]',
  options: { ...CONNECT_OPTIONS },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [code] = numbers(ctx, ['code'])
    if (!Number.isInteger(code) || code <= 0) throw new UsageError('code 必须是正整数键码：' + code)
    return inject(ctx, o, { kind: 'key', code }, (r) => ['已按键 ' + code + '，' + String(r.ms) + 'ms'])
  },
}

export const keysCommand: Command = {
  name: 'keys',
  maxPositionals: 1,
  summary: '组合键（key_down 全按下 → key_up 反序抬起；如 Ctrl+C = 17,67）',
  usage: 'maafw-live keys <code[,code+...]> [--hold ms] [--project <dir>|--kind ...]',
  options: { ...CONNECT_OPTIONS, hold: { type: 'string' } },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const raw = String(ctx.positionals[0] ?? '')
    const codes = raw.split(/[+,]/).map((s) => Number(s.trim()))
    if (!codes.length || codes.some(n => !Number.isInteger(n) || n <= 0)) {
      return fail('BAD_ARGUMENTS', '用法：maafw-live keys <code[,code+...]>（至少一个正整数键码）', undefined, EXIT.USAGE)
    }
    return inject(
      ctx,
      o,
      { kind: 'keys', codes, hold: numberOption(ctx.values, 'hold') ?? 60 },
      (r) => ['已组合键 ' + codes.join('+') + '，' + String(r.ms) + 'ms'],
    )
  },
}

export const pressCommand: Command = {
  name: 'press',
  maxPositionals: 2,
  summary: '长按（touch_down → 保持 duration → touch_up）',
  usage: 'maafw-live press <x> <y> [--duration ms] [--project <dir>|--kind ...]',
  options: { ...CONNECT_OPTIONS, duration: { type: 'string' } },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [x, y] = numbers(ctx, ['x', 'y'])
    return inject(
      ctx,
      o,
      { kind: 'press', x, y, duration: numberOption(ctx.values, 'duration') ?? 800 },
      (r) => ['已长按 (' + x + ', ' + y + ')，' + String(r.ms) + 'ms'],
    )
  },
}

export const dbclickCommand: Command = {
  name: 'dbclick',
  maxPositionals: 2,
  summary: '双击（两次 click，间隔 --gap，默认 60ms）',
  usage: 'maafw-live dbclick <x> <y> [--gap ms] [--project <dir>|--kind ...]',
  options: { ...CONNECT_OPTIONS, gap: { type: 'string' } },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [x, y] = numbers(ctx, ['x', 'y'])
    return inject(ctx, o, { kind: 'dbclick', x, y, gap: numberOption(ctx.values, 'gap') ?? 60 }, (r) => ['已双击 (' + x + ', ' + y + ')，' + String(r.ms) + 'ms'])
  },
}

export const scrollCommand: Command = {
  name: 'scroll',
  maxPositionals: 2,
  summary: '滚轮（dx/dy 格数，建议 120 的倍数 = WHEEL_DELTA；Win32/MacOS）',
  usage: 'maafw-live scroll <dx> <dy> [--project <dir>|--kind ...]（如 0 -120 向上一格）',
  options: { ...CONNECT_OPTIONS },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [dx, dy] = numbers(ctx, ['dx', 'dy'])
    return inject(ctx, o, { kind: 'scroll', dx, dy }, (r) => ['已滚动 (' + dx + ', ' + dy + ')，' + String(r.ms) + 'ms'])
  },
}

export const moveCommand: Command = {
  name: 'move',
  maxPositionals: 2,
  summary: '鼠标相对移动（Win32/MacOS；FPS 锁鼠标场景配合 mouse_lock_follow）',
  usage: 'maafw-live move <dx> <dy> [--project <dir>|--kind ...]',
  options: { ...CONNECT_OPTIONS },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const [dx, dy] = numbers(ctx, ['dx', 'dy'])
    return inject(ctx, o, { kind: 'move', dx, dy }, (r) => ['已相对移动 (' + dx + ', ' + dy + ')，' + String(r.ms) + 'ms'])
  },
}

export const textCommand: Command = {
  name: 'text',
  maxPositionals: Infinity,
  summary: '输入文本（经控制器注入）',
  usage: 'maafw-live text <string> [--project <dir>|--kind ...]',
  options: { ...CONNECT_OPTIONS },

  async run(ctx): Promise<CommandResult> {
    const o = sessionOptions(ctx)
    const miss = needSession(o, ctx)
    if (miss) return miss
    const text = ctx.positionals.join(' ')
    if (!text) return fail('BAD_ARGUMENTS', '用法：maafw-live text <string>', undefined, EXIT.USAGE)
    return inject(ctx, o, { kind: 'text', text }, (r) => ['已输入 ' + text.length + ' 字符，' + String(r.ms) + 'ms'])
  },
}

export const INPUT_COMMANDS: Command[] = [
  clickCommand, swipeCommand, keyCommand, keysCommand,
  pressCommand, dbclickCommand, scrollCommand, moveCommand, textCommand,
]
