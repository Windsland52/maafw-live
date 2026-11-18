# 工作台接入与验收

本文面向要把 maafw-live 接进工作台/插件的开发者，说明两条**已有**接入路径的生命周期、
订阅/轮询能力和限制，以及一条可复跑的接入验收脚本。帧层级与留存语义见
[keyframe-retention-contract-v0.md](keyframe-retention-contract-v0.md)。

第一版只覆盖本机进程接入；**不提供**任意客户端附着到已有 daemon、HTTP/MCP 服务、多客户端
共享同一 daemon、浏览器视频传输。这些不是本轮的交付面。

## 1. 两条接入路径

### 1.1 插件自行持有 `spawnDaemon` 客户端

**入口**：包导出的客户端（源码 `src/client/daemon.ts`，发布产物 `lib/client/daemon.js`）：

```js
import { spawnDaemon } from '@windsland52/maafw-live/client'

const client = spawnDaemon({ runDir: '/tmp/maa-run' }) // runDir 建议给独立目录
const info = await client.init() // { ok, previewPath, daemonId, framesDir, kfQuota }
try {
  await client.call('connect', { kind: 'adb', target: '127.0.0.1:16384' })
  await client.call('stream_start', { fps: 5 })
  const frame = await client.call('frame_get', { seq: 42, src: 'full', out: '/tmp/f42.png' })
  const kf = await client.call('kf_promote', { seq: 42 })
  console.log(frame.path, kf.id, kf.path, kf.sha256)
} finally {
  client.close()
}
```

**生命周期**

- 一个 `DaemonClient` = 一个 daemon 子进程 = 一个设备会话（一个 Controller + Tasker + 帧流）。
  第一次 `call`/`init` 时惰性 spawn；`init()` 的握手回执给出 `previewPath`、`framesDir`、
  `daemonId`、`kfQuota`。
- 调用方**自己拥有**这条会话：不需要时 `close()`（先发 `shutdown`，1.5s 后硬杀兜底）。
  宿主进程退出时 daemon 会通过 stdin/父进程探测自行收摊，不把 agent 树留给系统。
- `connect` 会先销毁已有 Controller（帧流随之停止并推 `stream_stopped`），需要继续看帧
  必须重新 `stream_start`。
- 帧流、L0 原图缓存、事件环都是 daemon 进程态；daemon 一关，`seq` 与热缓存就没了。需要
  跨会话的证据必须**在看到时就 `kf_promote`**。

**实际支持的订阅/轮询能力**

- 推送：`subscribe('frame', cb)`（每接受一帧的 `meta {seq,t,hash,diff,w,h}` 与 `preview` 路径）、
  `subscribe('event', cb)`（`change` / `stable` / `run` 节点事件，各带 `frame` 锚点）、
  `subscribe('stream_error', cb)`、`subscribe('stream_stopped', cb)`。
- 本地环：`client.events.frames` / `.events` / `.errors` / `.logs`，`client.events.preview` 是
  最新预览帧路径；日志环有上限（400 行），长时间运行需自己轮询读走。
- 轮询：`frame_get`（按**具体 seq** 取；`src:'full'` 只从 L0 原图导，已淘汰则失败，不静默降级）、
  `stream_status`（`running/fps/scale/seq/ring/events/full/session`）、`events_list`
  （daemon 内事件环，上限 1200 条）、`l0_status`、`kf_promote`、`tpl_crop`。
- 调用超时：客户端会先 `ping` 探活。daemon 能应答时**只失败该次调用、保留会话与缓存**；
  ping 不应答才按卡死硬杀；下次调用会重生一个空 daemon，需要重新 `connect`。

**限制与安全操作集**

- 像素默认不通过 JSON 传输：预览是落盘文件（原子替换、内容每帧变化），大图/裁剪走
  `frame_get` 的 `out` 路径。工作台必须能读本机文件系统。
- 插件路径**没有** CLI 命名会话那一层请求分类；`run` 期间哪些命令可以发由调用方自己把关。
  安全操作集与阶段一一致：`run_stop`、已有缓存的 `frame_get`、`stream_status`、
  无 watch 的 `events_list`、`l0_status` 可以；`stream_start/stop`、`screencap`、`wait`、
  `reco --act`、第二个 `run`、输入类命令不要在任务运行期间发送（Tasker/Controller 的并发
  约束不能由 IPC 并发能力推出）。
- 一个 daemon 同一时刻只属于一个调用方；同一台设备同一时刻只允许一个所有者。
- 裸 `seq` 的解释范围绑定 **daemon 实例 + 连接代次**；daemon 重启或重连后不能拿旧数字当
  同一捕获，必须用 `kf:` 完整 ID 或重新观察。

### 1.2 CLI 复用命名会话

**入口**：`maafw-live repl --session <name>`。首次调用会起一条脱离父进程的常驻 repl
（内部 `--session-serve`，从命名管道收命令），之后同 name 的调用复用它；也可直接用
`--session` 把其它命令转发进去：

```bash
# 首次：带连接参数，会话常驻（--no-pretask 避免观测前跑“重启游戏”类 pretask）
maafw-live repl --session cc --project ./my-project --no-pretask
# 后续：同一条会话里执行命令，逐条串行
maafw-live repl --session cc --cmd "stream start --fps 5"
maafw-live repl --session cc --cmd "frame status"
maafw-live repl --session cc --cmd "frame get 42 --src full --out ./f42.png"
maafw-live repl --session cc --cmd "kf promote 42"
maafw-live repl --session cc --cmd "run MyTask --timeout 0"
maafw-live stop --session cc                    # 控制通道：不必等 run 的最终回执
maafw-live repl --session cc --session-status   # 存活、连接参数、CLI 版本
maafw-live repl --session cc --session-stop     # 收掉会话（进程树）
```

**生命周期**

- 会话目录 `~/.maafw-live/sessions/<name>/`：`meta.json`（pid、管道、启动时间、`connectArgs`、
  `cliVersion`）与 `serve.log`。Windows 管道为 `\\.\pipe\maafw-live-<name>`，POSIX 为
  socket 文件。会话名字白名单为字母数字与 `-` `_`，1–48 字符。
- 首次 `repl --session` 完成连接后才监听管道；`--session-status` 报告存活与混版信息。
- meta 存在但进程已死时，下一条 `--session` 命令会按 meta 里的连接参数**自动重起**；
  不需要/不接受自动重起时先 `--session-stop` 清掉。
- `--session-stop` 杀掉会话进程树并删除会话目录；会话里的 daemon、帧流、L0 一并消失。
- 会话的 daemon 使用**默认 runDir**（`MAAFW_LIVE_RUN_DIR`，未设则 `~/.maafw-live`），
  因此会话内 `kf promote` 写的是该目录下的 `frames/`。离线读侧（`kf list` / `kf resolve`、
  `crop --from-kf`、`annotate --from-kf`、`reco --kf`）缺省库根也是同一处：`defaultRunDir()/frames`。
  验收/测试应覆盖 `MAAFW_LIVE_RUN_DIR` / `MAAFW_LIVE_RUNS_DIR`，不要写进用户默认库。

**实际支持的订阅/轮询能力**

- CLI 是**请求/响应**，没有跨进程推送订阅。工作台要观察就在会话上轮询：
  `repl --session <name> --cmd "frame status"`、`... --cmd "frame get <seq>"`、
  `... --cmd "events --limit 20 [--since <seq>]"`、`... --cmd "kf status"`。
- 事件环、L0、帧流都留在会话 daemon 内，因此多次 CLI 调用看到的是同一份 `seq`/缓存。
- 返回结构化结果：`repl --session <name> --cmd "..." --json` 的 `data.results[]` 是每条命令
  的 `CommandResult`（含 `data`、`exitCode`、`warnings/error`），可被工作台直接解析。
- 阶段一的并发分类（按解析后的命令与参数，不按命令名猜）：
  - `observe`：`frame status`、已有缓存的 `frame get`（不带连接参数）、无 `--watch` 的
    `events`、`kf status/list/resolve`——可在长任务期间并行，但不隐式连接/截图/起流。
  - `control`：`stop`、REPL `quit` / `exit`——独立通道，不等长 `run` 的最终回执。`quit` / `exit` 会收掉会话进程。
  - `exclusive`：`run`、`stream start/stop`、`connect/disconnect`、`input`、`kf promote`、
    `reco --act`、`events --watch`、`wait`、`screencap` 等。已有独占命令在跑时，新独占命令
    立即返回 `SESSION_BUSY`，**不排队到前一条结束后偷偷执行**。交互式 line `run`
    仍可立刻回「已提交」，但独占槽持有到任务真正结束。

**限制**

- 没有推送：轮询频率由工作台控制；`events --watch` 会起流且按独占分类，不能当“看缓存”用。
- `frame status`/`frame get` 只能看已有缓存；`seq` 被 L0 淘汰后 `--src full` 会失败，CLI 会
  明确报淘汰并提示先 `kf promote`，不会拿最新帧或 L1 小图冒充。
- `stream start/stop` 目前是 REPL 方言（不是独立顶层命令），命名会话里要用
  `repl --session ... --cmd "stream start ..."`。
- 混版：会话 `meta.cliVersion` 与当前 CLI 不同时只给警告（human 与 `warnings`），不会自动升级
  常驻进程；需要新行为时 `--session-stop` 后重起。
- CLI 不把 daemon `init.previewPath` 暴露成独立回执；预览文件在 runDir 下的
  `preview.png`（`MAAFW_LIVE_RUN_DIR`，未设则 `~/.maafw-live/preview.png`）。要固定证据必须走 `frame get` + `kf promote`，不能读 preview.png。

## 2. 接入验收脚本

脚本：`scripts/accept-workbench.mjs`。前置：`npm install && npm run build`（脚本走 `lib/` 与
`bin/`，与发布路径一致）。

```bash
node scripts/accept-workbench.mjs                 # 离线段（无设备），默认动作
node scripts/accept-workbench.mjs --out ./evidence # 同离线段，并保留证据与报告
node scripts/accept-workbench.mjs --target 127.0.0.1:16384
node scripts/accept-workbench.mjs --project ./my-project --controller C1 [--target <覆盖地址>]
node scripts/accept-workbench.mjs --session <已有会话名>   # 只读复用，不启动/停止/写入
```

**参数**：`--target` 是显式 adb 地址（没有默认值）；`--project` 用于只读地按 interface.json
规划控制器（可选 `--controller`，`--target` 可覆盖规划出的地址）；`--session` 只做调用方会话
的只读检查；`--out` 把证据与 `accept-workbench-report.json` 留在指定目录（默认临时目录随
脚本退出清理）。`--session` 与 `--target/--project` 互斥：后者会另起脚本自己的会话。

**离线段（默认，无设备，必须全过）**

用 `spawnDaemon({ runDir: <临时目录> })` 起**真实 daemon 进程**，只把 Controller 换成按
PNG 列表出帧的合成控制器（测试替身）。因此帧环、`preview.png`、`frame_get`、L0、
`kf_promote`、JSON 协议都是真实实现。证明：

1. 帧流启动后取得带 `seq`、时间、来源、控制器尺寸的预览信息；`preview.png` 两次采样不同，
   明确它是可变预览、不能当固定证据。
2. 固定一个**具体 seq**：`frame get <seq> --src full` 与 `kf promote <seq>` 指向同一捕获
   （`captureSeq`、`capturedAt`、`ctrlW/H` 逐字段核对，解码像素逐像素核对），随后画面继续
   更新（seq 继续前进）。
3. 关掉测试 daemon 后，真实 CLI `kf resolve --dir <临时库>` 仍为 `available`，`crop --from-kf`
   仍能裁出 L2，产物与 `.prov.json` 的 `derivedFrom`、裁剪框、源图像素逐项对应。
4. 源帧已淘汰：`kf promote` 明确失败、`frame get --src full` 明确失败；仅有 L1 时带 `roi` 的
   `auto` 显式返回 `source=l1-ring`、`degraded=true` 与警告，且仍指向指定 seq，不拿最新帧冒充。
5. 帧尺寸改变后旧 seq 仍报捕获时 `ctrlW/H`（真机重连见下方覆盖矩阵）。
6. 解析后源文件被替换：`kf resolve` 报 `corrupt`（sha256 不匹配），`crop --from-kf` 退出 3 /
   `KF_CORRUPT`。

**在线段（只有显式给 `--target` 或 `--project` 才执行）**

- 真实控制器上重复上面的固定捕获链（`B` 组）：连接、起流、固定 seq、`frame get --src full`、
  `kf promote`、断开 daemon、离线 `kf resolve` + `crop --from-kf`。
- 脚本**自己创建**一条命名会话（唯一名字），在测试专用资源上跑一个只有
  `ColorMatch + DoNothing` 的挂机循环（不做任何输入，不依赖用户游戏状态），证明阶段一：
  长 `run` 期间 `frame status` / `events`（无 watch）/ `kf status` / 已有缓存帧读取都快速返回；
  `stop` 走独立控制通道快速返回，覆盖 host 准备（`ensureSession` 连接期间）与 daemon 执行；
  `run` 回执落账为 `stopped=true`、`stopReason=run_stop`（不是超时截断）。
- 结束后 `--session-stop` 只收掉脚本自己创建的会话，再删临时 runDir。

**退出码**：`0` 实际执行的段全过（在线段因未给参数而 SKIP 也算 0）；`1` 有检查失败；`2` 参数用法错误。

**清理保证**

- 每次运行在系统临时目录建独立 `runDir`，关键帧库是它的 `frames/` 子目录；退出时递归删除。
  不写 `~/.maafw-live/frames`，不占用户库配额。任务回执与会话 daemon 的默认 runDir 走
  `MAAFW_LIVE_RUNS_DIR` / `MAAFW_LIVE_RUN_DIR` 指进同一临时根，不修剪用户 `~/.maafw-live/runs`。
- 在线段自建的会话名带进程号+随机后缀，只在 `finally` 里 `--session-stop` 自己的名字。
- `--session <调用方会话>` 模式**只读**：只做 `--session-status`、`frame status`、
  `frame get`（输出到临时目录）与 preview.png 采样（先 `MAAFW_LIVE_RUN_DIR`，再
  `~/.maafw-live`）；不 `stream start/stop`、不 `run`、不 `kf promote`，也不停止/删除调用方会话。
- `--out` 目录由调用方指定，脚本只往里写证据副本与报告，不清理它。

## 3. 固定帧的工作台规则（必须遵守）

- **`preview.png` 是可变预览**：daemon 每接受一帧就原子替换它，文件内容随时在变。它不是
  证据，不能用来登记“某一帧”。证据链是：记住 `seq`/`t` → 在该帧仍在 L0 时
  `frame_get <seq> --src full` → `kf_promote <seq>` 得到 `kf:` 完整 ID 与 sha256。
- **明确 seq**：所有固定动作都带具体 `seq`；不要先用 `latest` 再事后猜。L0 淘汰后
  `--src full` 必须失败，不接受 L1 缩略图替代 L0。
- **裸 seq 的上下文**：同一 daemon 实例、同一连接代次内 `seq` 才可比。重连/重启/改尺寸后
  旧 seq 仍指向旧捕获（per-frame 尺寸），但跨 daemon 的“同号”不是同一帧；持久引用只用
  完整 `kf:` ID。
- **库帧身份**：manifest 的 `id/sha256/ctrlW/ctrlH/captureSeq/capturedAt` 是离线解析与裁剪
  的依据；L0 文件被替换时 `resolve` 报 `corrupt`，裁剪拒绝。L2 的 `.prov.json` 必须能逐项
  对回这些字段与真实裁剪框。

## 4. 覆盖矩阵（复用既有验收，不重复断言）

| 情形 | 覆盖位置 | 说明 |
| --- | --- | --- |
| 预览 → 固定 seq → `frame get --src full` + `kf promote` → 断开 → `kf resolve` + `crop --from-kf` | `scripts/accept-workbench.mjs` 离线段（合成控制器）/ 在线段（真机） | 本文的主链路 |
| 源帧已淘汰、仅有 L1、显式降级警告 | `accept-workbench.mjs` A5–A9（合成）；真机淘汰升格见 `scripts/accept-emulator.mjs` R2g | 不把 L1 冒充 L0、不取最新帧 |
| 重连改控制器尺寸后旧帧仍用捕获时尺寸 | **真机**：`scripts/accept-emulator.mjs` R1；合成尺寸切换不变量：`accept-workbench.mjs` A10 | 不在本脚本复制 R1 的完整判据 |
| 库帧解析与 L0 文件丢失/被改 | `scripts/accept-kf-offline.mjs` O1–O8、`scripts/accept-crop-fromkf.mjs` K7/K8、`test/unit-crop-kf.mjs` | 本脚本只补 CLI 层 `resolve`/`crop` 的替换拒绝（A11–A12） |
| 长任务期间缓存观测与 stop 通道 | `accept-workbench.mjs` C 组（真机 + 测试资源）、阶段一单测 `test/unit-session-control.mjs` | C 组需要设备；无设备时只跑离线并明确 SKIP |
| 帧身份/出处纯函数 | `test/unit-workbench-accept.mjs` | 参数解析、seq 身份固定、manifest→provenance→像素对照 |

## 5. 剩余限制

- 没有真实设备时，在线段（真机固定捕获链、长任务观测/停止）只能 SKIP；离线段是测试替身
  驱动真实 daemon，不等于真机并发与控制器兼容性结论。
- 命名会话路径没有跨进程推送，只能轮询；也没有为单条会话指定独立 `runDir` 的 CLI 参数，
  会话的 `kf promote` 会写默认库——工作台验收不要走调用方会话做升格。
- 预览文件路径与内容是实现细节：第一版按 runDir 下的 `preview.png` 识别会话预览
  （`MAAFW_LIVE_RUN_DIR`，未设则 `~/.maafw-live/preview.png`）；daemon 的
  `init.previewPath` 目前只对自行持有客户端的插件可见。
- 任意客户端附着到已有 daemon、跨进程共享同一 daemon、HTTP/MCP、浏览器视频不在第一版范围。
- `frame_get` 依赖 L0 仍在缓存中；高频画面下滚动窗口很短（实测 10fps 约 1.6 秒），工作台
  应在看到目标帧时立即固定，不能攒到最后。
