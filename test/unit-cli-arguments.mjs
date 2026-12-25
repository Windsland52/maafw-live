/**
 * 命令行参数（回归）：`--cmd` 与一次性命令里写错的参数不能变成别的动作。
 *
 * 全部在进程内跑：假 client 记账，断言"该发的发对了、不该发的一条没有"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { dispatchArgv } from '../lib/commands/dispatch.js'
import { replToArgv } from '../lib/commands/repl.js'

function fakeClient(replies = {}) {
  const calls = []
  return {
    calls,
    events: { events: [] },
    logTail: () => [],
    stats: () => ({ alive: true, restarts: 0 }),
    call: async (cmd, args) => {
      calls.push({ cmd, ...args })
      return replies[cmd] ?? { ok: true }
    },
  }
}
const cwd = tmpdir()
/* --image 只要存在即可：参数在读图之前就被拒 */
const roiArgs = ['--image', import.meta.filename, '--target', 't.png', '--resource-dir', '.']
const send = async (argv, client = fakeClient()) => {
  const { result } = await dispatchArgv(argv, { client, cwd })
  return { result, calls: client.calls }
}

test('--cmd 的 REPL 写法翻成 argv：位置参数落到对应选项，不会被丢掉', () => {
  for (const [line, argv] of [
    ['frame 42', ['frame', 'get', '42']],
    ['frame --cwd . --out f.png', ['frame', 'get', '--cwd', '.', '--out', 'f.png']],
    ['frame get 42', ['frame', 'get', '42']],
    ['frame --out f.png', ['frame', 'get', '--out', 'f.png']],
    ['frame --roi=0,0,1,1', ['frame', 'get', '--roi=0,0,1,1']],
    ['frame status', ['frame', 'status']],
    ['screencap -h', ['screencap', '-h']],
    ['wait stable --timeout 100', ['wait', 'stable', '--timeout', '100']],
    ['screencap a.png', ['screencap', '--out', 'a.png']],
    ['screencap --out a.png', ['screencap', '--out', 'a.png']],
    ['events 5', ['events', '--limit', '5']],
    ['device adb', ['device', '--kind', 'adb']],
  ]) assert.deepEqual(replToArgv(line), argv, line)
  assert.equal(replToArgv('frame diff --a 1 --b 2 --rois "0,0,1,1"'), null, 'REPL 私有命令')
})

test('负数是位置参数，不是短选项', async () => {
  for (const [argv, want] of [
    [['scroll', '0', '-120'], { dx: 0, dy: -120 }],
    [['move', '-10', '0', '--raw'], { dx: -10, dy: 0 }],
    [['move', '--raw', '-10', '-.5'], { dx: -10, dy: -0.5 }],
    [['scroll', '--', '0', '-120'], { dx: 0, dy: -120 }],
    [['swipe', '100', '200', '-5', '300', '--duration', '50'], { x1: 100, x2: -5, duration: 50 }],
    [replToArgv('scroll 0 -120'), { dx: 0, dy: -120 }],
  ]) {
    const { result, calls } = await send(argv)
    assert.equal(result.exitCode, 0, argv.join(' ') + '：' + JSON.stringify(result.error))
    for (const [k, v] of Object.entries(want)) assert.equal(calls[0][k], v, argv.join(' '))
  }
  /* 取值选项后面的负数仍是那个选项的值，不能悄悄变成坐标 */
  const { result, calls } = await send(['press', '1', '--duration', '-5', '2'])
  assert.equal(result.exitCode, 2)
  assert.equal(calls.length, 0)
})

test('macOS 的键码 0 可以单独或作为组合键下发', async () => {
  for (const [cmd, raw, expected] of [['key', '0', 0], ['keys', '55+0', [55, 0]]]) {
    const { result, calls } = await send([cmd, raw, '--kind', 'macos', '--target', 'stub'])
    assert.equal(result.exitCode, 0, JSON.stringify(result.error))
    const input = calls.find(c => c.cmd === 'input')
    assert.deepEqual(input.codes ?? input.code, expected)
  }
})

test('写错的数字和多余的位置参数一律退 2，不下发任何请求', async () => {
  for (const [argv, name] of [
    [['swipe', '1', '2', '3', '4', '--duration', '1s'], /--duration/],
    [['press', '', '5'], /x 必须是数字/],
    [['press', '1', '2', '--duration='], /--duration/],
    [['press', '1', '2', '--duration=-1'], /--duration/],
    [['key', ''], /code 必须是数字/],
    [['key', '-3'], /code 必须是不小于 0 的整数/],
    [['keys', '55,'], /keys 键码/],
    [['keys', '55+ +0'], /keys 键码/],
    [['dbclick', '1', '2', '--gap', 'x'], /--gap/],
    [['click', '1', '2', '--pressure', 'x'], /--pressure/],
    [['connect', '--kind', 'adb', '--short-side', 'abc'], /--short-side/],
    [['connect', '--kind', 'adb', '--long-side', '0'], /--long-side/],
    [['frame', 'get', '0'], /seq/],
    [['frame', 'get', '1', '2'], /多余的位置参数/],
    [['screencap', 'a.png'], /多余的位置参数/],
    [['events', '5'], /多余的位置参数/],
    [['device', 'adb'], /多余的位置参数/],
    [['wait', 'stable', '100'], /多余的位置参数/],
    [['run', 'A', 'B', '--resource-dir', '.'], /多余的位置参数/],
    [['key', '3', '4'], /多余的位置参数/],
    [['repl', 'screencap', 'a.png'], /多余的位置参数/],
    [['repl', '--kind', 'adb', '--short-side', 'abc'], /--short-side/],
    [['repl', '--session', 'no-such-session', '--kind', 'adb', '--short-side', 'abc', '--cmd', 'probe'], /--short-side/],
    [['wait', 'stable', '--roi', '1,,20,20'], /--roi 的 y/],
    [['frame', 'get', '1', '--roi', '1,2,3'], /--roi 要写成 x,y,w,h/],
    [['swipe', '1', '2', '3', '4', '--via', '5,6;,7'], /--via 的 x/],
    [['events', '--limit', '0.5'], /--limit/],
    [['events', '--since='], /--since/],
    [['run', 'A', '--resource-dir', '.', '--timeout='], /--timeout/],
    [['run', 'A', '--resource-dir', '.', '--watch', 'x', '--watch-interval', 'abc'], /--watch-interval/],
    [['timing', 'A', '--resource-dir', '.', '--timeout='], /--timeout/],
    [['reco', '--resource-dir', '.', '--seq', 'abc'], /--seq/],
    [['reco', '--resource-dir', '.', '--seq='], /--seq/],
    [['annotate', '--seq='], /--seq/],
    [['color', '--kind', 'adb', '--roi', ',,,'], /--roi/],
    [['crop', '--point', '1,'], /--point 的 y/],
    [['crop', '--point', '1,2', '--pad='], /--pad/],
    [['calibrate', '--kind', 'adb', '--interval='], /--interval/],
    [['screencap-probe', '--interval', 'abc'], /--interval/],
    [['roi-check', ...roiArgs, '--roi', '1,2,3,'], /--roi 的 h/],
    [['roi-check', ...roiArgs, '--roi', '1,2,3,4', '--threshold='], /--threshold/],
    [['roi-compare', ...roiArgs, '--rois', '1,2,,4'], /--rois 的 w/],
    [['roi-compare', ...roiArgs, '--roi', '1,2,3,4', '--offsets', '0,'], /--offsets 的 dy/],
    [['roi-compare', ...roiArgs, '--rois', '1,2,3,4', '--gap='], /--gap/],
    [['kf', 'promote', '--latest', 'foo'], /给序号/],
    [replToArgv('screencap a.png b.png'), /多余的位置参数/],
  ]) {
    const { result, calls } = await send(argv)
    assert.equal(result.exitCode, 2, argv.join(' ') + '：' + JSON.stringify(result))
    assert.equal(result.error.code, 'BAD_ARGUMENTS')
    assert.match(result.error.message, name)
    assert.deepEqual(calls, [], argv.join(' '))
  }
})
