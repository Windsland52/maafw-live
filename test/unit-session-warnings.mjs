/**
 * 混版告警回归（阶段三）：
 *  - 会话创建版本 ≠ 当前 CLI：human 提示保留，`--json` 的 warnings 包含稳定前缀；
 *  - 同版 / 缺少 cliVersion：不虚构不一致；
 *  - 原有业务 warnings 不被覆盖（顺序：混版告警在前，业务告警保留）。
 *
 * 用记录型桩 daemon；会话名按进程隔离，测试后 --session-stop 收尾。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'bin', 'maafw-live.mjs')
const STUB = join(HERE, 'fixtures', 'stub-recording-daemon.mjs')

const ISO_ROOT = mkdtempSync(join(tmpdir(), 'maafw-warn-iso-'))
mkdirSync(join(ISO_ROOT, 'runs'), { recursive: true })
mkdirSync(join(ISO_ROOT, 'daemon'), { recursive: true })

let seq = 0
const sessionName = () => 'w' + process.pid.toString(36) + (seq++).toString(36)
const logDirs = new Map()
function logPathFor(name) {
    if (!logDirs.has(name)) {
        const dir = mkdtempSync(join(tmpdir(), 'maafw-warn-log-'))
        logDirs.set(name, { dir, path: join(dir, 'requests.jsonl') })
    }
    return logDirs.get(name).path
}
function dropLog(name) {
    const e = logDirs.get(name)
    if (!e) return
    try { rmSync(e.dir, { recursive: true, force: true }) } catch { /* ignore */ }
    logDirs.delete(name)
}

function spawnCli(args, logPath, extraEnv = {}, timeoutMs = 30000) {
    const child = spawn(process.execPath, [CLI, ...args], {
        env: {
            ...process.env,
            MAA_DAEMON: STUB,
            MAAFW_STUB_LOG: logPath,
            MAAFW_LIVE_RUNS_DIR: join(ISO_ROOT, 'runs'),
            MAAFW_LIVE_RUN_DIR: join(ISO_ROOT, 'daemon'),
            MAAFW_LIVE_NO_UPDATE_CHECK: '1',
            ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += String(d)))
    child.stderr.on('data', (d) => (out += String(d)))
    const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            try { child.kill() } catch { /* ignore */ }
            reject(new Error(timeoutMs + 'ms 内没退出：' + out.slice(-500)))
        }, timeoutMs)
        child.on('exit', (c) => { clearTimeout(timer); resolve({ out, code: c }) })
    })
    return { child, done }
}

function parseJson(out) {
    const i = out.indexOf('{')
    assert.ok(i >= 0, '输出里没有 JSON：' + out)
    return JSON.parse(out.slice(i))
}

function metaFile(name) {
    return join(homedir(), '.maafw-live', 'sessions', name, 'meta.json')
}
function readMeta(name) {
    return JSON.parse(readFileSync(metaFile(name), 'utf8'))
}
function writeMeta(name, meta) {
    writeFileSync(metaFile(name), JSON.stringify(meta, null, 2))
}

async function startSession(name, log, extraEnv = {}) {
    const r = await spawnCli(['repl', '--session', name, '--kind', 'adb', '--target', 'stub', '--cmd', 'probe'], log, extraEnv).done
    assert.equal(r.code, 0, '会话应起成功：' + r.out)
}

async function cleanup(name) {
    try { await spawnCli(['repl', '--session', name, '--session-stop'], logPathFor(name), {}, 20000).done } catch { /* ignore */ }
    dropLog(name)
}

test('同版会话：不产生混版告警', async (t) => {
    const name = sessionName()
    const log = logPathFor(name)
    t.after(() => cleanup(name))
    await startSession(name, log)
    const r = await spawnCli(['probe', '--session', name, '--json'], log).done
    assert.equal(r.code, 0, r.out)
    const env = parseJson(r.out)
    assert.deepEqual(env.warnings, [], '同版不应有 warnings：' + r.out)
})

test('混版会话：human 提示保留，JSON warnings 带稳定前缀', async (t) => {
    const name = sessionName()
    const log = logPathFor(name)
    t.after(() => cleanup(name))
    await startSession(name, log)
    const meta = readMeta(name)
    meta.cliVersion = '0.0.0-old'
    writeMeta(name, meta)

    const r = await spawnCli(['probe', '--session', name, '--json'], log).done
    assert.equal(r.code, 0, r.out)
    const env = parseJson(r.out)
    assert.ok(env.warnings.some((w) => w.startsWith('session-version-mismatch:')),
        'JSON warnings 必须包含稳定前缀：' + JSON.stringify(env.warnings))
    assert.match(r.out, /行为可能已漂移/, 'human 提示要保留：' + r.out)
    assert.match(r.out, /0\.0\.0-old/, '要指出会话实际版本：' + r.out)
    assert.equal(env.data && typeof env.data, 'object', 'data 形状不能被包装：' + JSON.stringify(env.data))
})

test('缺少 cliVersion 的旧 meta：不虚构不一致', async (t) => {
    const name = sessionName()
    const log = logPathFor(name)
    t.after(() => cleanup(name))
    await startSession(name, log)
    const meta = readMeta(name)
    delete meta.cliVersion
    writeMeta(name, meta)

    const r = await spawnCli(['probe', '--session', name, '--json'], log).done
    assert.equal(r.code, 0, r.out)
    const env = parseJson(r.out)
    assert.deepEqual(env.warnings, [], '缺版本元数据时不应告警：' + r.out)
})

test('混版告警不覆盖业务 warnings（frame get 的 warn 仍在）', async (t) => {
    const name = sessionName()
    const log = logPathFor(name)
    const extra = {
        MAAFW_STUB_REPLIES: JSON.stringify({
            frame_get: {
                ok: true, path: '/tmp/warn-frame.png', bytes: 1, w: 10, h: 10, seq: 1, t: 0,
                ctrlW: 10, ctrlH: 10, source: 'l0-full', sourceResolution: 1, degraded: false,
                warn: '原有业务警告',
            },
        }),
    }
    t.after(() => cleanup(name))
    await startSession(name, log, extra)
    const meta = readMeta(name)
    meta.cliVersion = '0.0.0-old'
    writeMeta(name, meta)

    const r = await spawnCli(['frame', 'get', '1', '--session', name, '--json'], log, extra).done
    assert.equal(r.code, 0, r.out)
    const env = parseJson(r.out)
    assert.ok(env.warnings[0].startsWith('session-version-mismatch:'), '混版告警应在首位：' + JSON.stringify(env.warnings))
    assert.ok(env.warnings.includes('原有业务警告'), '业务 warnings 不能被覆盖：' + JSON.stringify(env.warnings))
})

test('repl --session --cmd 路径也把混版告警放进顶层 warnings', async (t) => {
    const name = sessionName()
    const log = logPathFor(name)
    t.after(() => cleanup(name))
    await startSession(name, log)
    const meta = readMeta(name)
    meta.cliVersion = '0.0.0-old'
    writeMeta(name, meta)

    const r = await spawnCli(['repl', '--session', name, '--cmd', 'probe', '--json'], log).done
    assert.equal(r.code, 0, r.out)
    const env = parseJson(r.out)
    assert.ok((env.warnings ?? []).some((w) => w.startsWith('session-version-mismatch:')),
        '--cmd 路径也要有 warnings：' + JSON.stringify(env.warnings))
})
