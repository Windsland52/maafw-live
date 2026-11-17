/**
 * scripts/accept-workbench.mjs 的纯函数回归（headless，无设备、无 daemon）。
 *
 * 只测验收脚本里**可离线验证、且错了会让验收失真**的三件事：
 *  - parseArgs / onlineMode：不默认猜设备；--session 与 --target/--project 互斥；
 *  - normalizePreview + checkCaptureIdentity：预览是可变小图，固定证据的 seq/t/来源/尺寸
 *    必须与 frame_get --src full / kf_promote 回执逐字段一致（任何一项漂移都要报出来）；
 *  - verifyCropProvenance：L2 出处与 manifest 记录逐字段对照 + 产物像素逐像素对照。
 *
 * 不在这里重跑 accept 脚本的端到端步骤（那由 `node scripts/accept-workbench.mjs` 负责）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { normalizePreview, parseArgs, onlineMode, checkCaptureIdentity, verifyCropProvenance } from '../scripts/accept-workbench.mjs'

const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const KF_ID = 'kf:11111111-2222-4333-8444-555555555555:0007'
const CAPTURED = '2026-11-17T10:00:00.000Z'

test('parseArgs：默认没有任何设备参数（不猜地址）', () => {
  const r = parseArgs([])
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.deepEqual(r.args, { target: null, project: null, controller: null, session: null, out: null, help: false })
  assert.equal(onlineMode(r.args), 'none', '不给设备参数 → 只跑离线')
})

test('parseArgs：显式 target / project / session 分别是 device / device / session 模式', () => {
  const t = parseArgs(['--target', '127.0.0.1:16384'])
  assert.equal(t.ok, true)
  assert.equal(t.args.target, '127.0.0.1:16384')
  assert.equal(onlineMode(t.args), 'device')

  const p = parseArgs(['--project', '.', '--controller', 'C1'])
  assert.equal(p.ok, true)
  assert.equal(p.args.project, '.')
  assert.equal(p.args.controller, 'C1')
  assert.equal(onlineMode(p.args), 'device')

  const s = parseArgs(['--session', 'm9a', '--out', 'evidence'])
  assert.equal(s.ok, true)
  assert.equal(s.args.session, 'm9a')
  assert.equal(s.args.out, 'evidence')
  assert.equal(onlineMode(s.args), 'session')

  const eq = parseArgs(['--target=10.0.0.2:5555'])
  assert.equal(eq.ok, true)
  assert.equal(eq.args.target, '10.0.0.2:5555')
})

test('parseArgs：缺值 / 未知参数 / --session 与自建设备参数互斥都明确报错', () => {
  const missing = parseArgs(['--target'])
  assert.equal(missing.ok, false)
  assert.match(missing.errors.join(' '), /需要值/)

  const unknown = parseArgs(['--device', 'x'])
  assert.equal(unknown.ok, false)
  assert.match(unknown.errors.join(' '), /未知参数/)

  const both = parseArgs(['--session', 'm9a', '--target', '127.0.0.1:16384'])
  assert.equal(both.ok, false)
  assert.match(both.errors.join(' '), /不能同时给/)

  const help = parseArgs(['--help'])
  assert.equal(help.ok, true)
  assert.equal(help.args.help, true)
})

test('normalizePreview：meta=预览小图尺寸，status.full=控制器捕获尺寸，preview 永不是证据', () => {
  const previewBytes = Buffer.from('preview-bytes')
  const p = normalizePreview({
    meta: { seq: 12, t: 1700000000000, w: 480, h: 270 },
    status: { full: [1280, 720], session: { kind: 'adb', target: '127.0.0.1:16384' } },
    previewPath: '/tmp/preview.png',
    previewBytes,
  })
  assert.deepEqual(p, {
    seq: 12,
    t: 1700000000000,
    capturedAt: new Date(1700000000000).toISOString(),
    source: { kind: 'adb', target: '127.0.0.1:16384' },
    size: { w: 1280, h: 720 },
    preview: {
      path: '/tmp/preview.png',
      width: 480,
      height: 270,
      bytes: previewBytes.length,
      mtimeMs: null,
      sha256: sha(previewBytes),
      evidence: false,
    },
  })
})

test('normalizePreview：preview.mtimeMs 可记录（内容静帧时用重写时间证明预览可变）', () => {
  const p = normalizePreview({
    meta: { seq: 1, t: 1700000000000, w: 480, h: 270 },
    status: { full: [1280, 720], session: { kind: 'adb', target: 'sim' } },
    previewPath: '/tmp/preview.png',
    previewBytes: Buffer.from('same-bytes'),
    previewMtimeMs: 1700000000123,
  })
  assert.equal(p.preview.mtimeMs, 1700000000123)
})

test('checkCaptureIdentity：同一捕获逐字段通过', () => {
  const preview = {
    seq: 7, t: 1700000000000, capturedAt: CAPTURED,
    source: { kind: 'adb', target: 'sim' }, size: { w: 1280, h: 720 },
    preview: { sha256: 'preview', evidence: false },
  }
  const base = {
    preview,
    full: { ok: true, seq: 7, t: 1700000000000, ctrlW: 1280, ctrlH: 720, source: 'l0-full' },
    promoted: {
      ok: true, id: KF_ID, sha256: 'a'.repeat(64),
      record: { captureSeq: 7, capturedAt: CAPTURED, ctrlW: 1280, ctrlH: 720 },
    },
    promotedFileSha: 'a'.repeat(64),
    pixelsMatch: true,
  }
  assert.deepEqual(checkCaptureIdentity(base), { ok: true, problems: [] })
})

test('checkCaptureIdentity：seq / 时间 / 尺寸 / 文件 sha / 像素任一漂移都报稳定 code', () => {
  const preview = {
    seq: 7, t: 1700000000000, capturedAt: CAPTURED,
    source: { kind: 'adb', target: 'sim' }, size: { w: 1280, h: 720 },
    preview: { sha256: 'preview', evidence: false },
  }
  const make = (over = {}) => ({
    preview,
    full: { ok: true, seq: 7, t: 1700000000000, ctrlW: 1280, ctrlH: 720, source: 'l0-full', ...(over.full ?? {}) },
    promoted: {
      ok: true, id: KF_ID, sha256: 'a'.repeat(64),
      record: { captureSeq: 7, capturedAt: CAPTURED, ctrlW: 1280, ctrlH: 720, ...(over.record ?? {}) },
      ...(over.promoted ?? {}),
    },
    promotedFileSha: over.promotedFileSha ?? 'a'.repeat(64),
    pixelsMatch: over.pixelsMatch ?? true,
  })
  const codes = (r) => r.problems.map((p) => p.code)

  assert.ok(codes(checkCaptureIdentity(make({ full: { seq: 8 } }))).includes('FULL_SEQ_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ full: { t: 1 } }))).includes('FULL_TIME_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ full: { ctrlW: 960, ctrlH: 540 } }))).includes('FULL_SIZE_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ record: { captureSeq: 6 } }))).includes('PROMOTE_SEQ_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ record: { capturedAt: '2026-11-17T10:00:01.000Z' } }))).includes('PROMOTE_TIME_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ promotedFileSha: 'b'.repeat(64) }))).includes('PROMOTE_FILE_SHA_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ pixelsMatch: false }))).includes('PROMOTE_PIXELS_MISMATCH'))
  assert.ok(codes(checkCaptureIdentity(make({ promoted: { ok: false, error: 'L0 已淘汰' } }))).includes('PROMOTE_FAILED'))
})

/** 16×12 的有纹理源图：每个像素 RGB 由坐标决定（不是常量，便于抓"取错区域"）。 */
function sourceImage(w = 16, h = 12) {
  const data = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3
      data[i] = (x * 17 + y) & 255
      data[i + 1] = (y * 29 + x * 3) & 255
      data[i + 2] = (x * 7 + y * 11) & 255
    }
  }
  return { w, h, ch: 3, data }
}

function cropRegion(src, box) {
  const [x, y, w, h] = box
  const out = Buffer.alloc(w * h * 3)
  for (let yy = 0; yy < h; yy++) {
    src.data.copy(out, yy * w * 3, ((y + yy) * src.w + x) * 3, ((y + yy) * src.w + x + w) * 3)
  }
  return { w, h, ch: 3, data: out }
}

test('verifyCropProvenance：manifest 记录 → L2 出处 → 产物像素逐项对齐', () => {
  const source = sourceImage()
  const box = [3, 2, 5, 4]
  const crop = cropRegion(source, box)
  const record = {
    id: KF_ID, sha256: 'c'.repeat(64), ctrlW: 16, ctrlH: 12,
    captureSeq: 3, capturedAt: CAPTURED,
  }
  const prov = {
    schema: 1, level: 'L2',
    derivedFrom: { kind: 'kf', id: KF_ID, sha256: record.sha256, ctrlW: 16, ctrlH: 12, captureSeq: 3, capturedAt: CAPTURED },
    transform: { op: 'crop', resize: false, scale: 1, loose: [0, 0, 10, 8], crop: box, snapped: true },
    output: { w: 5, h: 4 },
  }
  const r = verifyCropProvenance({ record, prov, source, crop })
  assert.deepEqual(r, { ok: true, problems: [], box })
})

test('verifyCropProvenance：产出一像素不同 / 出处 ID 不同 / 尺寸不符 / 框越界都拒绝', () => {
  const source = sourceImage()
  const box = [3, 2, 5, 4]
  const record = {
    id: KF_ID, sha256: 'c'.repeat(64), ctrlW: 16, ctrlH: 12,
    captureSeq: 3, capturedAt: CAPTURED,
  }
  const prov = {
    schema: 1, level: 'L2',
    derivedFrom: { kind: 'kf', id: KF_ID, sha256: record.sha256, ctrlW: 16, ctrlH: 12, captureSeq: 3, capturedAt: CAPTURED },
    transform: { op: 'crop', resize: false, scale: 1, crop: box },
  }
  const good = cropRegion(source, box)
  const codes = (r) => r.problems.map((p) => p.code)

  const pixelBad = { ...good, data: Buffer.from(good.data) }
  pixelBad.data[0] ^= 0xFF
  assert.ok(codes(verifyCropProvenance({ record, prov, source, crop: pixelBad })).includes('CROP_PIXEL_MISMATCH'))

  const provIdBad = { ...prov, derivedFrom: { ...prov.derivedFrom, id: 'kf:99999999-0000-4000-8000-000000000000:0001' } }
  assert.ok(codes(verifyCropProvenance({ record, prov: provIdBad, source, crop: good })).includes('PROV_SOURCE_ID'))

  const sizeBad = { ...good, w: good.w + 1 }
  assert.ok(codes(verifyCropProvenance({ record, prov, source, crop: sizeBad })).includes('CROP_SIZE_MISMATCH'))

  const rangeBad = { ...prov, transform: { ...prov.transform, crop: [14, 10, 5, 4] } }
  assert.ok(codes(verifyCropProvenance({ record, prov: rangeBad, source, crop: good })).includes('PROV_CROP_BOX_OUT_OF_RANGE'))

  const scaled = { ...prov, transform: { ...prov.transform, resize: true, scale: 0.5 } }
  const r = verifyCropProvenance({ record, prov: scaled, source, crop: good })
  assert.ok(codes(r).includes('PROV_TRANSFORM_SCALE'))
})
