#!/usr/bin/env node
/**
 * 可控 run 桩 daemon：`run` 请求保持未完成，直到收到 `run_stop` 才回执。
 *
 * 用途：钉住命名会话阶段一的两条硬约束，不依赖真实游戏或几十秒硬等：
 *  - 长 run 期间 `stop` 必须到达 daemon 并解除 run（不是只让客户端提前返回）；
 *  - 长 run 期间缓存观测（frame status / frame get / events）必须能并行返回，
 *    且**不能**隐式发起 connect / screencap / stream_start。
 *
 * 协议与真 daemon 同形：stdin 逐行 JSON；`MAAFW_STUB_LOG` 记录每条请求（测试据此
 * 判断"run 已到达 daemon"与请求顺序）。
 */
import readline from 'node:readline'
import { appendFileSync } from 'node:fs'

const LOG = process.env.MAAFW_STUB_LOG
const CONNECT_MS = Math.max(0, Number(process.env.MAAFW_STUB_CONNECT_MS) || 0)
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const log = (m) => { if (LOG) { try { appendFileSync(LOG, JSON.stringify(m) + '\n') } catch { /* ignore */ } } }

/** 未完成的 run；`run_stop` 到达后用它回执 */
let pendingRun = null
let runSeq = 0

const sendReply = (id, data) => send({ kind: 'reply', id, ok: true, data })

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let m = null
  try { m = JSON.parse(line) } catch { return }
  if (!m || typeof m.cmd !== 'string') return
  log(m)
  switch (m.cmd) {
    case 'shutdown':
      process.exit(0)
      return
    case 'ping':
      sendReply(m.id, { ok: true, t: Date.now() })
      return
    case 'init':
      sendReply(m.id, {
        previewPath: '/tmp/stub-run/preview.png',
        daemonId: 'stub-run-control',
        framesDir: '/tmp/stub-run/frames',
        kfQuota: 1073741824,
      })
      return
    case 'connect': {
      const reply = { ok: true, session: { kind: 'adb', target: String(m.target ?? 'stub'), resolution: { w: 1280, h: 720 } } }
      if (CONNECT_MS > 0) {
        setTimeout(() => sendReply(m.id, reply), CONNECT_MS).unref()
        return
      }
      sendReply(m.id, reply)
      return
    }
    case 'disconnect':
      sendReply(m.id, { ok: true })
      return
    case 'stream_status':
      sendReply(m.id, { ok: true, running: false, fps: 10, scale: 480, maxFrames: 60, seq: runSeq, ring: 0, events: 0, full: [1280, 720], session: null })
      return
    case 'events_list':
      sendReply(m.id, { ok: true, total: 0, matched: 0, cap: 1200, truncated: false, events: [] })
      return
    case 'frame_get':
      runSeq = Math.max(runSeq, Number(m.seq) || runSeq)
      sendReply(m.id, {
        ok: true, path: '/tmp/stub-run/frame.png', bytes: 1234,
        w: 480, h: 270, seq: Number(m.seq) || 1, t: Date.now(), diff: 0,
        ctrlW: 1280, ctrlH: 720, source: 'l0-full', sourceResolution: 1,
        degraded: false, frameHash: 'stub-frame-hash',
      })
      return
    case 'run': {
      runSeq += 1
      pendingRun = { id: m.id, entry: String(m.entry ?? ''), startedAt: Date.now(), timeoutMs: Number(m.timeoutMs) || 0 }
      /* 不立即回执：测试用 stop 解锁。若 timeout>0，按任务时限自动结束（这里也提供
       * 一个可控的短超时分支，便于回归"任务超时停止 ≠ 调用等待超时"）。 */
      const t = Number(m.timeoutMs)
      if (t > 0) {
        setTimeout(() => {
          if (!pendingRun || pendingRun.id !== m.id) return
          sendReply(m.id, {
            ok: true,
            record: {
              ok: false, entry: String(m.entry ?? ''), status: 0, stopped: true,
              stopReason: 'timeout',
              timeoutMs: t, durationMs: Date.now() - pendingRun.startedAt, nodes: [],
              startSeq: null, endSeq: runSeq, framesCaptured: runSeq,
            },
          })
          pendingRun = null
        }, t).unref()
      }
      return
    }
    case 'run_stop': {
      const p = pendingRun
      pendingRun = null
      sendReply(m.id, { ok: true })
      if (p) {
        sendReply(p.id, {
          ok: true,
          record: {
            ok: false, entry: p.entry, status: 0, stopped: true,
            stopReason: 'run_stop',
            timeoutMs: p.timeoutMs, durationMs: Date.now() - p.startedAt, nodes: [],
            startSeq: null, endSeq: runSeq, framesCaptured: runSeq,
          },
        })
      }
      return
    }
    default:
      sendReply(m.id, { ok: true })
  }
})
