/**
 * 重连的收尾顺序：上一轮 run 的 agent 还绑在旧控制器上，得先收它再销毁控制器。
 * 反过来时，之后收 agent 会访问已释放的控制器，进程段错误退出（真绑定上 4 次里 3 次）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { __test } from '../src/daemon/framed.mjs'

const { S, handlers } = __test

test('connect：先收掉上一轮的 agent，再销毁旧控制器', async () => {
  const calls = []
  const step = (name) => () => { calls.push(name) }
  S.agentBind = { clients: [{ child: null, client: { disconnect: step('agent 断开'), destroy: step('agent 销毁') } }] }
  S.ctrl = { destroy: step('控制器销毁') }
  await handlers.stream_start({})
  assert.equal(S.stream, true)
  const connecting = handlers.connect({ kind: 'nope' })
  assert.equal(S.ctrl, null, '收 agent 期间来的命令不能再用旧控制器')
  assert.equal(S.stream, false, '第一次异步等待之前就要停掉旧流')
  assert.equal(S.streamTimer, null)
  assert.equal((await connecting).ok, false)
  assert.deepEqual(calls, ['agent 断开', 'agent 销毁', '控制器销毁'])
  assert.equal(S.agentBind, null)
})
