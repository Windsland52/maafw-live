/**
 * run 任务级结论词：**只有这一份判据**，一次性 CLI 与 REPL 都读它。
 *
 * `status:0 + stopped:true` 单看 status 会被读成完成。超时截断必须来自明确的停止事实
 *（`stopReason === 'timeout'`），不能单凭「总耗时 ≥ 任务预算」——准备阶段的资源加载 /
 * 起始截图也计入 durationMs，手动 stop 时总耗时仍可能超过 --timeout，却从未开过任务计时。
 */

export interface RunRecordLike {
  ok?: boolean
  status?: unknown
  stopped?: boolean
  /** daemon 给出的停止原因：timeout = 任务时限到了自己 post_stop；run_stop = 调用方停止；cancelled = 任务内部自己停的 */
  stopReason?: string | null
  timeoutMs?: number
  durationMs?: number
}

/** 任务没提交时的补救建议。daemon 只陈述事实，CLI 选项名只在这里出现。 */
export function runFailureHint(code: unknown): string | undefined {
  return /^AGENT_/.test(String(code))
    ? '先修好 agent；确定这个任务用不到 custom 节点时加 --allow-no-agent' : undefined
}

export const STILL_RUNNING_WARNING = '任务已停止，但它正在执行的动作还没结束，仍可能在操作设备：结束前新的 run 与输入会被拒绝'

export type RunVerdictKind = 'ok' | 'timeout' | 'stopped' | 'fail' | 'unknown'

export function runTaskVerdict(rec: RunRecordLike | null | undefined): { kind: RunVerdictKind; timedOut: boolean } {
  if (!rec) return { kind: 'unknown', timedOut: false }
  if (rec.ok === true) return { kind: 'ok', timedOut: false }
  if (rec.stopReason === 'timeout') return { kind: 'timeout', timedOut: true }
  if (rec.stopReason === 'run_stop' || rec.stopReason === 'cancelled') return { kind: 'stopped', timedOut: false }
  /* 旧回执没有 stopReason：仍用 timeoutMs 自证，但任务没启动（status 空）不许说超时 */
  const budget = typeof rec.timeoutMs === 'number' ? rec.timeoutMs : null
  const ranFull = rec.stopped === true && budget !== null && budget > 0
    && typeof rec.durationMs === 'number' && rec.durationMs >= budget
    && rec.status !== null && rec.status !== undefined
  if (ranFull) return { kind: 'timeout', timedOut: true }
  if (rec.stopped === true) return { kind: 'stopped', timedOut: false }
  return { kind: 'fail', timedOut: false }
}
