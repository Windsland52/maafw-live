/**
 * 命名会话阶段一：长 run 期间的停止与观测（可控桩，无设备）。
 *
 * 钉住的是计划里的硬约束：
 *  - 可控桩的 run 未完成时，另一个进程的 stop 必须**到达 daemon**并解除 run；
 *  - 两个调用各自收到属于自己的结果，human / JSON / 错误不交叉，每个请求恰好回复一次；
 *  - 长 run 期间缓存观测（frame status / frame get / events）可并行返回，
 *    且不触发 connect / screencap / stream_start；
 *  - 带连接参数的 frame status 不能走观测通道（ensureSession 会连接设备）；
 *  - 第二个 run / input 忙时明确拒绝，不排队到前一条结束；
 *  - stop 幂等，停完会话仍可继续用。
 *
 * 复用了 unit-session-named 的隔离会话与清理模式；桩见 fixtures/stub-run-control-daemon.mjs。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSessionMeta, sendToSessionExec, SessionTimeoutError } from '../lib/runtime/session-ipc.js'
import { replToArgv } from '../lib/commands/repl.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'bin', 'maafw-live.mjs')
const STUB = join(HERE, 'fixtures', 'stub-run-control-daemon.mjs')

let seq = 0
const sessionName = () => 'c' + process.pid.toString(36) + (seq++).toString(36)

const logDirs = new Map()
function stubLogFor(name) {
    if (!logDirs.has(name)) {
        const dir = mkdtempSync(join(tmpdir(), 'maafw-ctl-log-'))
        logDirs.set(name, { path: join(dir, 'requests.jsonl'), dir })
    }
    return logDirs.get(name)
}
function dropStubLog(name) {
    const e = logDirs.get(name)
    if (!e) return
    try { rmSync(e.dir, { recursive: true, force: true }) } catch { /* ignore */ }
    logDirs.delete(name)
}
function readLog(path) {
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
        try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        if (pred()) return
        if (Date.now() > deadline) throw new Error('等待超时：' + what)
        await sleep(50)
    }
}

function spawnCli(args, logPath, timeoutMs = 60000) {
    const child = spawn(process.execPath, [CLI, ...args], {
        env: { ...process.env, MAA_DAEMON: STUB, ...(logPath ? { MAAFW_STUB_LOG: logPath } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += String(d)))
    child.stderr.on('data', (d) => (out += String(d)))
    const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            try { child.kill() } catch { /* ignore */ }
            reject(new Error(timeoutMs + 'ms 内没退出（输出尾部：' + out.slice(-800) + '）'))
        }, timeoutMs)
        child.on('exit', (c) => { clearTimeout(timer); resolve({ out, code: c }) })
    })
    return { child, done, output: () => out }
}

function parseJson(out) {
    const i = out.indexOf('{')
    assert.ok(i >= 0, '输出里没有 JSON 信封：' + out)
    return JSON.parse(out.slice(i))
}

async function cleanup(name) {
    try {
        await spawnCli(['repl', '--session', name, '--session-stop'], null, 20000).done
    } catch { /* ignore */ }
    dropStubLog(name)
}

function makeRunDir() {
    const dir = mkdtempSync(join(tmpdir(), 'maafw-ctl-res-'))
    return dir
}

/** 起一个已连接的命名会话（第一条 probe 同时领取启动横幅）。 */
async function startSession(name, logPath) {
    const r = await spawnCli(['repl', '--session', name, '--kind', 'adb', '--target', 'stub', '--cmd', 'probe'], logPath).done
    assert.equal(r.code, 0, '会话应起成功：' + r.out)
    return r
}

test('长 run 未完成时 stop 到达 daemon，两个调用各收各的回执', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    t.after(async () => { await cleanup(name); try { rmSync(res, { recursive: true, force: true }) } catch { /* ignore */ } })

    await startSession(name, log)

    /* run 保持未完成；测试显式等它到达 daemon 后再发 stop */
    const runP = spawnCli(['run', 'StartUp', '--resource-dir', res, '--timeout', '0', '--session', name, '--json'], log)
    await waitFor(() => readLog(log).some((m) => m.cmd === 'run'), 20000, 'run 到达 daemon')
    const stopP = spawnCli(['stop', '--session', name, '--json'], log)

    const [runR, stopR] = await Promise.all([runP.done, stopP.done])
    assert.equal(stopR.code, 0, 'stop 应成功：' + stopR.out)
    assert.equal(runR.code, 1, '被停止的 run 任务级不成功，退出码应为 1：' + runR.out)

    const stopEnv = parseJson(stopR.out)
    assert.equal(stopEnv.ok, true)
    assert.equal(stopEnv.data.ok, true, 'stop 回执应是 daemon 的真实 run_stop 结果：' + stopR.out)

    const runEnv = parseJson(runR.out)
    assert.equal(runEnv.ok, false)
    assert.equal(runEnv.data.record.stopped, true, 'run 回执应标记 stopped：' + runR.out)
    assert.equal(runEnv.data.record.timeoutMs, 0, 'timeout=0 原值要保留在 record 里')

    /* 两个回执不串台：run 的输出里不能出现 stop 的 human；stop 的输出里不能出现 run 结论 */
    assert.doesNotMatch(runR.out, /已请求停止/, 'run 回执混入了 stop 的输出：' + runR.out)
    assert.doesNotMatch(stopR.out, /任务级/, 'stop 回执混入了 run 的输出：' + stopR.out)

    const cmds = readLog(log).map((m) => m.cmd)
    assert.ok(cmds.indexOf('run') >= 0 && cmds.indexOf('run_stop') > cmds.indexOf('run'),
        'daemon 必须真的收到 run_stop（且发生在 run 之后）：' + JSON.stringify(cmds))
})

test('长 run 期间缓存观测并行返回，且不触发 connect / screencap / stream_start', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    t.after(async () => { await cleanup(name); try { rmSync(res, { recursive: true, force: true }) } catch { /* ignore */ } })

    await startSession(name, log)
    const connectsBefore = readLog(log).filter((m) => m.cmd === 'connect').length

    const runP = spawnCli(['run', 'StartUp', '--resource-dir', res, '--timeout', '0', '--session', name, '--json'], log)
    await waitFor(() => readLog(log).some((m) => m.cmd === 'run'), 20000, 'run 到达 daemon')

    /* 三条都是只读缓存观测；在 run 仍未结束时应各自独立返回 */
    const started = Date.now()
    const [fs, fg, ev] = await Promise.all([
        spawnCli(['frame', 'status', '--session', name, '--json'], log).done,
        spawnCli(['frame', 'get', '1', '--src', 'full', '--session', name, '--json'], log).done,
        spawnCli(['events', '--session', name, '--json'], log).done,
    ])
    const elapsed = Date.now() - started
    assert.ok(elapsed < 15000, '缓存观测应在长 run 期间快速返回（实际 ' + elapsed + 'ms）')
    assert.equal(fs.code, 0, 'frame status 应成功：' + fs.out)
    assert.equal(fg.code, 0, 'frame get 应成功：' + fg.out)
    assert.equal(ev.code, 0, 'events 应成功：' + ev.out)
    const fgEnv = parseJson(fg.out)
    assert.equal(fgEnv.data.seq, 1)
    assert.equal(fgEnv.data.source, 'l0-full')

    /* run 仍未结束：此时 daemon 只应看到缓存读命令，没有新的 connect / screencap / stream_start */
    const cmds = readLog(log).map((m) => m.cmd)
    assert.ok(cmds.indexOf('stream_status') > cmds.indexOf('run'), 'frame status 应在 run 之后执行：' + JSON.stringify(cmds))
    assert.ok(cmds.indexOf('frame_get') > cmds.indexOf('run'), 'frame get 应在 run 之后执行：' + JSON.stringify(cmds))
    assert.ok(cmds.indexOf('events_list') > cmds.indexOf('run'), 'events 应在 run 之后执行：' + JSON.stringify(cmds))
    assert.equal(readLog(log).filter((m) => m.cmd === 'connect').length, connectsBefore,
        '缓存观测不得隐式 connect：' + JSON.stringify(cmds))
    assert.equal(cmds.filter((c) => c === 'screencap').length, 0, '缓存观测不得发起 screencap：' + JSON.stringify(cmds))
    assert.equal(cmds.filter((c) => c === 'stream_start').length, 0, '缓存观测不得起流：' + JSON.stringify(cmds))

    await spawnCli(['stop', '--session', name, '--json'], log).done
    await runP.done
})

test('带连接参数的 frame status 是写操作，忙时明确拒绝（SESSION_BUSY）', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    const project = mkdtempSync(join(tmpdir(), 'maafw-ctl-proj-'))
    t.after(async () => {
        await cleanup(name)
        try { rmSync(res, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true }) } catch { /* ignore */ }
    })

    await startSession(name, log)
    const runP = spawnCli(['run', 'StartUp', '--resource-dir', res, '--timeout', '0', '--session', name, '--json'], log)
    await waitFor(() => readLog(log).some((m) => m.cmd === 'run'), 20000, 'run 到达 daemon')

    const guarded = await spawnCli(['frame', 'status', '--project', project, '--session', name, '--json'], log).done
    assert.equal(guarded.code, 1, '带连接参数的 frame status 不应在长 run 期间放行：' + guarded.out)
    const env = parseJson(guarded.out)
    assert.equal(env.error.code, 'SESSION_BUSY', '应给出稳定错误标识 SESSION_BUSY：' + guarded.out)

    /* 第二个 run / input 同样忙拒绝，不排队到前一条结束 */
    const run2 = await spawnCli(['run', 'Other', '--resource-dir', res, '--session', name, '--json'], log).done
    assert.equal(parseJson(run2.out).error.code, 'SESSION_BUSY', '第二个 run 应忙拒绝：' + run2.out)
    const click = await spawnCli(['click', '1', '1', '--session', name, '--json'], log).done
    assert.equal(parseJson(click.out).error.code, 'SESSION_BUSY', 'input 应忙拒绝：' + click.out)
    /* events --watch 会起帧流，不得按"events 是观测"放行 */
    const watch = await spawnCli(['events', '--watch', '1000', '--session', name, '--json'], log).done
    assert.equal(parseJson(watch.out).error.code, 'SESSION_BUSY', 'events --watch 不能走观测通道：' + watch.out)
    /* line 路径的 stream start 也必须是独占（旧 REPL 入口不能绕过） */
    const stream = await spawnCli(['repl', '--session', name, '--cmd', 'stream start --fps 5'], log).done
    assert.notEqual(stream.code, 0, 'line 路径 stream start 应被忙拒绝：' + stream.out)
    assert.match(stream.out, /会话忙/, 'line 路径应给明确忙提示：' + stream.out)

    await spawnCli(['stop', '--session', name, '--json'], log).done
    await runP.done
})

test('重复 stop 不损坏会话；停完还能继续 probe', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    t.after(async () => { await cleanup(name); try { rmSync(res, { recursive: true, force: true }) } catch { /* ignore */ } })

    await startSession(name, log)
    const runP = spawnCli(['run', 'StartUp', '--resource-dir', res, '--timeout', '0', '--session', name, '--json'], log)
    await waitFor(() => readLog(log).some((m) => m.cmd === 'run'), 20000, 'run 到达 daemon')

    const s1 = await spawnCli(['stop', '--session', name, '--json'], log).done
    const s2 = await spawnCli(['stop', '--session', name, '--json'], log).done
    assert.equal(s1.code, 0, '第一次 stop 应成功：' + s1.out)
    assert.equal(s2.code, 0, '重复 stop 应成功：' + s2.out)
    await runP.done

    const probe = await spawnCli(['probe', '--session', name, '--json'], log).done
    assert.equal(probe.code, 0, '停完会话仍应可用：' + probe.out)
})

test('调用等待超时后，晚到的 run 回执不会串给下一条请求', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    t.after(async () => { await cleanup(name); try { rmSync(res, { recursive: true, force: true }) } catch { /* ignore */ } })

    await startSession(name, log)
    const meta = readSessionMeta(name)
    assert.ok(meta, '会话 meta 应存在')

    /* 直接用会话 IPC 发一条 run，故意只等 300ms：客户端超时，但 daemon 里的 run 仍在跑 */
    await assert.rejects(
        () => sendToSessionExec(meta, ['run', 'StartUp', '--resource-dir', res, '--timeout', '0'], 300),
        (e) => e instanceof SessionTimeoutError,
        '短等待应报 SessionTimeoutError',
    )
    await waitFor(() => readLog(log).some((m) => m.cmd === 'run'), 20000, 'run 到达 daemon')

    /* 停掉长任务，等 exclusive 槽释放后再发 probe */
    const stop = await spawnCli(['stop', '--session', name, '--json'], log).done
    assert.equal(stop.code, 0, 'stop 应成功：' + stop.out)

    let probe = null
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
        const rep = await sendToSessionExec(meta, ['probe'], 10000)
        if (rep.result && rep.result.exitCode === 0) { probe = rep; break }
        await sleep(100)
    }
    assert.ok(probe && probe.result, 'stop 后应能继续执行 probe')
    assert.equal(probe.result.exitCode, 0, 'probe 不应受晚到 run 回执影响：' + JSON.stringify(probe))
    const text = (probe.lines ?? []).join('\n')
    assert.doesNotMatch(text, /任务级|run 完成/, '晚到的 run 回执不能串给 probe：' + text)
})

test('repl --session --cmd 的长 run 也能被独立 stop（exec 路径）', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    t.after(async () => { await cleanup(name); try { rmSync(res, { recursive: true, force: true }) } catch { /* ignore */ } })

    await startSession(name, log)
    const cmd = 'run StartUp --resource-dir ' + res + ' --timeout 0'
    const runP = spawnCli(['repl', '--session', name, '--cmd', cmd, '--json'], log)
    await waitFor(() => readLog(log).some((m) => m.cmd === 'run'), 20000, 'run 到达 daemon')
    const stop = await spawnCli(['stop', '--session', name, '--json'], log).done
    assert.equal(stop.code, 0, 'stop 应成功：' + stop.out)
    const r = await runP.done
    assert.equal(r.code, 1, '被停止的 run 命令应为任务失败：' + r.out)
    const env = parseJson(r.out)
    const rec = env.data.results[0].data.record
    assert.equal(rec.stopped, true, 'run 回执应标记 stopped：' + r.out)
    assert.equal(rec.timeoutMs, 0, 'timeout=0 原值要保留：' + r.out)
})

test('replToArgv：frame diff 留给 REPL line 路径，frame get/status 仍是 exec', () => {
    assert.equal(replToArgv('frame diff --a 1 --b 2 --rois "0,0,1,1"'), null,
        'frame diff 是 REPL 私有子命令，翻译成 argv 会落到不存在的 CLI 子命令')
    assert.deepEqual(replToArgv('frame get 42'), ['frame', 'get', '42'])
    assert.deepEqual(replToArgv('frame status'), ['frame', 'status'])
})

test('run --timeout 500 由任务时限自停，不被调用等待提前判死', async (t) => {
    const name = sessionName()
    const log = stubLogFor(name).path
    const res = makeRunDir()
    t.after(async () => { await cleanup(name); try { rmSync(res, { recursive: true, force: true }) } catch { /* ignore */ } })

    await startSession(name, log)
    const r = await spawnCli(['run', 'StartUp', '--resource-dir', res, '--timeout', '500', '--session', name, '--json'], log, 30000).done
    assert.equal(r.code, 1, '有限任务超时被截断，任务级不成功：' + r.out)
    const env = parseJson(r.out)
    assert.equal(env.data.record.stopped, true)
    assert.equal(env.data.record.timeoutMs, 500, '回执应保留实际任务时限 500ms：' + r.out)
    assert.ok(env.data.record.durationMs >= 400, '任务应真的跑满约 500ms 而不是被客户端秒判超时：' + r.out)
})
