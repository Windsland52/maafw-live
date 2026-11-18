/**
 * 命名会话 / 一次性 CLI 的 **host 侧 run 取消身份**。
 *
 * 命名会话把 `run` 列为 exclusive 之后，真正的 daemon `run` 还要等 `ensureSession`
 *（连接 / 项目扫描 / pretask）。这段时间 `stop` 只能打到 daemon 的 `run_stop`，
 * 而 daemon 还没给这次任务分配 `runId`——连接一结束 host 仍会 `act.run`，旧 stop 不生效。
 *
 * 身份在 exclusive 请求进入时分配；`stop` 记下当前身份。`ensureSession` 返回后
 * 同一条 run 若已被取消，就不再提交 daemon。下一次 run 换新身份，旧 stop 不影响。
 * 不靠杀掉设备连接来取消。
 */
let seq = 0
let current = 0
let stopSeq = 0

/** 一条独占请求开始：分配新身份。返回值交给这条请求持有。 */
export function beginHostRun(): number {
  current = ++seq
  return current
}

/** 独占槽释放。只清自己的身份，避免 occupy 收尾误清下一条。 */
export function endHostRun(id?: number): void {
  if (id === undefined || id === current) current = 0
}

/** 当前未结束的 host run 身份；没有则 0。 */
export function currentHostRunId(): number {
  return current
}

/** `stop`：取消当前（或指定）host run。没有进行中的 run 时是空操作，不污染下一次。 */
export function cancelHostRun(id?: number): void {
  const target = id && id > 0 ? id : current
  if (target > 0) stopSeq = Math.max(stopSeq, target)
}

export function hostRunCancelled(id: number): boolean {
  return id > 0 && stopSeq >= id
}
