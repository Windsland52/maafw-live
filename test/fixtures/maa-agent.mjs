/** 真 agent 子进程（与 daemon 同一份绑定的 server 侧）：给需要真实握手与自定义动作的用例用。 */
import { createRequire } from 'node:module'

const { Server } = createRequire(import.meta.url)('@maaxyz/maa-node/server')
const flag = (name) => process.argv.includes(name)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* 后启动的那个：不注册动作，两个 agent 同名注册会被框架拒绝 */
if (flag('--late')) await sleep(1500)
else {
  Server.register_custom_action('Slow', async () => {
    await sleep(2500)
    return true
  })
  Server.register_custom_action('StopSelf', (self) => {
    self.context.tasker.post_stop()
    return true
  })
}
await Server.start_up(process.argv.at(-1))
if (flag('--dies')) {
  await sleep(700)
  process.kill(process.pid)
}
await Server.join()
