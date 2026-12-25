/**
 * 截图失败与帧流判据（headless：合成控制器；命令面用桩 daemon）。
 *
 * 截图失败时绑定的 `wait()` 不抛、`get()` 仍返回上一张缓存图，这里的桩照这个形状做——
 * 只看"有没有字节"的实现会把断线前的画面当新帧，过不了下面的用例。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, cond, ms = 10000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) assert.fail('等不到：' + what)
    await sleep(10)
  }
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-stream-'))
  const { __test: api } = await import('../src/daemon/framed.mjs?' + randomUUID())
  const { S, handlers, pngEncodeRGB } = api
  /** 64x64：上暗下亮，左上角一个亮度可变的 8x8 块——只动一个分块，整帧位差够不到全局阈值 */
  const frame = (v) => {
    const rgb = Buffer.alloc(64 * 64 * 3, 30)
    rgb.fill(200, rgb.length / 2)
    for (let y = 0; y < 8; y++) rgb.fill(v, y * 64 * 3, (y * 64 + 8) * 3)
    return pngEncodeRGB(rgb, 64, 64)
  }
  const cam = { png: frame(30), status: 3000, delay: 0, shots: 0, active: 0, maxActive: 0, next: null }
  S.ctrl = {
    post_screencap() {
      cam.shots++
      const job = {
        status: 2000,
        async wait() {
          cam.active++
          cam.maxActive = Math.max(cam.maxActive, cam.active)
          if (cam.delay) await sleep(cam.delay)
          cam.active--
          if (cam.next) cam.png = cam.next(cam.shots)
          job.status = cam.status
        },
        get: () => cam.png,
      }
      return job
    },
    destroy() {},
  }
  S.runDir = dir
  S.connGen = 1
  t.after(async () => {
    await handlers.stream_stop()
    await sleep(cam.delay + 20)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { S, handlers, cam, frame }
}

test('截图失败：screencap / probe / calibrate 都报错，不拿缓存的旧图充数', async (t) => {
  const { S, handlers, cam } = await fixture(t)
  assert.equal((await handlers.screencap({})).ok, true)
  const seq = S.seq
  cam.status = 4000
  const shot = await handlers.screencap({})
  assert.equal(shot.ok, false, JSON.stringify(shot))
  assert.match(shot.error, /4000/)
  assert.equal(S.seq, seq, '失败不得推进帧号')
  assert.equal((await handlers.screencap_probe({ intervalMs: 500 })).verdict, 'error')
  assert.equal((await handlers.calibrate({ frames: 6 })).ok, false)
  assert.equal(S.seq, seq)
})

test('帧流截图失败：不收帧，stream_status 报连续失败，wait 报错而不是"已稳定"', async (t) => {
  const { S, handlers, cam } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  await until('首帧', () => S.seq > 0)
  cam.status = 4000
  const r = await handlers.wait({ mode: 'stable', timeout: 15000, quiet: 5000 })
  assert.equal(r.ok, false, JSON.stringify(r))
  assert.match(r.error, /截图失败/)
  const st = handlers.stream_status()
  assert.ok(st.failStreak >= 2, JSON.stringify(st))
  assert.match(st.lastError, /4000/)
  cam.status = 3000
  await until('恢复后清零', () => handlers.stream_status().failStreak === 0)
})

test('wait 按各自开始时刻计数：先前的失败不计，恢复后再次连败不能漏报', async (t) => {
  const { S, handlers, cam } = await fixture(t)
  async function shot(status) {
    cam.status = status
    const before = cam.shots
    await handlers.stream_start({ fps: 1 })
    await until('补拍', () => cam.shots > before)
  }
  await shot(4000)
  const first = handlers.wait({ mode: 'stable', quiet: 200, timeout: 4000 })
  await until('初次等待中失败一次', () => S.streamFails === 2)
  const second = handlers.wait({ mode: 'stable', quiet: 200, timeout: 4000 })
  await shot(3000)
  await sleep(100)
  assert.equal(S.waiters.size, 2, '之前的失败不能和等待中的一次失败凑成两次')
  await shot(4000)
  await shot(4000)
  await shot(3000)
  for (const result of await Promise.all([first, second])) {
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.match(result.error, /连续 2 次截图失败.*4000/)
  }
  assert.equal(S.waiters.size, 0)
})

test('帧流静止降频时再 stream_start：立刻补一张，短的 events --watch 不会误报没有新画面', async (t) => {
  const { S, handlers } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  await until('降频', () => S.quietNow)
  const seq = S.seq
  await handlers.stream_start({})
  await until('新画面', () => S.seq > seq, 500)
})

test('wait stable：只认命令开始后的新帧，画面刚开始动时不会秒成立', async (t) => {
  const { S, handlers, cam, frame } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  await until('画面静下来', () => S.events.some((e) => e.type === 'stable'))
  /* 命令发出后画面才开始动，动十来帧后停 */
  const begin = cam.shots
  cam.next = (n) => frame(n - begin < 12 ? (n % 2 ? 200 : 30) : 90)
  const startSeq = S.seq
  const r = await handlers.wait({ mode: 'stable', timeout: 20000, quiet: 400 })
  assert.equal(r.satisfied, true, JSON.stringify(r))
  assert.ok(r.seq > startSeq && r.waitedMs >= 400, JSON.stringify(r))
  const moved = S.events.filter((e) => e.type === 'change').at(-1)
  assert.ok(moved && moved.seq > startSeq, '动画必须发生在成立之前')
  assert.ok(S.ring.at(-1).t - moved.t >= 400, '要从最后一次变化起安静满 quiet')
})

test('wait stable：时限短于安静窗口时不说成"画面持续变化"', async (t) => {
  const { handlers } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  const r = await handlers.wait({ mode: 'stable', timeout: 300, quiet: 2000 })
  assert.equal(r.satisfied, false, JSON.stringify(r))
  assert.match(r.warn, /没看到画面在动/)
})

test('截图一直不返回：wait 说没有新画面，不说成没动、不叫人调时限', async (t) => {
  const { S, handlers, cam } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  await until('有帧', () => S.seq > 1)
  cam.delay = 1500
  await until('截图卡住', () => cam.active > 0)
  await sleep(100)
  for (const mode of ['stable', 'change']) {
    const r = await handlers.wait({ mode, timeout: 300, quiet: 100 })
    assert.equal(r.satisfied, false, JSON.stringify(r))
    assert.match(r.warn, /一张新画面都没来/)
  }
})

test('局部动画：帧流不降频，wait stable 不成立', async (t) => {
  const { S, handlers, cam, frame } = await fixture(t)
  cam.next = (n) => frame(n % 2 ? 60 : 30)
  await handlers.stream_start({ fps: 20 })
  await until('动起来', () => S.events.some((e) => e.type === 'change'))
  const r = await handlers.wait({ mode: 'stable', timeout: 1500, quiet: 600 })
  assert.equal(r.satisfied, false, JSON.stringify(r))
  /* 降频要在没人 wait 时看：wait 期间本来就不降 */
  const before = cam.shots
  await sleep(1500)
  assert.ok(cam.shots - before > 4, '1.5 秒只截了 ' + (cam.shots - before) + ' 张')
})

test('帧流没在跑：wait 直接报错', async (t) => {
  const { S, handlers } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  await until('有帧', () => S.seq > 1)
  await handlers.stream_stop()
  for (const mode of ['stable', 'change']) {
    const r = await handlers.wait({ mode, timeout: 300 })
    assert.equal(r.ok, false, JSON.stringify(r))
    assert.match(r.error, /stream start/)
  }
})

test('wait change --roi：只有一张旧帧、roi 只变一次也看得到', async (t) => {
  const { S, handlers, cam, frame } = await fixture(t)
  await handlers.screencap({})
  /* 亮度差 6：够 roi 阈值 3，不够 change 事件的分块阈值 8 */
  cam.png = frame(36)
  await handlers.stream_start({ fps: 20 })
  const r = await handlers.wait({ mode: 'change', roi: [0, 0, 8, 8], timeout: 1500 })
  assert.equal(r.satisfied, true, JSON.stringify(r))
  assert.equal(S.events.filter((e) => e.type === 'change').length, 0, '前提：没有整帧 change 事件')
})

test('wait change：等待期间的变化不因轮询晚醒而过期', async (t) => {
  const { S, handlers } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  await until('首帧', () => S.seq > 0)
  const waiting = handlers.wait({ mode: 'change', quiet: 100, timeout: 800 })
  S.events.push({ type: 'change', seq: S.seq, t: Date.now() })
  const end = Date.now() + 200
  while (Date.now() < end) { /* 占住事件循环，让轮询晚醒 */ }
  assert.equal((await waiting).satisfied, true)
})

test('时限前最后一刻停流：报错，不说成正常超时', async (t) => {
  const { handlers } = await fixture(t)
  await handlers.stream_start({ fps: 20 })
  const waiting = handlers.wait({ mode: 'stable', quiet: 5000, timeout: 300 })
  const end = Date.now() + 320
  await sleep(200)
  await handlers.stream_stop()
  while (Date.now() < end) { /* 占住事件循环，让下一次检查落在时限之后 */ }
  assert.equal((await waiting).ok, false)
})

test('等待途中停流、停了又起、或之前动过但截图已失败：wait 都报错', async (t) => {
  const { S, handlers, cam, frame } = await fixture(t)
  for (const restart of [false, true]) {
    await handlers.stream_start({ fps: 20 })
    const waiting = handlers.wait({ mode: 'stable', quiet: 400, timeout: 3000 })
    await sleep(100)
    await handlers.stream_stop()
    if (restart) await handlers.stream_start({ fps: 20 })
    const r = await waiting
    assert.equal(r.ok, false, JSON.stringify(r))
    assert.match(r.error, /帧流停过/)
  }
  cam.next = (n) => frame(n % 2 ? 200 : 30)
  await until('动过', () => S.events.at(-1)?.type === 'change')
  cam.status = 4000
  await until('连续失败', () => S.streamFails >= 2)
  const r = await handlers.wait({ mode: 'change', quiet: 10000 })
  assert.equal(r.ok, false, JSON.stringify(r))
  assert.match(r.error, /截图失败/)
  /* 刚恢复、还没截下一张：不能拿之前的失败次数报错 */
  cam.next = null
  cam.status = 3000
  const back = await handlers.wait({ mode: 'stable', quiet: 300, timeout: 5000 })
  assert.equal(back.satisfied, true, JSON.stringify(back))
  await handlers.stream_stop()
  assert.deepEqual([handlers.stream_status().failStreak, handlers.stream_status().lastError], [0, null])
})

test('截图途中 stop 再 start：旧循环收尾后不再排期，也不交出它那张图', async (t) => {
  const { S, handlers, cam } = await fixture(t)
  cam.delay = 60
  await handlers.stream_start({ fps: 20 })
  for (let i = 0; i < 3; i++) {
    const shots = cam.shots
    await until('新的一张在途', () => cam.shots > shots && cam.active > 0)
    const seq = S.seq
    await handlers.stream_stop()
    await until('在途的截完', () => cam.active === 0)
    await sleep(20)
    assert.equal(S.seq, seq, '停流前发出的截图不得进环')
    /* 再来一次，这回不等它截完就重启 */
    await handlers.stream_start({ fps: 20 })
    await until('截图在途', () => cam.active > 0)
    await handlers.stream_stop()
    await handlers.stream_start({ fps: 20 })
  }
  await until('旧截图收尾', () => cam.active <= 1)
  await sleep(cam.delay)
  cam.maxActive = 0
  const seq = S.seq
  await until('继续出帧', () => S.seq > seq + 3)
  assert.equal(cam.maxActive, 1, '同时在途的截图数')
})

/* ────────────────── 命令面：截图失败要一路报到信封 ────────────────── */
const HERE = dirname(fileURLToPath(import.meta.url))

/** 一次性 CLI + 桩 daemon，返回 JSON 信封与桩收到的命令 */
async function runCli(t, args, replies) {
  const dir = mkdtempSync(join(tmpdir(), 'maafw-capfail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const log = join(dir, 'requests.jsonl')
  const { stdout } = await new Promise((resolve) => {
    execFile(process.execPath, [join(HERE, '..', 'bin', 'maafw-live.mjs'), ...args, '--kind', 'adb', '--target', 'stub', '--json'], {
      timeout: 20000,
      env: {
        ...process.env, MAA_DAEMON: join(HERE, 'fixtures', 'stub-recording-daemon.mjs'), MAAFW_STUB_LOG: log,
        MAAFW_STUB_REPLIES: JSON.stringify(replies), MAAFW_LIVE_NO_UPDATE_CHECK: '1',
      },
    }, (error, stdout) => resolve({ error, stdout }))
  })
  const cmds = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { env: JSON.parse(stdout), cmds }
}

const FAILED = { ok: false, error: '截图失败，status=4000' }

test('screencap 失败：给错误，不把没写出的文件记进 written', async (t) => {
  const { env } = await runCli(t, ['screencap', '--out', join(tmpdir(), 'maafw-never.png')], { screencap: FAILED })
  assert.deepEqual([env.exitCode, env.written], [1, []], JSON.stringify(env))
  assert.match(env.error.message, /4000/)
})

test('crop / color / annotate：截帧失败就停，成功则固定用刚截的那一帧', async (t) => {
  const cases = [
    ['tpl_crop', ['crop', '--roi', '1,1,9,9', '--resource-dir', HERE]],
    ['color_probe', ['color']],
    ['annotate', ['annotate']],
  ]
  for (const [cmd, args] of cases) {
    const bad = await runCli(t, args, { screencap: FAILED })
    assert.equal(bad.env.exitCode, 3, JSON.stringify(bad.env))
    assert.match(bad.env.error.message, /4000/)
    assert.ok(!bad.cmds.some((r) => r.cmd === cmd), cmd + ' 不该再跑')
    const good = await runCli(t, args, { screencap: { seq: 7 }, [cmd]: { ok: false, error: '到此为止' } })
    assert.equal(good.cmds.find((r) => r.cmd === cmd)?.seq, 7)
  }
})

test('events --watch：截图失败或没有新画面时不说"画面没有变化"', async (t) => {
  const events_list = { total: 0, matched: 0, truncated: false, events: [] }
  for (const [stream_status, want] of [
    [{ failStreak: 2, lastError: 'status=4000', seq: 5 }, /4000/],
    [{ failStreak: 0, lastError: null, seq: 5 }, /没收到一张新画面/],
  ]) {
    const { env } = await runCli(t, ['events', '--watch', '50'], { events_list, stream_status })
    assert.equal(env.exitCode, 1, JSON.stringify(env))
    assert.match(env.error.message, want)
    assert.ok(!JSON.stringify(env).includes('画面没有变化'))
    assert.deepEqual(env.data.events, [], '已收到的事件照给')
  }
})
