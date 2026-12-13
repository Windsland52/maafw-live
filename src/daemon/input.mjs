/** Maa Job.wait() 在失败时也可能正常返回。每一步都检查最终状态，保留最初的失败。 */
export async function performInput(ctrl, args, succeeded) {
  const kind = String(args.kind || 'click')
  const x = Number(args.x), y = Number(args.y)
  const contact = Number(args.contact ?? 0), pressure = Number(args.pressure ?? 1)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const failures = []
  async function post(step, ...values) {
    let status
    try {
      const job = ctrl[step](...values)
      await job.wait()
      status = Number(job.status)
      if (status === succeeded) return true
      throw new Error('status=' + status)
    } catch (e) {
      failures.push({ step, status: Number.isFinite(status) ? status : null,
        error: step + ' 失败：' + String(e?.message ?? e) })
      return false
    }
  }
  const invalid = (error) => ({ ok: false, code: 'BAD_ARGUMENTS', error })
  let details = {}
  switch (kind) {
    case 'click':
      await post('post_click', x, y, contact, pressure)
      break
    case 'dbclick':
      if (await post('post_click', x, y)) {
        await sleep(Math.max(20, Number(args.gap ?? 60)))
        await post('post_click', x, y)
      }
      break
    case 'press':
      if (await post('post_touch_down', contact, x, y, pressure)) {
        try { await sleep(Math.max(50, Number(args.duration ?? 800))) }
        finally { await post('post_touch_up', contact) }
      }
      break
    case 'swipe': {
      const { via: raw } = args
      const via = typeof raw === 'string' && raw.trim() ? raw.split(';').map(p => p.split(',')) : raw ?? []
      if (!Array.isArray(via) || via.some(p => !Array.isArray(p) || p.length !== 2)) {
        return invalid('via 需要 [[x,y],...] 或 "x,y;x,y"')
      }
      const path = [[args.x1, args.y1], ...via, [args.x2, args.y2]].map(p => p.map(Number))
      if (!path.flat().every(Number.isFinite)) return invalid('swipe 端点或 via 含非数字')
      const duration = Math.max(0, Number(args.duration ?? 300))
      if (!via.length) {
        await post('post_swipe', ...path[0], ...path[1], duration, contact, pressure)
        break
      }
      const stepMs = Math.max(8, Math.round(duration / (path.length - 1)))
      details = { path, viaCount: via.length, stepMs }
      if (await post('post_touch_down', contact, ...path[0], pressure)) {
        try {
          for (const p of path.slice(1)) {
            if (!await post('post_touch_move', contact, ...p, pressure)) break
            await sleep(stepMs)
          }
        } finally { await post('post_touch_up', contact) }
      }
      break
    }
    case 'touch_move': await post('post_touch_move', contact, x, y, pressure); break
    case 'touch_down': await post('post_touch_down', contact, x, y, pressure); break
    case 'touch_up': await post('post_touch_up', contact); break
    case 'key': await post('post_click_key', Number(args.code)); break
    case 'keys': {
      const codes = (Array.isArray(args.codes) ? args.codes : String(args.codes ?? '').split(/[+,]/)).map(Number)
      if (!codes.length || codes.some(c => !Number.isInteger(c) || c <= 0)) return invalid('keys 需要正整数键码')
      const down = []
      try {
        for (const code of codes) {
          if (!await post('post_key_down', code)) break
          down.push(code)
        }
        if (!failures.length) await sleep(Math.max(20, Number(args.hold ?? 60)))
      } finally {
        for (const code of down.reverse()) await post('post_key_up', code)
      }
      break
    }
    case 'scroll': await post('post_scroll', Number(args.dx ?? 0), Number(args.dy ?? 0)); break
    case 'move': await post('post_relative_move', Number(args.dx ?? 0), Number(args.dy ?? 0)); break
    case 'text': await post('post_input_text', String(args.text ?? '')); break
    case 'app': await post(args.action === 'stop' ? 'post_stop_app' : 'post_start_app', String(args.intent ?? '')); break
    default: return invalid('unknown input kind: ' + kind)
  }
  if (failures.length) return { ok: false, code: 'INPUT_FAILED', ...failures[0], failures, ...details }
  return { ok: true, ...details }
}
