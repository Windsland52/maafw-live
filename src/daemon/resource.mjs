/**
 * 按序加载资源链，任一段失败即抛 `code: 'RESOURCE_LOAD'` 的错误。`run` 与识别子进程共用，
 * 两边的判据与措辞才不会分叉。
 *
 * 失败时 `wait()` 不抛，只把 status 置成非成功值——不查就会带着半份资源继续跑，
 * 最后表现成"任务失败、0 个节点"。6.x 的 get_load_detail 给出文件与节点；5.x 只有原生日志。
 */
export async function loadBundles(maa, res, dirs, total = dirs.length, base = 0) {
  for (let i = 0; i < dirs.length; i++) {
    let job = null
    let reason = ''
    try {
      job = res.post_bundle(dirs[i])
      await job.wait()
    } catch (e) { reason = String(e?.message ?? e) }
    const status = Number(job?.status)
    if (!reason && status === 3000) continue
    const detail = typeof res.get_load_detail === 'function' && job ? res.get_load_detail(job.id) : null
    const errors = Array.isArray(detail?.errors) ? detail.errors : []
    const why = errors.slice(0, 5).map((x) => [
      x.code, x.file && '文件 ' + x.file, x.node && '节点 ' + x.node,
      (x.field || x.pointer) && '字段 ' + (x.field || x.pointer), x.target && '目标 ' + x.target,
    ].filter(Boolean).join(' ')).join('；') || reason ||
      'status=' + status + '，具体文件与节点见原生日志的 ERR 行'
    const err = new Error('资源链加载失败：第 ' + (base + i + 1) + '/' + total + ' 段（' + dirs[i] + '）：' + why +
      '（当前 MaaFramework ' + maa.Global?.version + '）')
    throw Object.assign(err, { code: 'RESOURCE_LOAD', errors })
  }
}

/** 资源加载失败的回执；别的异常照抛。 */
export function resourceFailure(e) {
  if (e?.code !== 'RESOURCE_LOAD') throw e
  return { ok: false, code: e.code, error: e.message, ...(e.errors.length ? { errors: e.errors } : {}) }
}
