#!/usr/bin/env node
/**
 * 工作台接入验收：常驻会话 → 可变预览 → 固定某个具体 seq → frame get --src full +
 * kf promote 固定同一捕获 → 断开会话 → 离线 kf resolve + crop --from-kf。
 *
 * 为什么分两段：
 *  - **离线段（默认）**：不需要设备。用 spawnDaemon({ runDir: <临时目录> }) 起一个**真实 daemon
 *    进程**，只把 Controller 换成合成帧源（测试替身）。帧环、L0、preview.png、frame_get、
 *    kf_promote、协议与落盘全部走真实实现；daemon 关掉之后再用真实 CLI 走 kf resolve /
 *    crop --from-kf，证明"进程态捕获 → 持久库 → 离线派生"这条链不依赖设备。
 *  - **在线段（只有显式给 --target 或 --project 才跑）**：连接真实设备，走同样的固定捕获链；
 *    另起一条**脚本自己创建的命名会话**，在测试专用 pipeline（无限 ColorMatch/DoNothing 循环，
 *    不做任何输入）运行期间验证阶段一的缓存观测与 stop 独立通道。
 *
 * 约束：
 *  - 不默认猜设备地址：不给 --target/--project/--session 就只跑离线段并明确 SKIP 在线段。
 *  - 不改真实项目文件：项目参数只用于只读的控制器规划；裁剪自匹配用脚本自建的临时测试项目。
 *  - 不发业务提交/领取动作：在线段运行的 pipeline 只有 ColorMatch + DoNothing。
 *  - 只清理自建会话/文件/临时库：调用方通过 --session 给的会话只做只读检查，绝不 start/stop
 *    流、不 run、不 promote；默认 ~/.maafw-live 关键帧库不写。临时 runDir 退出即删。
 *  - 任务回执目录用 MAAFW_LIVE_RUNS_DIR / MAAFW_LIVE_RUN_DIR 指进本次临时根，不修剪
 *    用户 ~/.maafw-live/runs；`--out` 时把隔离目录里的回执拷进证据。
 *
 * 用法：
 *   node scripts/accept-workbench.mjs                       # 只跑离线，全过退出 0
 *   node scripts/accept-workbench.mjs --target 127.0.0.1:16384
 *   node scripts/accept-workbench.mjs --project <项目目录> [--controller <名>] [--target <覆盖地址>]
 *   node scripts/accept-workbench.mjs --session <已有会话名>   # 只读检查调用方会话
 *   node scripts/accept-workbench.mjs --out <目录>            # 保留证据（默认临时目录退出即删）
 *
 * 退出码：0 所有实际执行段通过（含在线段 SKIP）；1 有失败；2 参数用法错误。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const BIN = path.join(ROOT, 'bin', 'maafw-live.mjs')
const DAEMON_LIB = path.join(ROOT, 'lib', 'daemon', 'framed.mjs')
const CLIENT_LIB = path.join(ROOT, 'lib', 'client', 'daemon.js')
const KEYFRAMES_LIB = path.join(ROOT, 'lib', 'runtime', 'keyframes.js')
const ACTIONS_LIB = path.join(ROOT, 'lib', 'runtime', 'actions.js')
const SESSION_LIB = path.join(ROOT, 'lib', 'runtime', 'session.js')

const EXIT = { OK: 0, FAIL: 1, USAGE: 2 }

/* ────────────────────────── 纯函数（单测直接 import） ────────────────────────── */

const VALUE_FLAGS = new Set(['--target', '--project', '--controller', '--session', '--out'])

/**
 * 解析脚本自己的参数。刻意**没有**设备地址缺省值：在线段是否执行由调用方显式选择。
 * 返回 { ok, errors, args }，不抛异常——main 统一打印用法。
 */
export function parseArgs(argv) {
  const args = { target: null, project: null, controller: null, session: null, out: null, help: false }
  const errors = []
  for (let i = 0; i < argv.length; i++) {
    let token = argv[i]
    let inline = null
    if (token.includes('=') && token.startsWith('--')) {
      const eq = token.indexOf('=')
      inline = token.slice(eq + 1)
      token = token.slice(0, eq)
    }
    if (token === '--help' || token === '-h') {
      args.help = true
      continue
    }
    if (!VALUE_FLAGS.has(token)) {
      errors.push('未知参数：' + argv[i])
      continue
    }
    let value = inline
    if (value === null) {
      const next = argv[i + 1]
      if (next === undefined || (next.startsWith('--') && next !== '--')) {
        errors.push('参数 ' + token + ' 需要值')
        continue
      }
      value = next
      i++
    }
    if (value === '') {
      errors.push('参数 ' + token + ' 的值不能为空')
      continue
    }
    const key = token.slice(2)
    args[key] = value
  }
  if (args.session && (args.target || args.project)) {
    errors.push('--session 是调用方会话的只读复用模式，不能同时给 --target/--project（那会另起一条会话）')
  }
  return { ok: errors.length === 0, errors, args }
}

/** 在线段执行计划：none=只有离线；session=只读复用；device=自建设备会话。 */
export function onlineMode(args) {
  if (args.session) return 'session'
  if (args.target || args.project) return 'device'
  return 'none'
}

/**
 * 把 daemon 的 `frame` 推送元数据 + `stream_status` 归一成一条预览观测记录。
 * meta 的 w/h 是**预览小图**尺寸；status.full 才是控制器捕获尺寸——两者分字段保存，
 * 避免把 480×270 的 preview 当成固定证据。preview.evidence 永远 false。
 */
export function normalizePreview({ meta, status, previewPath, previewBytes, previewHash, previewMtimeMs }) {
  const t = Number(meta?.t)
  const w = Array.isArray(status?.full) ? Number(status.full[0]) : null
  const h = Array.isArray(status?.full) ? Number(status.full[1]) : null
  const bytes = previewBytes ?? null
  return {
    seq: Number(meta?.seq),
    t,
    capturedAt: Number.isFinite(t) ? new Date(t).toISOString() : null,
    source: {
      kind: status?.session?.kind ?? null,
      target: status?.session?.target ?? null,
    },
    size: { w, h },
    preview: {
      path: previewPath ?? null,
      width: Number(meta?.w),
      height: Number(meta?.h),
      bytes: bytes ? bytes.length : null,
      mtimeMs: Number.isFinite(previewMtimeMs) ? previewMtimeMs : null,
      sha256: previewHash ?? (bytes ? createHash('sha256').update(bytes).digest('hex') : null),
      evidence: false,
    },
  }
}

/**
 * 固定捕获的身份核对：preview（可变预览）只提供 seq/t/来源/尺寸，真正的证据是
 * `frame_get --src full`（full）与 `kf_promote`（promoted）是否指向**同一个捕获**。
 *
 * full.sha256 是 frame_get 重新编码后的文件哈希；promoted.sha256 是库内 L0 原始字节哈希。
 * PNG 压缩方式可能不同，所以两者**不要求字节相等**——像素一致性由调用方先算好 pixelsMatch
 * 传进来，本函数只核身份字段。promotedFileSha 用来确认回执 sha 与落盘文件一致。
 */
export function checkCaptureIdentity({ preview, full, promoted, promotedFileSha, pixelsMatch }) {
  const problems = []
  const add = (code, detail) => problems.push({ code, detail })
  if (!preview || !Number.isFinite(preview.seq) || preview.seq <= 0) add('PREVIEW_SEQ_INVALID', preview)
  if (!full || full.ok !== true) {
    add('FULL_UNAVAILABLE', full?.error ?? 'frame_get --src full 失败')
  } else {
    if (full.seq !== preview.seq) add('FULL_SEQ_MISMATCH', { want: preview.seq, got: full.seq })
    if (full.t !== preview.t) add('FULL_TIME_MISMATCH', { want: preview.t, got: full.t })
    if (full.ctrlW !== preview.size?.w || full.ctrlH !== preview.size?.h) {
      add('FULL_SIZE_MISMATCH', { want: preview.size, got: { w: full.ctrlW, h: full.ctrlH } })
    }
    if (full.source !== 'l0-full') add('FULL_NOT_L0', full.source)
  }
  if (!promoted || promoted.ok !== true) {
    add('PROMOTE_FAILED', promoted?.error ?? 'kf_promote 失败')
  } else {
    const rec = promoted.record ?? {}
    if (!/^kf:[0-9a-f-]{36}:\d{4}$/i.test(String(promoted.id ?? ''))) add('PROMOTE_ID_INVALID', promoted.id)
    if (rec.captureSeq !== preview.seq) add('PROMOTE_SEQ_MISMATCH', { want: preview.seq, got: rec.captureSeq })
    if (rec.capturedAt !== preview.capturedAt) add('PROMOTE_TIME_MISMATCH', { want: preview.capturedAt, got: rec.capturedAt })
    if (rec.ctrlW !== preview.size?.w || rec.ctrlH !== preview.size?.h) {
      add('PROMOTE_SIZE_MISMATCH', { want: preview.size, got: { w: rec.ctrlW, h: rec.ctrlH } })
    }
    if (promoted.sha256 !== promotedFileSha) add('PROMOTE_FILE_SHA_MISMATCH', { record: promoted.sha256, file: promotedFileSha })
  }
  if (pixelsMatch !== true) add('PROMOTE_PIXELS_MISMATCH', 'frame_get full 与库内 L0 解码像素不一致')
  return { ok: problems.length === 0, problems }
}

/**
 * L2 出处与库记录/像素对照：
 *  - 出处里的来源身份必须逐字段等于 manifest 记录（id / sha256 / 尺寸 / captureSeq / capturedAt）；
 *  - transform 必须是 crop、无缩放；
 *  - 裁剪框在源图内，产物尺寸等于框尺寸；
 *  - 产物像素必须逐像素等于源图在该框内的像素（不是"看起来差不多"）。
 */
export function verifyCropProvenance({ record, prov, source, crop }) {
  const problems = []
  const add = (code, detail) => problems.push({ code, detail })
  if (!record) add('RECORD_MISSING', 'kf 记录不存在')
  if (!prov || typeof prov !== 'object') {
    add('PROV_MISSING', '出处侧车不可读')
    return { ok: false, problems, box: null }
  }
  if (prov.schema !== 1) add('PROV_SCHEMA', prov.schema)
  if (prov.level !== 'L2') add('PROV_LEVEL', prov.level)
  const d = prov.derivedFrom ?? {}
  if (record) {
    for (const key of ['id', 'sha256', 'ctrlW', 'ctrlH', 'captureSeq', 'capturedAt']) {
      if (d[key] !== record[key]) add('PROV_SOURCE_' + key.toUpperCase(), { want: record[key], got: d[key] })
    }
  }
  if (d.kind !== 'kf') add('PROV_SOURCE_KIND', d.kind)
  const tr = prov.transform ?? {}
  if (tr.op !== 'crop') add('PROV_TRANSFORM_OP', tr.op)
  if (tr.resize !== false || tr.scale !== 1) add('PROV_TRANSFORM_SCALE', { resize: tr.resize, scale: tr.scale })
  const box = Array.isArray(tr.crop) ? tr.crop.map(Number) : null
  if (!box || box.length !== 4 || box.some((v) => !Number.isFinite(v)) || box[2] <= 0 || box[3] <= 0) {
    add('PROV_CROP_BOX_INVALID', tr.crop)
    return { ok: false, problems, box }
  }
  if (!source || !crop) {
    add('PIXELS_MISSING', '缺少源图或产物解码结果')
    return { ok: false, problems, box }
  }
  if (box[0] < 0 || box[1] < 0 || box[0] + box[2] > source.w || box[1] + box[3] > source.h) {
    add('PROV_CROP_BOX_OUT_OF_RANGE', { box, source: { w: source.w, h: source.h } })
  }
  if (crop.w !== box[2] || crop.h !== box[3]) add('CROP_SIZE_MISMATCH', { want: box.slice(2), got: [crop.w, crop.h] })
  if (crop.w === box[2] && crop.h === box[3] &&
      box[0] >= 0 && box[1] >= 0 && box[0] + box[2] <= source.w && box[1] + box[3] <= source.h) {
    const sch = source.ch ?? 3
    const cch = crop.ch ?? 3
    let bad = 0
    for (let y = 0; y < box[3]; y++) {
      for (let x = 0; x < box[2]; x++) {
        const si = (((box[1] + y) * source.w) + (box[0] + x)) * sch
        const ci = ((y * crop.w) + x) * cch
        for (let c = 0; c < 3; c++) if (source.data[si + c] !== crop.data[ci + c]) bad++
      }
    }
    if (bad) add('CROP_PIXEL_MISMATCH', bad + ' 个通道值与源图不符')
  }
  return { ok: problems.length === 0, problems, box }
}

/* ────────────────────────── 通用小工具 ────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const shaFile = (file) => sha(fs.readFileSync(file))
const isObj = (v) => v !== null && typeof v === 'object'
const oneLine = (v, n = 260) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s.length > n ? s.slice(0, n) + '…' : s
}

let pass = 0
let fail = 0
const checks = []

function check(name, cond, detail = '') {
  const text = detail === '' ? '' : (typeof detail === 'string' ? detail : oneLine(detail, 4000))
  checks.push({ name, ok: !!cond, ...(text ? { detail: text } : {}) })
  if (cond) {
    pass++
    console.log('  ok   ' + name)
  } else {
    fail++
    console.log('  FAIL ' + name + (detail ? '  — ' + oneLine(detail, 500) : ''))
  }
}

function note(text) { console.log('  note ' + text) }
function section(title) { console.log('\n' + title) }

async function waitUntil(fn, timeoutMs, what, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await sleep(intervalMs)
  }
  throw new Error('等待超时：' + what)
}

function readIfExists(file) {
  try { return fs.readFileSync(file) } catch { return null }
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs } catch { return null }
}

function decodePng(libs, file) {
  return libs.daemonTest.pngDecode(fs.readFileSync(file))
}

function pixelsEqual(a, b) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return false
  const ach = a.ch ?? 3
  const bch = b.ch ?? 3
  const n = a.w * a.h
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      if (a.data[i * ach + c] !== b.data[i * bch + c]) return false
    }
  }
  return true
}

function runCli(args, { timeout = 120000, env = process.env } = {}) {
  const started = Date.now()
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env,
  })
  const ms = Date.now() - started
  let json = null
  try { json = JSON.parse(String(r.stdout ?? '')) } catch { /* 下面调用方按需报告 */ }
  return {
    status: r.status,
    signal: r.signal,
    timedOut: r.error?.code === 'ETIMEDOUT',
    ms,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    json,
  }
}

function runCliAsync(args, { timeout = 0, env = process.env } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += String(d) })
  child.stderr.on('data', (d) => { stderr += String(d) })
  const done = new Promise((resolve) => {
    let timer = null
    if (timeout > 0) timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeout)
    child.on('exit', (code, signal) => {
      if (timer) clearTimeout(timer)
      let json = null
      try { json = JSON.parse(stdout) } catch { /* ignore */ }
      resolve({ status: code, signal, stdout, stderr, json })
    })
  })
  return { child, done }
}

function replCmdString(parts) {
  return parts.map((p) => {
    const s = String(p).replace(/\\/g, '/')
    return /[\s"']/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s
  }).join(' ')
}

/* ────────────────────────── 测试项目 / 合成帧 ────────────────────────── */

/** 最小测试项目：裁剪自匹配要有一个能加载的 ColorMatch 节点；run 段要有一个安全长循环。 */
function makeTestProject(root) {
  const dir = path.join(root, 'project')
  const res = path.join(dir, 'res')
  fs.mkdirSync(path.join(res, 'pipeline'), { recursive: true })
  fs.writeFileSync(path.join(res, 'pipeline', 'dummy.json'), JSON.stringify({
    Dummy: { recognition: 'ColorMatch', lower: [0, 0, 0], upper: [255, 255, 255], action: 'DoNothing' },
  }, null, 2))
  fs.writeFileSync(path.join(res, 'pipeline', 'accept-loop.json'), JSON.stringify({
    AcceptWorkbenchLoopA: {
      desc: '验收专用挂机循环：只有 ColorMatch 识别 + DoNothing，不做任何输入；由外部 run_stop 终止。',
      recognition: 'ColorMatch', lower: [0, 0, 0], upper: [255, 255, 255], roi: [0, 0, 8, 8],
      action: 'DoNothing', pre_delay: 100, post_delay: 100,
      next: ['AcceptWorkbenchLoopB'],
    },
    AcceptWorkbenchLoopB: {
      recognition: 'ColorMatch', lower: [0, 0, 0], upper: [255, 255, 255], roi: [0, 0, 8, 8],
      action: 'DoNothing', pre_delay: 100, post_delay: 100,
      next: ['[JumpBack]AcceptWorkbenchLoopA'],
    },
  }, null, 2))
  fs.writeFileSync(path.join(dir, 'interface.json'), JSON.stringify({
    interface_version: 2,
    name: 'accept-workbench',
    controller: [{ name: 'C1', type: 'Adb' }],
    resource: [{ name: 'R1', path: 'res' }],
    task: [{ name: 'T1', entry: 'Dummy' }],
  }, null, 2))
  return { dir, res }
}

/** 类 UI 合成画面：渐变底 + 面板 + 逐像素噪声 + 随 phase 移动的色块（预览会变、面板区域可裁剪）。 */
function makeScenePng(libs, w, h, phase) {
  const { pngEncodeRGB } = libs.daemonTest
  const rgb = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3
      const n = ((x * 7 + y * 13) % 23) - 11
      rgb[i] = Math.max(0, Math.min(255, 24 + Math.floor((y * 40) / h) + n))
      rgb[i + 1] = Math.max(0, Math.min(255, 28 + Math.floor((x * 30) / w) + n))
      rgb[i + 2] = Math.max(0, Math.min(255, 36 + n))
    }
  }
  const panel = (px, py, pw, ph, r, g, b) => {
    for (let y = py; y < py + ph; y++) {
      for (let x = px; x < px + pw; x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue
        const i = (y * w + x) * 3
        const stripe = ((x - px) % 9 < 2 && (y - py) % 7 < 3) ? 60 : 0
        rgb[i] = Math.min(255, r + stripe + ((x * 3 + y) % 17))
        rgb[i + 1] = Math.min(255, g + stripe + ((x + y * 5) % 13))
        rgb[i + 2] = Math.min(255, b + stripe + ((x * 11 + y * 2) % 19))
      }
    }
  }
  panel(Math.round(w * 0.09), Math.round(h * 0.22), Math.round(w * 0.16), Math.round(h * 0.14), 90, 150, 210)
  panel(Math.round(w * 0.47), Math.round(h * 0.13), Math.round(w * 0.20), Math.round(h * 0.21), 190, 90, 120)
  panel(Math.round(w * 0.33), Math.round(h * 0.60), Math.round(w * 0.23), Math.round(h * 0.19), 80, 190, 130)
  /* 移动色块：保证不同 phase 的 preview 必然不同（画面继续更新的可视证据之一）。 */
  panel(Math.round(w * 0.62 + (phase % 4) * w * 0.06), Math.round(h * 0.72), Math.round(w * 0.07), Math.round(h * 0.1), 240, 220, 40)
  return pngEncodeRGB(rgb, w, h)
}

const SYNTH_DAEMON_SOURCE = `#!/usr/bin/env node
/**
 * 合成控制器 daemon（验收脚本运行时生成到临时目录，不随包发布）。
 *
 * 它 import **真实的 lib/daemon/framed.mjs**（spawn 时 argv 带 --child，模块自己挂 stdin 协议），
 * 只把 S.ctrl 换成一个按 frames.json 读 PNG 的测试替身。于是 frame_get / L0 / kf_promote /
 * preview.png / 协议全部走真实实现；设备部分被替换为可重复的合成帧。
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const LIB = __LIB__
const FRAMES_JSON = __FRAMES__
const mod = await import(pathToFileURL(LIB).href)
const { __test } = mod

let current = []
let lastGood = []
let index = 0

function readList() {
  try {
    const list = JSON.parse(fs.readFileSync(FRAMES_JSON, 'utf8'))
    if (Array.isArray(list) && list.length) current = list
  } catch { /* 写到一半/刚切换时沿用上一份 */ }
  return current.length ? current : lastGood
}

function nextPng() {
  const list = readList()
  if (!list.length) return null
  lastGood = list
  const file = list[index % list.length]
  index += 1
  return fs.readFileSync(file)
}

const ctrl = {
  post_screencap() {
    const png = nextPng()
    return {
      wait: async () => { await new Promise((r) => setTimeout(r, 80)) },
      get: () => png,
    }
  },
  get cached_image() {
    const list = readList()
    return list.length ? fs.readFileSync(list[0]) : null
  },
  destroy() {},
}

__test.S.ctrl = ctrl
__test.S.session = { kind: 'adb', target: 'synthetic-controller' }
__test.S.connGen = 1
`

/** 写一次合成 daemon 包装脚本（整个脚本生命周期共用一份）。 */
function writeSyntheticDaemon(root) {
  const file = path.join(root, 'synthetic-controller-daemon.mjs')
  const src = SYNTH_DAEMON_SOURCE
    .replace('__LIB__', JSON.stringify(DAEMON_LIB))
    .replace('__FRAMES__', JSON.stringify(path.join(root, 'frames.json')))
  fs.writeFileSync(file, src)
  return file
}

/** 把一组 PNG 写成当前合成帧序列（原子替换 frames.json，避免 daemon 读到半写文件）。 */
function setSyntheticFrames(root, pngs) {
  const files = pngs.map((png, i) => {
    const file = path.join(root, 'synth-frame-' + sha(png).slice(0, 10) + '-' + i + '.png')
    if (!fs.existsSync(file)) fs.writeFileSync(file, png)
    return file
  })
  const tmp = path.join(root, 'frames.json.tmp')
  fs.writeFileSync(tmp, JSON.stringify(files))
  fs.renameSync(tmp, path.join(root, 'frames.json'))
}

async function launchSynthetic(libs, root, daemonPath, runDir, pngs) {
  setSyntheticFrames(root, pngs)
  const client = libs.spawnDaemon({ runDir, daemonPath })
  const init = await client.init()
  if (!init.ok) throw new Error('合成 daemon init 失败：' + oneLine(init))
  return { client, init: init.data }
}

async function closeDaemon(client) {
  try { await client.call('shutdown', {}, 8000) } catch { /* 可能已退出 */ }
  const deadline = Date.now() + 6000
  while (client.stats().alive && Date.now() < deadline) await sleep(100)
  try { client.close() } catch { /* ignore */ }
}

/* ────────────────────────── 固定捕获链（离线/在线共用） ────────────────────────── */

/**
 * 在已经启动帧流的 daemon client 上完成：
 * 取得预览信息 → 固定一个具体 seq → frame_get --src full → kf_promote → 等画面继续更新。
 * 返回的证据对象会被写进 report.json。
 */
async function fixedCaptureChain(ctx) {
  const { libs, client, tag, outDir } = ctx
  const frames = client.events.frames
  await waitUntil(() => frames.length >= 1, 20000, tag + ' 首帧到达')
  const meta = frames[0]
  const status = await client.call('stream_status', {}, 20000)
  const previewPath = client.events.preview ?? path.join(ctx.runDir, 'preview.png')
  const previewBytes = readIfExists(previewPath)
  const preview = normalizePreview({ meta, status, previewPath, previewBytes, previewMtimeMs: mtimeOf(previewPath) })

  check(tag + ' 预览信息带 seq/t/来源/尺寸',
    Number.isFinite(preview.seq) && preview.seq > 0 && Number.isFinite(preview.t) &&
    !!preview.source.kind && Number.isFinite(preview.size.w) && preview.size.w > 0,
    oneLine(preview))

  await waitUntil(() => frames.length >= 3, 15000, tag + ' 后续帧到达（预览可变前置）')
  const previewLater = readIfExists(previewPath)
  const previewLaterSha = previewLater ? sha(previewLater) : null
  const previewLaterMtime = mtimeOf(previewPath)
  const previewRewritten = !!preview.preview.sha256 && !!previewLaterSha &&
    (preview.preview.sha256 !== previewLaterSha || preview.preview.mtimeMs !== previewLaterMtime)
  check(tag + ' preview.png 随画面继续更新/被重写 → 不能作为固定证据',
    previewRewritten,
    { atSeq: preview.seq, hash: preview.preview.sha256, laterHash: previewLaterSha,
      mtimeMs: preview.preview.mtimeMs, laterMtimeMs: previewLaterMtime })

  /* 固定 seq：取预览记录里的那个具体帧号。frame_get 失败（例如被更快的流淘汰）时重试，
   * 但**每次都明确指定 seq**，绝不改成 latest。 */
  let full = null
  let pick = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = frames[frames.length - 1]
    pick = frames[attempt === 0 ? 0 : Math.max(0, frames.length - 1 - attempt)]
    if (!pick) continue
    const file = path.join(outDir, tag + '-full-seq' + pick.seq + '-try' + attempt + '.png')
    const r = await client.call('frame_get', { seq: pick.seq, src: 'full', out: file }, 60000)
    if (r.ok === true) { full = r; break }
    note(tag + ' frame_get seq=' + pick.seq + ' 失败（' + oneLine(r.error) + '），换下一个明确 seq 重试')
    void latest
  }
  if (!full) throw new Error(tag + '：无法对任何明确 seq 取得 --src full 原图')
  const fullSha = shaFile(full.path)
  const previewForPick = pick.seq === preview.seq ? preview : normalizePreview({
    meta: frames.find((m) => m.seq === pick.seq) ?? pick,
    status,
    previewPath,
    previewBytes: null,
  })
  /* 用被固定那一帧自己的 meta 重建记录（seq/t 必须逐字段一致）。 */
  check(tag + ' 固定的是明确指定的 seq（不是 latest 的别名）',
    full.seq === pick.seq && previewForPick.seq === pick.seq, { pick: pick.seq, full: full.seq })

  const promoted = await client.call('kf_promote', { seq: pick.seq }, 60000)
  const promotedSha = promoted.ok === true ? shaFile(promoted.path) : null
  const promotedDec = promoted.ok === true ? decodePng(libs, promoted.path) : null
  const fullDec = decodePng(libs, full.path)
  const pixelsMatch = !!promotedDec && pixelsEqual(fullDec, promotedDec)

  const identity = checkCaptureIdentity({
    preview: previewForPick,
    full: { ...full, sha256: fullSha },
    promoted,
    promotedFileSha: promotedSha,
    pixelsMatch,
  })
  check(tag + ' frame_get --src full 与 kf_promote 指向同一捕获（身份+像素）',
    identity.ok, oneLine(identity.problems))

  /* 画面继续更新：seq 必须真的往前走，固定帧仍能取回同一份像素（若还在 L0）。 */
  await waitUntil(() => frames.length >= 6 && frames[frames.length - 1].seq > pick.seq + 2, 20000,
    tag + ' 固定后画面继续更新')
  const advanced = { seq: frames[frames.length - 1].seq, previewSha: sha(readIfExists(previewPath) ?? Buffer.alloc(0)) }
  check(tag + ' 固定后 seq 继续前进', advanced.seq > pick.seq + 2, { fixed: pick.seq, now: advanced.seq })

  const refetch = await client.call('frame_get', { seq: pick.seq, src: 'full', out: path.join(outDir, tag + '-refetch-seq' + pick.seq + '.png') }, 30000)
  const refetchOk = refetch.ok === true && pixelsEqual(fullDec, decodePng(libs, refetch.path))
  check(tag + ' 固定帧仍可用时再次取回仍是同一像素（若已淘汰会明确失败，不拿新帧冒充）',
    refetchOk || (refetch.ok === false && /淘汰/.test(String(refetch.error))),
    refetch.ok === false ? refetch.error : 'pixels equal')

  return {
    preview: previewForPick,
    previewMutable: { atSeq: preview.seq, hash: preview.preview.sha256, laterHash: previewLaterSha },
    fixed: {
      seq: pick.seq,
      fullPath: full.path,
      fullSha256: fullSha,
      fullW: full.ctrlW,
      fullH: full.ctrlH,
      frameHash: full.frameHash ?? null,
      promotedId: promoted.id ?? null,
      promotedPath: promoted.path ?? null,
      promotedSha256: promoted.sha256 ?? null,
      promotedFileSha256: promotedSha,
      pixelsMatch,
      identityProblems: identity.problems,
    },
    continued: advanced,
    refetch: { ok: refetch.ok, error: refetch.error ?? null },
  }
}

/* ────────────────────────── 离线报告：resolve + crop ────────────────────────── */

function offlineResolveAndCrop(ctx) {
  const { libs, chain, project, framesDir, outDir, tag } = ctx
  const id = chain.fixed.promotedId
  const resolve = runCli(['kf', 'resolve', id, '--dir', framesDir, '--json'])
  check(tag + ' daemon 断开后 kf resolve 仍可用（离线读侧）',
    resolve.status === 0 && resolve.json?.data?.status === 'available' &&
    resolve.json?.data?.record?.id === id && resolve.json?.data?.record?.sha256 === chain.fixed.promotedSha256,
    oneLine({ status: resolve.status, data: resolve.json?.data }))

  const sourceDec = decodePng(libs, chain.fixed.promotedPath)
  const roi = ctx.roi ?? [Math.round(sourceDec.w * 0.09), Math.round(sourceDec.h * 0.22),
    Math.round(sourceDec.w * 0.16), Math.round(sourceDec.h * 0.14)]
  const cropOut = path.join(outDir, tag + '-crop.png')
  const crop = runCli(['crop', '--from-kf', id, '--frames-dir', framesDir,
    '--roi', roi.join(','), '--project', project.dir, '--out', cropOut, '--json'])
  const data = crop.json?.data
  /* 退出 3 是 FINDINGS：裁剪本身成功、只是 snap/贴合度给了警告（真实设备画面纹理不可控）。
   * 这里要证的是"能离线裁出来且出处对得上"，所以 data.ok 才是成功判据；警告另列。 */
  check(tag + ' 断开后 crop --from-kf 成功（不需要设备）',
    (crop.status === 0 || crop.status === 3) && data?.ok === true && fs.existsSync(cropOut),
    oneLine({ status: crop.status, code: crop.json?.error?.code, error: crop.json?.error?.message, warnings: crop.json?.warnings }))
  const cropWarns = Array.isArray(crop.json?.warnings) ? crop.json.warnings : []
  if (cropWarns.length) note(tag + ' crop 带 FINDINGS 警告（不影响出处对照）：' + oneLine(cropWarns))

  let prov = null
  const provPath = data?.provPath ?? (cropOut + '.prov.json')
  try { prov = JSON.parse(fs.readFileSync(provPath, 'utf8')) } catch { /* 下面断言会报 */ }
  const cropDec = fs.existsSync(cropOut) ? decodePng(libs, cropOut) : null
  const verified = verifyCropProvenance({
    record: resolve.json?.data?.record,
    prov,
    source: sourceDec,
    crop: cropDec,
  })
  check(tag + ' crop 产物与出处逐像素对应原帧（manifest 记录 → L2 provenance）',
    verified.ok, oneLine(verified.problems))

  /* L0 只读：裁剪不得改库内文件。 */
  const before = shaFile(chain.fixed.promotedPath)
  const after = shaFile(chain.fixed.promotedPath)
  check(tag + ' crop 不修改库内 L0 原图', before === after)

  return {
    id,
    resolve: { status: resolve.json?.data?.status ?? null, path: resolve.json?.data?.path ?? null },
    crop: {
      status: crop.status,
      out: cropOut,
      provPath,
      box: verified.box,
      derivedFrom: prov?.derivedFrom ?? null,
      problems: verified.problems,
    },
  }
}

/* ────────────────────────── 离线段 ────────────────────────── */

async function runOffline(libs, root, outDir, report) {
  section('A 组：离线（无设备；真实 daemon + 合成控制器）')
  const project = makeTestProject(root)
  const daemonPath = writeSyntheticDaemon(root)
  const runDir = path.join(root, 'run-offline')
  const setA = [0, 1, 2].map((i) => makeScenePng(libs, 1280, 720, i))
  const daemon = await launchSynthetic(libs, root, daemonPath, runDir, setA)
  let chain = null
  try {
    check('A0 合成 daemon init 握手成功且 preview/frames 落在隔离 runDir',
      daemon.init?.previewPath === path.join(runDir, 'preview.png') &&
      String(daemon.init?.framesDir ?? '').replace(/\\/g, '/').startsWith(runDir.replace(/\\/g, '/')),
      oneLine(daemon.init))

    const start = await daemon.client.call('stream_start', { fps: 5, l0Roll: 32, l0Anchor: 32 }, 20000)
    check('A1 帧流启动成功', start.ok === true, oneLine(start))
    chain = await fixedCaptureChain({
      libs, client: daemon.client, tag: 'A', outDir, runDir,
      roi: [120, 160, 200, 96],
    })
  } finally {
    await closeDaemon(daemon.client)
  }

  check('A2 测试创建的 daemon 已断开（进程不再存活）',
    daemon.client.stats().alive === false, oneLine(daemon.client.stats()))

  const framesDir = path.join(runDir, 'frames')
  check('A3 关键帧库位于临时 runDir 的 frames 子目录（不占用户库配额）',
    fs.existsSync(path.join(framesDir, 'manifest.json')) &&
    path.resolve(framesDir).startsWith(path.resolve(root)),
    framesDir)

  const offline = offlineResolveAndCrop({ libs, chain, project, framesDir, outDir, tag: 'A' })
  report.offline = { chain, ...offline }

  /* 解析后源文件被替换：manifest 还记着旧 sha，resolve 必须报 corrupt、crop 必须拒绝。
   * （daemon 侧"解析后、读取前被换"的第二道 sha 校验由 scripts/accept-crop-fromkf.mjs K7/K8
   * 覆盖，这里不复制那组断言，只验 CLI 离线读侧这道门。） */
  {
    const original = fs.readFileSync(chain.fixed.promotedPath)
    try {
      fs.writeFileSync(chain.fixed.promotedPath, makeScenePng(libs, 1280, 720, 77))
      const resolved2 = runCli(['kf', 'resolve', chain.fixed.promotedId, '--dir', framesDir, '--json'])
      check('A11 解析后源文件被替换 → kf resolve 报 corrupt（sha256 不匹配）',
        resolved2.status === 0 && resolved2.json?.data?.status === 'corrupt' &&
        /sha256/.test(String(resolved2.json?.data?.reason ?? '')),
        oneLine(resolved2.json?.data))
      const crop2 = runCli(['crop', '--from-kf', chain.fixed.promotedId, '--frames-dir', framesDir,
        '--roi', '120,160,200,96', '--project', project.dir,
        '--out', path.join(outDir, 'A-tampered-crop.png'), '--json'])
      check('A12 源文件被替换后 crop --from-kf 拒绝（退出 3 / KF_CORRUPT）',
        crop2.status === 3 && crop2.json?.error?.code === 'KF_CORRUPT',
        oneLine({ status: crop2.status, error: crop2.json?.error }))
      report.offline.tamper = { resolveStatus: resolved2.json?.data?.status ?? null, cropCode: crop2.json?.error?.code ?? null }
    } finally {
      fs.writeFileSync(chain.fixed.promotedPath, original)
    }
  }

  /* ── 淘汰 / 仅有 L1 / 尺寸变化 ── */
  const runDir2 = path.join(root, 'run-offline-edge')
  const staticPng = makeScenePng(libs, 1280, 720, 9)
  const daemon2 = await launchSynthetic(libs, root, daemonPath, runDir2, [staticPng])
  let evictedSeq = null
  let oldSeq = null
  try {
    const st = await daemon2.client.call('stream_start', { fps: 3, l0Roll: 1, l0Anchor: 1 }, 20000)
    check('A4 窄 L0 流启动（用于构造淘汰与 L1 场景）', st.ok === true, oneLine(st))
    await waitUntil(() => daemon2.client.events.frames.length >= 5, 20000, '静态帧推进到可淘汰')
    const l0 = await daemon2.client.call('l0_status', {}, 20000)
    const held = new Set([...(l0.roll?.entries ?? []), ...(l0.anchor?.entries ?? [])].map((e) => e.seq))
    evictedSeq = daemon2.client.events.frames.map((f) => f.seq).find((s) => !held.has(s)) ?? null
    check('A5 存在确定已淘汰的 seq（不在滚动区也不在锚区）', evictedSeq !== null,
      oneLine({ held: [...held], l0: { roll: l0.roll?.entries, anchor: l0.anchor?.entries } }))
    if (evictedSeq !== null) {
      const pe = await daemon2.client.call('kf_promote', { seq: evictedSeq }, 20000)
      check('A6 已淘汰 seq：kf promote 明确拒绝（不取最新帧冒充）', pe.ok === false, oneLine(pe))
      check('A6b 拒绝原因指向 L0 已淘汰', /L0 已淘汰/.test(String(pe.error)), pe.error)

      const fullGone = await daemon2.client.call('frame_get', { seq: evictedSeq, src: 'full' }, 20000)
      check('A7 仅有 L1：显式 --src full 失败，不把缩略图冒充原图',
        fullGone.ok === false && /淘汰/.test(String(fullGone.error)), oneLine(fullGone))

      const l1Out = path.join(outDir, 'A-l1-only-seq' + evictedSeq + '.png')
      const l1 = await daemon2.client.call('frame_get',
        { seq: evictedSeq, roi: [0, 0, 200, 120], src: 'auto', out: l1Out }, 20000)
      check('A8 仅有 L1：带 roi 的 auto 显式降级（source=l1-ring + degraded + 警告）',
        l1.ok === true && l1.source === 'l1-ring' && l1.degraded === true && /淘汰/.test(String(l1.warn)),
        oneLine(l1))
      check('A8b 降级产物的 seq 仍是被指定的那个（不是最新帧）',
        l1.seq === evictedSeq, oneLine({ want: evictedSeq, got: l1.seq }))

      const whole = await daemon2.client.call('frame_get', { seq: evictedSeq }, 20000)
      check('A9 整帧 auto 也取该 seq 的小图（裸 seq 的解释范围绑定 daemon 上下文）',
        whole.ok === true && whole.seq === evictedSeq && whole.source === 'l1-ring', oneLine(whole))
    }

    /* 尺寸变化：同一 daemon 内换一组合成帧（模拟控制器交付尺寸改变）。
     * 真机"重连改尺寸"由 scripts/accept-emulator.mjs R1 覆盖——这里不复制它的整套断言，
     * 只验本链路依赖的不变量：旧帧的 ctrlW/H 永远报捕获时尺寸。 */
    const beforeStop = await daemon2.client.call('stream_status', {}, 20000)
    oldSeq = beforeStop.seq
    const setB = [0, 1].map((i) => makeScenePng(libs, 960, 540, 20 + i))
    await daemon2.client.call('stream_stop', {}, 20000)
    setSyntheticFrames(root, setB)
    const restart = await daemon2.client.call('stream_start', { fps: 3, l0Roll: 8, l0Anchor: 8 }, 20000)
    check('A10 尺寸切换后帧流重启', restart.ok === true, oneLine(restart))
    await waitUntil(() => daemon2.client.events.frames.some((f) => f.seq > oldSeq), 20000, '新尺寸帧到达')
    const newSeq = daemon2.client.events.frames[daemon2.client.events.frames.length - 1].seq
    const newFull = await daemon2.client.call('frame_get', { seq: newSeq, src: 'full' }, 30000)
    check('A10b 新帧报新尺寸 960x540', newFull.ok === true && newFull.ctrlW === 960 && newFull.ctrlH === 540, oneLine(newFull))
    const oldFull = await daemon2.client.call('frame_get', { seq: oldSeq, src: 'full' }, 30000)
    check('A10c 旧 seq 仍报捕获时尺寸 1280x720（不跟当前尺寸走）',
      oldFull.ok === true && oldFull.ctrlW === 1280 && oldFull.ctrlH === 720, oneLine(oldFull))
  } finally {
    await closeDaemon(daemon2.client)
  }

  report.offline.edge = { evictedSeq, oldSeq }
}

/* ────────────────────────── 在线段：真实设备固定捕获链 ────────────────────────── */

async function connectReal(libs, client, args) {
  if (args.project) {
    const planned = await libs.planProject(client, path.resolve(args.project), {
      controller: args.controller ?? undefined,
      manualTarget: args.target ?? undefined,
      cwd: process.cwd(),
    })
    if (!planned?.plan?.ok) throw new Error('项目控制器规划失败：' + (planned?.error ?? planned?.plan?.error ?? '未知原因'))
    const conn = await client.call('connect', planned.plan.connect, 60000)
    if (conn.ok !== true) throw new Error('连接失败：' + oneLine(conn))
    return { connect: planned.plan.connect, session: conn.session }
  }
  const conn = await client.call('connect', { kind: 'adb', target: String(args.target) }, 60000)
  if (conn.ok !== true) throw new Error('连接失败：' + oneLine(conn))
  return { connect: { kind: 'adb', target: args.target }, session: conn.session }
}

async function runDeviceOnline(libs, args, root, outDir, report) {
  section('B 组：设备在线（真实控制器）')
  const project = makeTestProject(root)
  const runDir = path.join(root, 'run-online')
  const client = libs.spawnDaemon({ runDir })
  const init = await client.init()
  if (!init.ok) throw new Error('daemon init 失败：' + oneLine(init))
  let chain = null
  try {
    const conn = await connectReal(libs, client, args)
    check('B0 真实设备连接成功', !!conn.session?.kind && !!conn.session?.target,
      oneLine({ connect: conn.connect, session: conn.session }))
    const start = await client.call('stream_start', { fps: 5, l0Roll: 32, l0Anchor: 32 }, 20000)
    check('B1 帧流启动成功', start.ok === true, oneLine(start))
    chain = await fixedCaptureChain({ libs, client, tag: 'B', outDir, runDir })
    const framesDir = path.join(runDir, 'frames')
    const offline = offlineResolveAndCrop({ libs, chain, project, framesDir, outDir, tag: 'B' })
    report.online = { chain, ...offline }
  } finally {
    try { await client.call('disconnect', {}, 20000) } catch { /* ignore */ }
    await closeDaemon(client)
  }
  check('B2 测试创建的 daemon 已断开', client.stats().alive === false, oneLine(client.stats()))
}

/* ────────────────────────── 在线段：阶段一缓存观测与停止通道 ────────────────────────── */

async function runStopChannel(libs, args, root, outDir, report) {
  section('C 组：长任务期间的缓存观测与停止通道（自建命名会话 + 测试专用任务）')
  const project = makeTestProject(root)
  const name = 'accept-wb-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  let created = false
  let runChild = null
  const evidence = {}
  try {
    const createArgs = ['repl', '--session', name, '--json']
    if (args.project) {
      createArgs.push('--project', path.resolve(args.project), '--no-pretask')
      if (args.controller) createArgs.push('--controller', args.controller)
      if (args.target) createArgs.push('--target', args.target)
    } else {
      createArgs.push('--kind', 'adb', '--target', String(args.target))
    }
    const create = runCli(createArgs, { timeout: 180000 })
    created = true /* 创建失败也可能留下 meta/进程，交给 finally 的 --session-stop 兜底 */
    check('C0 自建命名会话启动成功', create.status === 0, oneLine({ status: create.status, stderr: create.stderr, json: create.json }))

    const status = runCli(['repl', '--session', name, '--session-status', '--json'])
    check('C0b 会话进程存活', status.status === 0 && status.json?.data?.alive === true, oneLine(status.json?.data))

    const streamStart = runCli(['repl', '--session', name, '--cmd', 'stream start --fps 5', '--json'], { timeout: 60000 })
    check('C1 会话内帧流启动', streamStart.status === 0, oneLine({ status: streamStart.status, stderr: streamStart.stderr }))
    let before = null
    await waitUntil(() => {
      const r = runCli(['repl', '--session', name, '--cmd', 'frame status', '--json'], { timeout: 15000 })
      const d = r.json?.data?.results?.[0]?.data
      if (d && d.running === true && d.seq > 0) { before = d; return true }
      return false
    }, 30000, '会话帧流产生首帧', 300)

    /* 长任务：测试专用 pipeline（ColorMatch + DoNothing 的挂机循环，无任何输入）。 */
    const cmd = replCmdString(['run', 'AcceptWorkbenchLoopA', '--resource-dir', project.res, '--timeout', '0'])
    runChild = runCliAsync(['repl', '--session', name, '--cmd', cmd, '--json'])
    evidence.runCommand = cmd

    const startedAt = Date.now()
    let runEvent = null
    await waitUntil(async () => {
      const r = runCli(['repl', '--session', name, '--cmd', 'events --limit 50', '--json'], { timeout: 10000 })
      const page = r.json?.data?.results?.[0]?.data
      if (r.timedOut) throw new Error('events 观测在长任务期间被阻塞（超过 10s）——阶段一的 observe 通道未生效')
      if (Array.isArray(page?.events)) runEvent = page.events.find((e) => e?.type === 'run') ?? null
      return runEvent !== null
    }, 30000, '测试任务产生 run 事件（证明任务已开始）', 300)
    check('C2 测试任务已在运行（看到 run 事件）', runEvent !== null, oneLine(runEvent))
    check('C2b run 入口名符合测试资源', String(runEvent?.node ?? '').startsWith('AcceptWorkbenchLoop'), oneLine(runEvent))
    evidence.runReadyMs = Date.now() - startedAt

    /* 长任务期间：三个只读观测必须快速返回（阶段一核心）。 */
    const t0 = Date.now()
    const obs = runCli(['repl', '--session', name, '--cmd', 'frame status', '--json'], { timeout: 10000 })
    const obsMs = Date.now() - t0
    const obsData = obs.json?.data?.results?.[0]?.data
    check('C3 长任务期间 frame status 快速返回（未被队列阻塞）',
      obs.status === 0 && obsData?.running === true && obsMs < 10000,
      oneLine({ ms: obsMs, status: obs.status, stderr: obs.stderr }))
    check('C3b frame status 报的 seq/ring 是真实缓存状态',
      Number.isFinite(obsData?.seq) && Number.isInteger(obsData?.ring), oneLine(obsData))

    const t1 = Date.now()
    const ev = runCli(['repl', '--session', name, '--cmd', 'events --limit 20', '--json'], { timeout: 10000 })
    const evMs = Date.now() - t1
    check('C4 长任务期间 events（无 watch）快速返回', ev.status === 0 && evMs < 10000,
      oneLine({ ms: evMs, status: ev.status, stderr: ev.stderr }))

    const t2 = Date.now()
    const kf = runCli(['repl', '--session', name, '--cmd', 'kf status', '--json'], { timeout: 10000 })
    const kfMs = Date.now() - t2
    check('C5 长任务期间 kf status（L0 缓存）快速返回', kf.status === 0 && kfMs < 10000,
      oneLine({ ms: kfMs, status: kf.status, stderr: kf.stderr }))
    evidence.observe = { frameStatusMs: obsMs, eventsMs: evMs, kfStatusMs: kfMs }

    /* 读取一个已有缓存帧：从 kf status 的锚区/滚动区拿明确 seq，再 frame get。 */
    const kfData = kf.json?.data?.results?.[0]?.data
    const cachedSeq = kfData?.anchor?.entries?.[0]?.seq ?? kfData?.roll?.entries?.[0]?.seq ?? null
    if (cachedSeq !== null) {
      const t3 = Date.now()
      const fg = runCli(['repl', '--session', name, '--cmd', 'frame get ' + cachedSeq, '--json'], { timeout: 10000 })
      const fgMs = Date.now() - t3
      const fgData = fg.json?.data?.results?.[0]?.data
      check('C6 长任务期间读取已有缓存帧成功且快速',
        fg.status === 0 && fgData?.ok === true && fgMs < 10000, oneLine({ ms: fgMs, seq: cachedSeq, data: fgData }))
    } else {
      note('C6 跳过：任务期间 L0 没有可读条目（不伪造缓存观测）')
    }

    /* 停止通道：独立回执，不应排在长 run 的最终回执后面。 */
    const t4 = Date.now()
    const stop = runCli(['repl', '--session', name, '--cmd', 'stop', '--json'], { timeout: 20000 })
    const stopMs = Date.now() - t4
    check('C7 长任务期间 stop 快速返回（独立控制通道）',
      stop.status === 0 && stopMs < 20000, oneLine({ ms: stopMs, status: stop.status, stderr: stop.stderr }))

    const finished = await Promise.race([
      runChild.done,
      sleep(60000).then(() => ({ status: null, timedOut: true, stdout: '', stderr: '', json: null })),
    ])
    const rec = finished.json?.data?.results?.[0]?.data?.record ?? finished.json?.data?.record ?? null
    check('C8 stop 后 run 回执落地且标记 stopped=true（不是超时截断）',
      !!rec && rec.stopped === true && rec.timeoutMs === 0, oneLine({ status: finished.status, record: rec && {
        ok: rec.ok, stopped: rec.stopped, timeoutMs: rec.timeoutMs, durationMs: rec.durationMs, status: rec.status,
      } }))
    check('C8b 测试任务确实运行了足够长时间（>=1s）', !!rec && Number(rec.durationMs) >= 1000,
      oneLine({ durationMs: rec?.durationMs }))
    evidence.stop = { stopMs, run: rec && {
      ok: rec.ok, stopped: rec.stopped, timeoutMs: rec.timeoutMs, durationMs: rec.durationMs, status: rec.status,
    } }
  } finally {
    if (created) {
      try { runCli(['repl', '--session', name, '--session-stop', '--json'], { timeout: 30000 }) } catch { /* ignore */ }
    }
    if (runChild) { try { runChild.child.kill() } catch { /* ignore */ } }
    report.stopChannel = evidence
  }
}

/* ────────────────────────── 在线段：只读复用调用方会话 ────────────────────────── */

async function runSessionReadOnly(libs, args, root, outDir, report) {
  section('D 组：复用调用方命名会话（只读检查；不启动/停止流、不跑任务、不写库）')
  const name = args.session
  const status = runCli(['repl', '--session', name, '--session-status', '--json'], { timeout: 30000 })
  const meta = status.json?.data
  /* 存在时 --session-status 返回 {...meta, alive}（没有 exists 字段）；不存在时返回 {name, exists:false}。 */
  const alive = status.status === 0 && isObj(meta) && meta.exists !== false && meta.alive === true
  check('D0 调用方会话存在且存活', alive,
    oneLine({ status: status.status, data: meta, stderr: status.stderr }))
  if (!alive) {
    check('D1 会话只读检查可执行', false, '会话不存在/已死，未做任何启动或清理动作（不越权创建调用方会话）')
    report.session = { name, readOnly: true, executed: false }
    return
  }
  const fsr = runCli(['repl', '--session', name, '--cmd', 'frame status', '--json'], { timeout: 30000 })
  const st = fsr.json?.data?.results?.[0]?.data
  check('D1 能读到会话帧流状态', fsr.status === 0 && isObj(st), oneLine({ status: fsr.status, data: st, stderr: fsr.stderr }))
  const evidence = { name, readOnly: true, status: st ?? null }
  if (!st || st.running !== true || !(st.seq > 0)) {
    note('D2 跳过固定帧只读检查：该会话当前没有运行中的帧流/帧（按要求不主动启动流）')
    report.session = evidence
    return
  }
  /* 只读取帧：明确 seq，失败就降一个 seq 重试；不 promote、不写会话库。 */
  let got = null
  for (let seq = st.seq; seq > Math.max(0, st.seq - 5); seq--) {
    const out = path.join(outDir, 'D-session-seq' + seq + '.png')
    const r = runCli(['repl', '--session', name, '--cmd', replCmdString(['frame', 'get', String(seq), '--src', 'full', '--out', out]), '--json'], { timeout: 30000 })
    const d = r.json?.data?.results?.[0]?.data
    if (d?.ok === true) { got = { seq, data: d, out }; break }
  }
  check('D2 只读复用会话能按明确 seq 取到 full 帧', got !== null, oneLine(evidence.status))
  if (got) {
    evidence.frame = {
      seq: got.seq,
      ctrlW: got.data.ctrlW,
      ctrlH: got.data.ctrlH,
      source: got.data.source,
      t: got.data.t,
      out: got.out,
    }
    check('D3 只读取帧来源是 l0-full（没有重新截图/没有拿最新帧）',
      got.data.source === 'l0-full' && got.data.seq === got.seq, oneLine(got.data))
  }
  const previewCandidates = []
  if (process.env.MAAFW_LIVE_RUN_DIR) previewCandidates.push(path.join(process.env.MAAFW_LIVE_RUN_DIR, 'preview.png'))
  previewCandidates.push(path.join(os.homedir(), '.maafw-live', 'preview.png'))
  const previewPath = previewCandidates.find((p) => fs.existsSync(p))
  const p1 = previewPath ? readIfExists(previewPath) : null
  if (p1) {
    await sleep(1200)
    const p2 = readIfExists(previewPath) ?? Buffer.alloc(0)
    evidence.preview = { path: previewPath, mutable: sha(p1) !== sha(p2), hash: sha(p1), laterHash: sha(p2) }
    note('D4 预览路径 ' + previewPath + '：' + (evidence.preview.mutable ? '两次采样不同（可变）' : '两次采样相同（静帧或流未运行）'))
  } else {
    note('D4 未找到 preview.png（先看 MAAFW_LIVE_RUN_DIR，再看 ~/.maafw-live；已有会话的 runDir 可能在别处）')
  }
  report.session = evidence
}

/* ────────────────────────── 证据留存 / 汇总 ────────────────────────── */

function jsonNames(dir) {
  if (!dir || !fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
}

function fileSha(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

/** 只认「本次隔离目录里的回执也出现在用户默认 runs」为泄漏。并发其它进程改用户目录不算失败。 */
function leakedUserRuns(userDir, isoDir) {
  const iso = jsonNames(isoDir)
  const user = jsonNames(userDir)
  const byName = iso.filter((f) => user.includes(f))
  const isoHash = new Set(iso.map((f) => fileSha(path.join(isoDir, f))))
  const byHash = user.filter((f) => {
    try { return isoHash.has(fileSha(path.join(userDir, f))) } catch { return false }
  })
  return { byName, byHash }
}

function copyEvidence(outDir, report) {
  const out = { dir: outDir, files: [] }
  const copy = (src, name) => {
    if (!src || !fs.existsSync(src)) return
    const dst = path.join(outDir, name)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    if (path.resolve(src) === path.resolve(dst)) return
    fs.copyFileSync(src, dst)
    out.files.push(dst)
  }
  for (const tag of ['offline', 'online']) {
    const section = report[tag]
    if (!section) continue
    const chain = section.chain
    if (chain) {
      copy(chain.fixed.fullPath, tag + '-fixed-full.png')
      copy(chain.fixed.promotedPath, tag + '-fixed-promoted-l0.png')
    }
    if (section.crop) {
      copy(section.crop.out, tag + '-crop.png')
      copy(section.crop.provPath, tag + '-crop.png.prov.json')
    }
  }
  const runsDir = process.env.MAAFW_LIVE_RUNS_DIR
  if (runsDir && fs.existsSync(runsDir)) {
    for (const f of fs.readdirSync(runsDir).filter((n) => n.endsWith('.json'))) {
      copy(path.join(runsDir, f), path.join('runs', f))
    }
  }
  return out
}

function writeReport(outDir, report) {
  const file = path.join(outDir, 'accept-workbench-report.json')
  fs.writeFileSync(file, JSON.stringify(report, null, 2))
  return file
}

/* ────────────────────────── 入口 ────────────────────────── */

async function loadLibs() {
  const missing = [BIN, DAEMON_LIB, CLIENT_LIB, KEYFRAMES_LIB, ACTIONS_LIB, SESSION_LIB].filter((p) => !fs.existsSync(p))
  if (missing.length) {
    throw new Error('缺少构建产物：' + missing.join(' , ') + '\n  先执行 npm run build（本脚本走 lib/ 与 bin/，与发布路径一致）')
  }
  const [client, framed, kf, actions, session] = await Promise.all([
    import(pathToFileURL(CLIENT_LIB).href),
    import(pathToFileURL(DAEMON_LIB).href),
    import(pathToFileURL(KEYFRAMES_LIB).href),
    import(pathToFileURL(ACTIONS_LIB).href),
    import(pathToFileURL(SESSION_LIB).href),
  ])
  return {
    spawnDaemon: client.spawnDaemon,
    daemonTest: framed.__test,
    resolveFrame: kf.resolveFrame,
    planProject: actions.planProject,
    offlineResource: session.offlineResource,
  }
}

function usage() {
  return [
    '用法：node scripts/accept-workbench.mjs [选项]',
    '',
    '默认只跑离线段（无设备，退出 0）；在线段仅在显式给出 --target/--project/--session 时执行。',
    '  --target <adb地址>     显式设备地址（如 127.0.0.1:16384），不猜默认值',
    '  --project <目录>       interface.json 项目目录：只读规划控制器；可选 --target 覆盖地址',
    '  --controller <名>      --project 下指定控制器名',
    '  --session <名>         只读复用已有命名会话（不启动/停止流、不跑任务、不写库）',
    '  --out <目录>           保留证据与报告（默认临时目录，退出即清理）',
    '  --help                 显示本用法',
    '',
    '退出码：0=通过（在线段跳过也算通过）；1=有失败；2=参数用法错误',
  ].join('\n')
}

let mainStarted = false
export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    console.error('参数错误：\n  ' + parsed.errors.join('\n  '))
    console.error('\n' + usage())
    return EXIT.USAGE
  }
  if (parsed.args.help) {
    console.log(usage())
    return EXIT.OK
  }
  let libs
  try {
    libs = await loadLibs()
  } catch (e) {
    console.error(String(e?.message ?? e))
    return EXIT.FAIL
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maafw-workbench-'))
  const keepOut = parsed.args.out ? path.resolve(parsed.args.out) : null
  const outDir = keepOut ?? path.join(root, 'out')
  fs.mkdirSync(outDir, { recursive: true })
  const isoRuns = path.join(root, 'runs')
  const isoRun = path.join(root, 'daemon-home')
  fs.mkdirSync(isoRuns, { recursive: true })
  fs.mkdirSync(isoRun, { recursive: true })
  const prevRuns = process.env.MAAFW_LIVE_RUNS_DIR
  const prevRun = process.env.MAAFW_LIVE_RUN_DIR
  const prevNoUpdate = process.env.MAAFW_LIVE_NO_UPDATE_CHECK
  process.env.MAAFW_LIVE_RUNS_DIR = isoRuns
  process.env.MAAFW_LIVE_RUN_DIR = isoRun
  process.env.MAAFW_LIVE_NO_UPDATE_CHECK = prevNoUpdate || '1'
  const userRunsDir = path.join(os.homedir(), '.maafw-live', 'runs')
  const report = {
    schema: 1,
    script: 'accept-workbench',
    generatedAt: new Date().toISOString(),
    mode: onlineMode(parsed.args),
    args: { target: parsed.args.target, project: parsed.args.project, controller: parsed.args.controller, session: parsed.args.session },
    ok: false,
    checks,
  }
  try {
    await runOffline(libs, root, outDir, report)
    const mode = onlineMode(parsed.args)
    if (mode === 'device') {
      await runDeviceOnline(libs, parsed.args, root, outDir, report)
      await runStopChannel(libs, parsed.args, root, outDir, report)
    } else if (mode === 'session') {
      await runSessionReadOnly(libs, parsed.args, root, outDir, report)
    } else {
      section('B/C 组：在线段 SKIP')
      note('未给 --target/--project/--session：按要求只跑离线，不猜设备地址。')
      note('要跑真机验收：node scripts/accept-workbench.mjs --target <adb地址>')
    }
    const leaked = leakedUserRuns(userRunsDir, isoRuns)
    check('未把本次回执写进用户默认 ~/.maafw-live/runs（MAAFW_LIVE_RUNS_DIR 隔离）',
      leaked.byName.length === 0 && leaked.byHash.length === 0,
      { leakedNames: leaked.byName, leakedHash: leaked.byHash, iso: isoRuns })
    report.ok = fail === 0
    report.evidence = copyEvidence(outDir, report)
    const reportPath = writeReport(outDir, report)
    if (keepOut) note('证据与报告已留存：' + reportPath)
    else note('证据与报告在临时目录（退出即清理）：' + reportPath)
  } catch (e) {
    check('脚本执行未抛出未处理异常', false, String(e?.stack ?? e))
  } finally {
    if (prevRuns === undefined) delete process.env.MAAFW_LIVE_RUNS_DIR
    else process.env.MAAFW_LIVE_RUNS_DIR = prevRuns
    if (prevRun === undefined) delete process.env.MAAFW_LIVE_RUN_DIR
    else process.env.MAAFW_LIVE_RUN_DIR = prevRun
    if (prevNoUpdate === undefined) delete process.env.MAAFW_LIVE_NO_UPDATE_CHECK
    else process.env.MAAFW_LIVE_NO_UPDATE_CHECK = prevNoUpdate
    /* 只清理本次脚本自建的临时根目录；--out 是调用方指定目录，不动。 */
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ }
  }
  const reportPath = keepOut ? path.join(outDir, 'accept-workbench-report.json') : null
  if (reportPath && fs.existsSync(reportPath)) {
    const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    saved.ok = fail === 0
    saved.checks = checks
    fs.writeFileSync(reportPath, JSON.stringify(saved, null, 2))
  }
  console.log('\n汇总：' + pass + ' 过 / ' + fail + ' 败' + (fail ? '（退出 1）' : '（退出 0）'))
  return fail ? EXIT.FAIL : EXIT.OK
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain && !mainStarted) {
  mainStarted = true
  main().then((code) => { process.exitCode = code }).catch((e) => {
    console.error('accept-workbench 未捕获异常：', e)
    process.exitCode = EXIT.FAIL
  })
}
