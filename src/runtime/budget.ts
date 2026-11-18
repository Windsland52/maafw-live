/**
 * 调用预算：把「任务时限」与「调用等待时限」分开命名、集中计算。
 *
 * 背景（计划阶段二）：同一条链路上的预算以前散落在 600s 固定转发、90s 识别默认值、
 * 24h 的 run 等待档里，出现过"任务本身允许跑 24h，但会话转发 10 分钟就把回执判死"。
 * 这里只收口本计划点名的调用链（run / reco / 命名会话转发），不引入全仓调度框架。
 *
 * 两条口径：
 * - **任务时限** `taskTimeoutMs`：`run --timeout` 的原值，决定 daemon 何时 post_stop。
 *   0 = 不自动停止（停止权交调用方），不是"立即超时"。
 * - **调用等待时限** `callWaitMs`：某个调用方最多等回执多久。它只影响调用方，不会
 *   改变任务时限；超时后不得重放动作或重跑任务。
 *
 * 时钟：进程内耗时用 `performance.now()` 单调时钟；跨进程只传**剩余时长**（毫秒），
 * 不传 `performance.now()` 的读数（不同进程的基准不同），也不把 `Infinity` 交给 setTimeout。
 */

/** setTimeout 能接受的最大延时（2^31-1）；超过会立即触发，反而误杀。 */
export const TIMER_MAX_MS = 2_147_483_647

/** 默认任务时限（与 run 命令的 `--timeout` 缺省一致）。 */
export const TASK_DEFAULT_MS = 30_000

/** run 的调用等待上限：24h。它是**等待上限**，不是任务自动停止时间。 */
export const RUN_WAIT_CAP_MS = 86_400_000

/** run 在 daemon 内开始计时前的准备预算（资源加载 / agent 桥接 / 任务启动）。 */
export const RUN_PREP_MARGIN_MS = 60_000

/** run 任务结束后的回执与收尾余量。 */
export const RUN_WRAPUP_MARGIN_MS = 15_000

/** pretask 的单次预算（与 runtime/pretask.ts 的 PRETASK_TIMEOUT_MS 对齐）。 */
export const PRETASK_BUDGET_MS = 120_000

/** 命名会话首次启动等待（含 pretask、设备扫描与连接）。独立于任务时限。 */
export const SESSION_START_WAIT_MS = PRETASK_BUDGET_MS + 60_000

/** 会话 IPC 往返与进程调度的通信余量。 */
export const SESSION_IPC_MARGIN_MS = 30_000

/** 非 run 转发命令的保守等待上限（沿用旧值；本计划不扩大它的语义）。 */
export const DEFAULT_FORWARD_WAIT_MS = 600_000

/** 识别子进程：单例地板 / 每例预算 / 硬上限（与 daemon recoChildBudget 对齐）。 */
export const RECO_CHILD_MIN_MS = 90_000
export const RECO_CHILD_PER_CASE_MS = 5_000
export const RECO_CHILD_CAP_MS = 120_000

/** 识别调用等待相对子进程预算的准备 / 传输 / 收尾余量。 */
export const RECO_RESOURCE_MARGIN_MS = 20_000

/** 调用超时后的 ping 探活窗（与 client/daemon.ts 的实现一致）。 */
export const PING_WAIT_MS = 3_000

/** daemon 关闭前等待其自行收尾的时间（之后才硬杀）。 */
export const CLEANUP_WAIT_MS = 1_500

/** 合法时长：有限、非负、可安全传给 setTimeout。非法返回 null。 */
export function validDurationMs(ms: unknown): number | null {
  const n = typeof ms === 'number' ? ms : (typeof ms === 'string' && ms.trim() !== '' ? Number(ms) : NaN)
  if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) return null
  return Math.floor(n)
}

/**
 * 把"等待时长"收敛到可执行范围。非法输入回退到 fallback（fallback 本身也必须合法），
 * 0 允许（立即计时），但内部最小值取 1ms——0ms 的 setTimeout 语义与"不等待"不同。
 */
export function clampWaitMs(ms: unknown, fallback: number = TASK_DEFAULT_MS): number {
  const v = validDurationMs(ms)
  const f = validDurationMs(fallback) ?? TASK_DEFAULT_MS
  if (v === null) return Math.min(Math.max(1, f), TIMER_MAX_MS)
  return Math.min(Math.max(1, v), TIMER_MAX_MS)
}

/**
 * 解析任务时限（run --timeout）。返回 null 表示非法（NaN / 负值 / 溢出）——
 * 调用方应报 BAD_ARGUMENTS，不能把 NaN 或 Infinity 传给 daemon/setTimeout。
 */
export function parseTaskTimeoutMs(raw: unknown, fallback: number = TASK_DEFAULT_MS): number | null {
  if (raw === undefined || raw === null || raw === '') return fallback
  const v = validDurationMs(raw)
  if (v === null || v > TIMER_MAX_MS) return null
  return v
}

/** daemon 侧任务时限的归一（0 保留；正数至少 500ms，与 framed.mjs 一致）。 */
export function normalizeTaskTimeoutMs(taskTimeoutMs: number): number {
  const v = validDurationMs(taskTimeoutMs)
  if (v === null || v > TIMER_MAX_MS) throw new Error('任务时限必须是有限非负数且不超过 setTimeout 上限：' + String(taskTimeoutMs))
  return v === 0 ? 0 : Math.max(500, v)
}

/** run 调用的等待时限：覆盖 daemon 内准备 + 任务时限 + 收尾余量。 */
export function runCallWaitMs(taskTimeoutMs: number): number {
  const t = normalizeTaskTimeoutMs(taskTimeoutMs)
  if (t === 0) return RUN_WAIT_CAP_MS
  return Math.min(RUN_WAIT_CAP_MS, t + RUN_PREP_MARGIN_MS + RUN_WRAPUP_MARGIN_MS)
}

/**
 * 命名会话转发 `run` 的等待时限：在 run 调用等待之外，再加**可能启动会话**的预算
 *（pretask / 设备扫描 / 连接）与 IPC 余量。会话已存活时 mayStartSession=false。
 */
export function runSessionWaitMs(taskTimeoutMs: number, mayStartSession: boolean): number {
  const inner = runCallWaitMs(taskTimeoutMs)
  const outer = inner + SESSION_IPC_MARGIN_MS + (mayStartSession ? SESSION_START_WAIT_MS : 0)
  return Math.min(TIMER_MAX_MS, outer)
}

/** 识别子进程预算：用例越多放得越宽，但不超过 daemon 的硬上限。 */
export function recoChildBudgetMs(cases: number): number {
  const n = Number.isFinite(Number(cases)) ? Math.max(1, Math.floor(Number(cases))) : 1
  return Math.min(RECO_CHILD_CAP_MS, Math.max(RECO_CHILD_MIN_MS, n * RECO_CHILD_PER_CASE_MS))
}

/**
 * 识别调用等待：先定本层总剩余，再让子进程预算从中扣准备 / 传输 / 收尾。
 * 有父层剩余时取 `min(子进程预算 + 余量, 父层剩余)`。子预算是等待减去余量，
 * 准备阶段由调用等待承担；等待短于余量时子预算为 0，拒绝启动。
 */
export function recoCallWaitMs(cases: number, parentRemainingMs?: number): number {
  const want = recoChildBudgetMs(cases) + RECO_RESOURCE_MARGIN_MS
  if (parentRemainingMs === undefined) return Math.min(TIMER_MAX_MS, want)
  const rem = validDurationMs(parentRemainingMs) ?? 0
  return Math.max(0, Math.min(want, rem))
}

/** 父层剩余（或由它推出的调用等待）约束下的 reco 子进程预算：调用等待减去准备 / 收尾余量。 */
export function recoChildBudgetForParent(cases: number, parentRemainingMs?: number): number {
  const wait = recoCallWaitMs(cases, parentRemainingMs)
  return Math.max(0, Math.min(recoChildBudgetMs(cases), wait - RECO_RESOURCE_MARGIN_MS))
}

/**
 * daemon 启动子进程前的剩余超时：从已声明的子预算里扣掉本请求已耗时。
 * 不设 1s 地板——低预算抬到 1s 会反向放大，让本该立刻放弃的调用继续占坑。
 */
export function recoSpawnTimeoutMs(budgetMs: unknown, elapsedMs: unknown = 0): number {
  const budget = validDurationMs(budgetMs)
  if (budget === null || budget <= 0) return 0
  const elapsed = Math.max(0, validDurationMs(elapsedMs) ?? 0)
  const rem = budget - elapsed
  if (rem <= 0) return 0
  return Math.min(RECO_CHILD_CAP_MS, rem)
}

/** 单调时钟剩余量（进程内使用）。 */
export function remainingMs(deadline: number, now: number = performance.now()): number {
  if (!Number.isFinite(deadline) || !Number.isFinite(now)) return 0
  return Math.max(0, Math.floor(deadline - now))
}

/** 读 argv 里的 `--flag <值>` 或 `--flag=值`；没给返回 undefined，非法数字返回 NaN。 */
export function numericFlag(argv: string[], name: string): number | undefined {
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]
    if (t === name) {
      const raw = argv[i + 1]
      return raw === undefined ? NaN : Number(raw)
    }
    if (t.startsWith(name + '=')) return Number(t.slice(name.length + 1))
  }
  return undefined
}

/**
 * 一条待转发命令的等待预算。目前只有 run 需要按任务时限推导（阶段二的点名链路）；
 * 其余命令沿用旧的保守上限，不在这里假装知道它们的内部预算。
 */
export function forwardWaitForArgv(argv: string[], mayStartSession: boolean): number {
  if (argv[0] === 'run') {
    const raw = numericFlag(argv, '--timeout')
    const task = raw === undefined ? TASK_DEFAULT_MS : (Number.isFinite(raw) && raw >= 0 ? raw : null)
    if (task === null) return DEFAULT_FORWARD_WAIT_MS
    /* --project / --kind 会在会话内再走一次 ensureSession（可能跑 pretask 120s）；
     * 这部分是启动预算，不属于任务时限，但外层等待必须覆盖。 */
    const hasFlag = (flag: string): boolean => argv.some((t) => t === flag || t.startsWith(flag + '='))
    const needsStartup = mayStartSession || hasFlag('--project') || hasFlag('--kind')
    try {
      return runSessionWaitMs(task, needsStartup)
    } catch {
      /* 非法任务时限由实际命令报 BAD_ARGUMENTS；转发层不要先崩 */
      return DEFAULT_FORWARD_WAIT_MS
    }
  }
  return DEFAULT_FORWARD_WAIT_MS
}
