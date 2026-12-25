/**
 * 帧流事件的**画面锚点**（回归）：事件必须自报"这一刻的画面还能不能取到"。
 *
 * 本仓 G9 实测：`events` 只给 `{"type":"stable","seq":2,"t":…,"diff":0}`。消费者看到它的
 * 唯一想知道的是"那是什么画面"，而 L0 是**滚动淘汰**的——拿 seq 去 `frame get` 可能已经没了，
 * 试错才知道。所以锚点要报的是**可取性**，不是再报一遍 seq：
 *
 *   frame: { seq, retained: 'l0' | 'gone', source?, w?, h? }
 *
 * 两个易错点（本实现先写错过，都有独立用例钉住）：
 *  ① **入锚区必须早于发事件**：反过来的话刚触发入锚区的那一帧会自报 `retained:'gone'`；
 *  ② **同簇合并时锚点要跟着前移**：`last.seq` 前移到簇尾而 `frame` 留在簇首，锚点与内容对不上。
 *
 * 纯函数测试：直接操作 `__test.S` 的 L0 两区，不连设备。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __test } from '../src/daemon/framed.mjs'

const { eventFrameAnchor, S } = __test

/** 造一条 L0 条目（只要 anchor/roll 查找用得到的字段） */
const ent = (seq, source) => ({ seq, t: 1792000000000 + seq, w: 1280, h: 720, source, png: Buffer.alloc(16) })

/** 重置 L0 两区到给定状态 */
function reset({ roll = [], anchor = [] } = {}) {
    S.l0.roll = roll
    S.l0.anchor = anchor
}

test('锚点：帧在滚动区 → retained=l0，给出 source 与尺寸', () => {
    reset({ roll: [ent(5, 'change')] })
    const a = eventFrameAnchor(5)
    assert.equal(a.retained, 'l0', '滚动区里有就该报可取：' + JSON.stringify(a))
    assert.equal(a.seq, 5)
    assert.equal(a.source, 'change')
    assert.deepEqual([a.w, a.h], [1280, 720])
})

test('锚点：帧只在锚区 → retained=l0（锚区也算可取）', () => {
    reset({ anchor: [ent(7, 'stable')] })
    const a = eventFrameAnchor(7)
    assert.equal(a.retained, 'l0', '锚区里有也算可取：' + JSON.stringify(a))
    assert.equal(a.source, 'stable')
})

test('锚点：帧已滚出两区 → retained=gone（明说取不到，不让调用方去撞）', () => {
    reset({ roll: [ent(9, 'change')] })
    const a = eventFrameAnchor(3)
    assert.equal(a.retained, 'gone', '滚出后必须明说 gone：' + JSON.stringify(a))
    assert.equal(a.seq, 3, '仍要报出是哪个 seq 取不到')
})

test('锚点：两区同 seq → 报锚区的 source（锚区才是"值得留的"那张）', () => {
    reset({ roll: [ent(4, 'change')], anchor: [ent(4, 'stable')] })
    const a = eventFrameAnchor(4)
    assert.equal(a.retained, 'l0')
    assert.equal(a.source, 'stable', '共享同一 seq 时优先锚区来源：' + JSON.stringify(a))
})

test('锚点：seq 缺失/非数字 → 不造锚点（不臆造 retained）', () => {
    reset({ roll: [ent(1, 'change')] })
    assert.equal(eventFrameAnchor(undefined), undefined, '没有 seq 就没有锚点可言')
    assert.equal(eventFrameAnchor('2'), undefined, '字符串 seq 也不认')
})

test('顺序不变量：入锚区早于发事件，事件才自报可取', async () => {
    /* 直接复刻 pushEvent 的取锚点时机：先用空 L0 查一次（模拟"先发事件"的错误顺序），
     * 再入锚区后查一次（正确顺序）。钉住的是"这件事有顺序要求"，不是某个具体实现。 */
    reset({})
    const wrong = eventFrameAnchor(11)
    assert.equal(wrong.retained, 'gone', '先发事件的话会自报 gone —— 这正是要避免的')

    reset({ anchor: [ent(11, 'stable')] })
    const right = eventFrameAnchor(11)
    assert.equal(right.retained, 'l0', '先入锚区再发事件才自报可取')
})

test('同簇合并：锚点跟着 seq 前移（锚点与内容不得错位）', () => {
    /* 模拟 streamTick 的合并分支：last 的 seq 前移到簇尾，frame 必须一起前移 */
    reset({ anchor: [ent(20, 'change'), ent(21, 'change')] })
    const last = { type: 'change', seq: 20, t: 100, diff: 0.5, frame: eventFrameAnchor(20) }
    assert.equal(last.frame.seq, 20)

    // 合并：seq 前移到 21，锚点重新取
    last.seq = 21
    last.frame = eventFrameAnchor(21)
    assert.equal(last.frame.seq, 21, '锚点必须指向事件当前声称的那一帧')
    assert.equal(last.frame.retained, 'l0')
})

/* ────────────────── 从真实入帧路径看锚区：合并、淘汰次序、按 seq 取用 ────────────────── */
const { handlers, pushFrame, pngDecode, pngEncodeRGB, l0EvictToBudget } = __test

/** w×h 灰底图，左上角 size×size 的块亮度为 v；直接走 daemon 的入帧路径 */
function capture(v, { w = 64, h = 64, size = 8 } = {}) {
    const rgb = Buffer.alloc(w * h * 3, 30)
    for (let y = 0; y < size; y++) rgb.fill(v, y * w * 3, (y * w + size) * 3)
    const png = pngEncodeRGB(rgb, w, h)
    return pushFrame(pngDecode(png), png)
}

function fresh(t, l0 = {}) {
    const runDir = mkdtempSync(join(tmpdir(), 'maafw-anchor-'))
    const saved = { ...S, l0: { ...S.l0 } }
    Object.assign(S, { runDir, previewPath: null, ring: [], events: [], framesMeta: [], seq: 0, quietNow: false, streamScale: 480, maxFrames: 120 })
    Object.assign(S.l0, { roll: [], anchor: [], rollCap: 16, anchorCap: 32, bytesCap: 0, ...l0 })
    t.after(() => {
        Object.assign(S.l0, saved.l0)
        Object.assign(S, { ...saved, l0: S.l0 })
        rmSync(runDir, { recursive: true, force: true, maxRetries: 5 })
    })
    return runDir
}

/** 不重复的噪声图：模板只会在原位置命中 */
function noise(w, h) {
    const rgb = Buffer.alloc(w * h * 3)
    for (let i = 0, n = 1; i < w * h; i++) {
        n = (Math.imul(n, 1664525) + 1013904223) >>> 0
        rgb.fill(n >>> 24, i * 3, i * 3 + 3)
    }
    return rgb
}
function captureRgb(rgb, w, h) {
    const png = pngEncodeRGB(rgb, w, h)
    return pushFrame(pngDecode(png), png)
}

function addResource(dir) {
    mkdirSync(join(dir, 'pipeline'))
    writeFileSync(join(dir, 'pipeline', 'a.json'), JSON.stringify({ A: { action: 'DoNothing' } }))
}

test('连续动画最多占两个锚位：点击前的帧不被冲掉，留下开头一帧（推送里报的）和最新一帧', (t) => {
    fresh(t, { rollCap: 2, anchorCap: 4 })
    const before = capture(30)
    S.l0.anchor.push({ ...before, source: 'action-before' })
    const head = capture(200)
    for (let i = 1; i < 20; i++) capture(i % 2 ? 60 : 200)
    const changes = S.events.filter((e) => e.type === 'change')
    assert.equal(changes.length, 1, '前提：全部合并成一个事件')
    assert.ok(S.l0.anchor.some((e) => e.seq === before.seq), '动作帧被动画冲掉了：' + JSON.stringify(S.l0.anchor.map((e) => e.seq)))
    assert.deepEqual(S.l0.anchor.filter((e) => e.source === 'change').map((e) => e.seq), [head.seq, changes[0].seq])
})

test('锚区淘汰先丢画面事件，动作 / 节点锚点留到最后', (t) => {
    fresh(t, { anchorCap: 3 })
    S.l0.anchor = [ent(1, 'action-before'), ent(2, 'stable'), ent(3, 'node-ok'), ent(4, 'change')]
    S.l0.bytesCap = 16 * 2
    l0EvictToBudget()
    assert.deepEqual(S.l0.anchor.map((e) => e.seq), [1, 3])

    /* 按张数超限走的是另一条路 */
    Object.assign(S.l0, { anchor: [ent(1, 'action-before'), ent(2, 'stable'), ent(3, 'node-ok')], bytesCap: 0 })
    S.seq = 100
    capture(30)
    const moved = capture(200)
    assert.deepEqual(S.l0.anchor.map((e) => e.seq), [1, 3, moved.seq])
})

test('滚出环形缓冲但原图还在：frame_get 按 seq 取得到；events_list 按现状报可取性', async (t) => {
    const runDir = fresh(t, { rollCap: 2 })
    S.maxFrames = 3
    const kept = capture(200, { w: 640, h: 480, size: 200 })
    S.l0.anchor.push({ ...kept, source: 'node-ok' })
    S.events.push({ type: 'run', seq: kept.seq, t: kept.t, frame: eventFrameAnchor(kept.seq) })
    for (let i = 0; i < 5; i++) capture(30, { w: 640, h: 480 })
    assert.ok(!S.ring.some((r) => r.seq === kept.seq), '前提：已滚出环')

    const full = await handlers.frame_get({ seq: kept.seq, src: 'full', out: join(runDir, 'full.png') })
    assert.equal(full.ok, true, JSON.stringify(full))
    assert.deepEqual([full.w, full.h, full.source], [640, 480, 'l0-full'])
    const roi = await handlers.frame_get({ seq: kept.seq, roi: [0, 0, 100, 100], out: join(runDir, 'roi.png') })
    assert.equal(roi.source, 'l0-full')
    assert.equal(pngDecode(readFileSync(roi.path)).data[0], 200, '取到的必须是那一帧的像素')
    const small = await handlers.frame_get({ seq: kept.seq, out: join(runDir, 'small.png') })
    assert.equal(small.w, 480, '整帧缺省仍是小图')

    S.l0.anchor = []
    assert.equal((await handlers.frame_get({ seq: kept.seq })).ok, false)
    assert.equal(handlers.events_list({}).events.find((e) => e.seq === kept.seq).frame.retained, 'gone')
})

test('crop 缺省源帧是最新一张，不是最后一个锚点', async (t) => {
    const runDir = fresh(t)
    addResource(runDir)
    /* 画面没再变：第二张成 stable 锚点，第三张只进滚动区 */
    const rgb = noise(160, 120)
    captureRgb(rgb, 160, 120)
    captureRgb(rgb, 160, 120)
    const latest = captureRgb(rgb, 160, 120)
    assert.ok(S.l0.anchor.length > 0)
    assert.ok(!S.l0.anchor.some((e) => e.seq === latest.seq), '前提：最新帧不在锚区')
    const r = await handlers.tpl_crop({ roi: [40, 40, 32, 32], resourceDir: runDir, cross: false, prov: false, out: join(runDir, 'c.png') })
    assert.equal(r.source?.seq ?? r.seq, latest.seq, JSON.stringify(r).slice(0, 300))
})

test('reco 按 seq 用原图识别；原图淘汰后退小图并明说', async (t) => {
    const runDir = fresh(t)
    mkdirSync(join(runDir, 'image'))
    addResource(runDir)
    /* 原图宽 960，环里的小图是 480；模板取原图里的一块 */
    const w = 960, h = 540
    const rgb = noise(w, h)
    const { seq } = captureRgb(rgb, w, h)
    const crop = __test.cropRgb(rgb, w, h, { x: 600, y: 300, w: 60, h: 40 })
    writeFileSync(join(runDir, 'image', 't.png'), pngEncodeRGB(crop.data, crop.w, crop.h))
    const args = { seq, resourceDir: runDir, type: 'TemplateMatch', param: { template: 't.png' } }

    const r = await handlers.reco_test(args)
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.deepEqual([r.meta.w, r.meta.h, r.meta.source, r.warn], [w, h, 'l0-full', undefined])
    assert.equal(r.results[0].ok, true)
    assert.deepEqual(r.results[0].detail.box, [600, 300, 60, 40], '框在控制器坐标')

    S.l0.roll = []
    S.l0.anchor = []
    const small = await handlers.reco_test(args)
    assert.deepEqual([small.meta.w, small.meta.source, small.meta.degraded], [480, 'l1-ring', true])
    assert.match(small.warn, /原图已淘汰/)

    /* 同一张图，环形缓冲保留原尺寸时仍是控制器坐标。 */
    S.streamScale = w
    const fullSize = captureRgb(rgb, w, h)
    S.l0.roll = []
    S.l0.anchor = []
    const ring = await handlers.reco_test({ ...args, seq: fullSize.seq })
    assert.deepEqual([ring.meta.source, ring.meta.degraded, ring.warn], ['l1-ring', false, undefined])
    assert.deepEqual(ring.results[0].detail.box, [600, 300, 60, 40])
})

test('crop 缺省：最新帧原图被字节预算淘汰时报错，不拿更早的锚点顶替', async (t) => {
    const runDir = fresh(t)
    addResource(runDir)
    const rgb = noise(160, 120)
    captureRgb(rgb, 160, 120)
    captureRgb(rgb, 160, 120)
    S.l0.bytesCap = Math.round(S.l0.roll[0].png.length * 1.5)
    captureRgb(rgb, 160, 120)
    assert.deepEqual([S.l0.roll.length, S.l0.anchor.length], [0, 1], '前提：只剩锚区一张旧图')
    const args = { roi: [40, 40, 32, 32], resourceDir: runDir, cross: false, prov: false, out: join(runDir, 'c.png') }
    const r = await handlers.tpl_crop(args)
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300))
    assert.match(r.error, /seq=3/)
    assert.equal((await handlers.tpl_crop({ ...args, seq: S.l0.anchor[0].seq })).ok, true, '指名要旧帧仍然可以')
})

test('滚出环的帧按捕获时的 scale 重算小图：同一 seq 尺寸与 frameHash 不变', async (t) => {
    const runDir = fresh(t)
    const { seq } = captureRgb(noise(960, 540), 960, 540)
    const get = () => handlers.frame_get({ seq, out: join(runDir, 'f.png') })
    const before = await get()
    S.streamScale = 960
    S.ring = []
    const after = await get()
    assert.deepEqual([after.w, after.h, after.frameHash], [before.w, before.h, before.frameHash])
})

test('reco 参数不合法时不留临时图', async (t) => {
    const runDir = fresh(t)
    const { seq } = capture(200)
    const saved = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map((k) => [k, process.env[k]]))
    const tmp = join(runDir, 'tmp')
    mkdirSync(tmp)
    for (const k of Object.keys(saved)) process.env[k] = tmp
    t.after(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
    })
    const r = await handlers.reco_test({ seq, resourceDir: runDir, type: 'TemplateMatch', sweep: { min: 0.9, max: 0.5, step: 0.1 } })
    assert.match(r.error, /sweep 区间为空/)
    assert.deepEqual(readdirSync(tmp), [])
})
