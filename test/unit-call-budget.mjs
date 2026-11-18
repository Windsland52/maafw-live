/**
 * 调用预算纯函数回归（阶段二）。
 *
 * 钉住：
 *  - 任务时限与调用等待时限分开：`run --timeout 0` 的等待上限是 24h（不是 600s），
 *    且它只是等待上限、不是任务自动停止时间；
 *  - 父子预算单调：识别子层预算不超过父层剩余预算；
 *  - NaN / 负值 / 溢出 / Infinity 不进入 setTimeout；
 *  - TS 预算常数与 daemon 内同款函数一致（防两处漂移）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TIMER_MAX_MS, RUN_WAIT_CAP_MS, DEFAULT_FORWARD_WAIT_MS,
  validDurationMs, clampWaitMs, parseTaskTimeoutMs, runCallWaitMs, runSessionWaitMs,
  recoChildBudgetMs, recoChildBudgetForParent, recoCallWaitMs, recoSpawnTimeoutMs,
  RECO_RESOURCE_MARGIN_MS, forwardWaitForArgv, remainingMs,
} from '../lib/runtime/budget.js'
import { __test } from '../src/daemon/framed.mjs'

test('时长合法性：NaN / 负值 / Infinity / 溢出都拒绝', () => {
  for (const bad of [NaN, -1, -0.5, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 10, 'abc', '']) {
    assert.equal(validDurationMs(bad), null, '应拒绝：' + String(bad))
  }
  assert.equal(validDurationMs(0), 0)
  assert.equal(validDurationMs(1234.9), 1234)
  assert.equal(validDurationMs('2500'), 2500)
})

test('clampWaitMs：永不产生 Infinity / 0ms，非法回退', () => {
  assert.equal(clampWaitMs(Infinity, 5000), 5000)
  assert.equal(clampWaitMs(NaN, 5000), 5000)
  assert.equal(clampWaitMs(-10, 5000), 5000)
  assert.ok(clampWaitMs(0, 5000) >= 1)
  assert.equal(clampWaitMs(TIMER_MAX_MS + 1, 5000), TIMER_MAX_MS)
})

test('parseTaskTimeoutMs：0 合法（不自动停），负值/NaN/溢出非法', () => {
  assert.equal(parseTaskTimeoutMs(undefined), 30000)
  assert.equal(parseTaskTimeoutMs('0'), 0)
  assert.equal(parseTaskTimeoutMs('2500'), 2500)
  assert.equal(parseTaskTimeoutMs('-1'), null)
  assert.equal(parseTaskTimeoutMs('NaN'), null)
  assert.equal(parseTaskTimeoutMs('Infinity'), null)
  assert.equal(parseTaskTimeoutMs(String(TIMER_MAX_MS + 1)), null)
  assert.equal(parseTaskTimeoutMs(String(Number.MAX_SAFE_INTEGER + 1)), null)
})

test('run 的调用等待：覆盖任务时限 + 准备/收尾，timeout=0 用 24h 等待上限', () => {
  assert.equal(runCallWaitMs(0), RUN_WAIT_CAP_MS, 'timeout=0 的等待上限是 24h，不是任务时限')
  assert.ok(runCallWaitMs(600_000) > 600_000, '10 分钟任务必须有超过 600s 的调用等待')
  assert.ok(runCallWaitMs(600_000) < RUN_WAIT_CAP_MS)
  assert.equal(runSessionWaitMs(0, false), Math.min(TIMER_MAX_MS, RUN_WAIT_CAP_MS + 30_000))
  const mayStart = runSessionWaitMs(0, true)
  assert.ok(mayStart > runSessionWaitMs(0, false), '可能启动会话时要加上启动/pretask 预算')
  assert.ok(mayStart <= TIMER_MAX_MS)
})

test('forwardWaitForArgv：run --timeout 0 不再被固定 600s 截断；其它命令保持保守上限', () => {
  const zero = forwardWaitForArgv(['run', 'X', '--timeout', '0'], false)
  assert.ok(zero > 600_000, 'run --timeout 0 的转发等待必须超过旧的 600s：' + zero)
  assert.ok(zero <= TIMER_MAX_MS)
  assert.equal(forwardWaitForArgv(['run', 'X'], false), runSessionWaitMs(30000, false))
  assert.equal(forwardWaitForArgv(['probe'], false), DEFAULT_FORWARD_WAIT_MS)
  assert.equal(forwardWaitForArgv(['run', 'X', '--timeout', '-1'], false), DEFAULT_FORWARD_WAIT_MS)
  assert.equal(forwardWaitForArgv(['run', 'X', '--timeout=0'], true), runSessionWaitMs(0, true))
  /* --project 会让会话内 run 再走 ensureSession/pretask，外层等待必须含启动预算 */
  assert.equal(forwardWaitForArgv(['run', 'X', '--project', '.', '--timeout', '500'], false),
    runSessionWaitMs(500, true))
})

test('reco 预算：先定本层剩余，再扣准备/收尾；父子不得同减成相等', () => {
  assert.equal(recoChildBudgetMs(1), 90000)
  assert.equal(recoChildBudgetMs(10), 90000)
  assert.equal(recoChildBudgetMs(30), 120000)
  assert.equal(recoChildBudgetMs(-5), 90000)
  /* 父层剩余 100s、30 例：等待吃满父层 100s，子预算再扣 20s 余量 → 80s，不再两侧各减变成 95/95 */
  assert.equal(recoCallWaitMs(30, 100_000), 100_000)
  assert.equal(recoChildBudgetForParent(30, 100_000), 80_000)
  assert.equal(recoCallWaitMs(30, 100_000) - recoChildBudgetForParent(30, 100_000), RECO_RESOURCE_MARGIN_MS)
  assert.equal(recoChildBudgetForParent(30, 20_000), 0)
  assert.equal(recoChildBudgetForParent(30, 4_000), 0)
  assert.equal(recoChildBudgetForParent(30), 120000)
  const wide = recoCallWaitMs(30, 500_000)
  assert.equal(wide, 140000)
  assert.equal(recoCallWaitMs(30, 0), 0)
})

test('daemon 的 recoChildBudget 与 TS 预算函数一致', () => {
  for (const n of [0, 1, 10, 18, 24, 30, 100]) {
    assert.equal(__test.recoChildBudget(n), recoChildBudgetMs(n), '用例数 ' + n + ' 两处预算不一致')
  }
  assert.equal(__test.recoChildBudgetFromArgs({}, 30), 120000)
  assert.equal(__test.recoChildBudgetFromArgs({ budgetMs: 50000 }, 30), 50000)
  assert.equal(__test.recoChildBudgetFromArgs({ budgetMs: 999999 }, 1), 90000)
  assert.equal(__test.recoChildBudgetFromArgs({ budgetMs: NaN }, 1), null)
  assert.equal(__test.recoChildBudgetFromArgs({ budgetMs: -1 }, 1), null)
})

test('remainingMs 用单调时钟，非法输入归零', () => {
  assert.equal(remainingMs(1500, 1000), 500)
  assert.equal(remainingMs(500, 1000), 0)
  assert.equal(remainingMs(NaN, 1000), 0)
})

test('reco 启动子进程：扣已耗时，不设 1s 地板', () => {
  assert.equal(recoSpawnTimeoutMs(500, 0), 500)
  assert.equal(recoSpawnTimeoutMs(1000, 900), 100)
  assert.equal(recoSpawnTimeoutMs(1000, 1000), 0)
  assert.equal(recoSpawnTimeoutMs(1000, 1500), 0)
  assert.equal(recoSpawnTimeoutMs(0, 0), 0)
  assert.equal(recoSpawnTimeoutMs(-1, 0), 0)
  for (const [budget, elapsed] of [[500, 0], [50, 0], [120000, 1000], [90000, 20000], [1000, 1000]]) {
    assert.equal(__test.recoSpawnTimeoutMs(budget, elapsed), recoSpawnTimeoutMs(budget, elapsed),
      'daemon/TS spawn 超时不一致：budget=' + budget + ' elapsed=' + elapsed)
  }
})
