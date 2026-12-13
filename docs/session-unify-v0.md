# 会话与一次性命令统一方案 v0（设计审查 P0-3）

> 状态：**实现状态核对（2026-11-17）**：L1 已实现、L2 已实现、L3 **部分实现**、L4 已实现。
> 来源：2026-11-07 设计审查 P0-3 + M9A 会话复盘。
> 说明：本文件保留原始设计内容（各层正文）；每层开头的「现状」、第 3 节语义边界、第 4 节调度分类与第 5 节预算表按**最终行为**核对，与原始设计冲突时以核对为准。

## 实现状态核对（L1–L4）

| 层 | 设计内容 | 状态 | 实现证据 |
| --- | --- | --- | --- |
| L1 客户端注入 | `CommandContext.client`；`withDaemon` 有 client 则借用、不关 | **已实现** | `src/protocol.ts` 的 `CommandContext.client`；`src/runtime/actions.ts` 的 `withDaemon(ctx, …)`；REPL 与 `--session-serve` 启动时各自 `spawnDaemon()` 并注入 |
| L2 `--session` 全局旗标 + 结构化回执 | `--session <name>` 转发；`ServeReply.result` | **已实现** | `src/index.ts` 在 `dispatchArgv` 前拦截 `--session` 并 `forwardToSession`；`ServeRequest.kind:'exec'` → `ServeReply.result`；`repl --cmd --json` 的 `data.results[]` 带结构化结果 |
| L3 REPL switch → argv 翻译 | 删掉 REPL 的第二份实现 | **部分实现** | `--cmd` 路径逐条 `replToArgv` → `dispatchArgv`（`connect project` / `connect win32` / `wait stable\|change` / 手势等已翻译）；交互式 `click` 复用 `dispatchArgv`，其余命令多数仍在 `runReplLine` 的 switch 中；`stream` / `logs` 未升格为独立 Command，仍只走 REPL 私有 line 路径 |
| L4 `requiresSession` 闸门 | 无会话时退 2 + 指路 | **已实现** | `Command.requiresSession`（布尔或按子命令谓词）+ `planDispatch` 闸门：一次性形态（无 client）返回 `SESSION_REQUIRED`（退 2）；REPL / 会话侧有 client，天然放行。`logs` / `stream` 没有独立 Command，不在闸门表内 |

### 连接与回执的边界

- 每个 daemon 客户端保存一份当前连接的项目计划，交互式命令与转发调用共用。
  `run` 未显式指定连接或资源目录时沿用该计划。断开、重新连接或 daemon 重启会清除旧计划。
- 转发的 `exec` 请求可带 `cwd` 作为解析基准，缺省使用会话启动目录。分类与执行采用同一基准。
- 收到完整回执前发生断线，调用方立即报告 `SESSION_IO`，不会自动重放命令。
- `--session-stop` 先请求 `quit`。需要强制回收时，核对当前记录、目标 PID 的启动命令、
  会话名与本次启动的随机标识。无法核实时保留记录并报告 `SESSION_STOP_FAILED`。
  记录损坏时返回 `SESSION_META_INVALID`。

## 0. 原始动机：三个伤口（设计前状态）

1. **一次性命令拿不到会话态**：每条命令新起 daemon 用完即关，L0 热缓存、帧流、事件环、
   在跑任务全在临时进程里。`stop` 停的是自己刚起的空 daemon（回 `exitCode 0`）；`wait` /
   `frame get` / `events` / `kf promote` 恒失败；`disconnect` 为了断开先新连一次。
2. **命名会话丢信封**：`repl --session x --cmd "frame 999" --json` 只回 `{name,pid}`，
   命令结果整条丢；去掉 `--json` 打印 `{"ok":false}` 退出码仍是 0。
   根因：`ServeReply` 只带 `lines[]`（文本行），没有结构化 `CommandResult`。
3. **REPL switch 是第二份实现**（`repl.ts` ~600 行 29 个 case）：已与一次性命令漂移——
   `connect project` 选不了 controller/resource，`run` 不吃 `--option`。两份实现必继续漂。

## 1. 目标形态

```
maafw-live run T --project .                  # 一次性：本地新 daemon（现状不变）
maafw-live run T --session m9a                # 转发：送到常驻会话的 daemon，同一信封同一退出码
maafw-live repl --session m9a --cmd "run T"   # 与上面完全同一条路径，只是入口不同
maa> run T                                    # REPL 行 → tokenize → argv → 同一 Command.run
```

判断"这条命令需不需要会话态"是命令自己声明的，不是用户记的。

> 现状：`--session` 转发与 `repl --session --cmd` 已按同一 `CommandResult` 回执；交互式 REPL 行
> 仍走旧 switch（L3 部分实现），因此上面第 4 行尚未完全统一到 `Command.run`。

## 2. 分四层落地（每层独立提交、独立可回滚）

### L1 客户端注入（地基）

**现状：已实现。** `CommandContext` 带可选 `client`；`withDaemon(ctx, …)` 有 client 就借用、
不关，没有才 spawn；REPL / session-serve 进程启动时建好 client 并在 dispatch 时注入。

- `CommandContext` 增 `client?: DaemonClient`。`withDaemon`（唯一 spawn 点）：
  `ctx.client` 有则借用、不关；没有才 spawn。
- REPL / session-serve 进程在启动时建好 `client`，dispatch 时注入——同进程内复用连接。
- 改 `withDaemon` 签名意味着所有 `withDaemon(client => …)` 调用点改成
  `withDaemon(ctx, client => …)`。一次机械的签名改动。

### L2 `--session` 全局旗标 + 结构化回执（核心）

**现状：已实现。** `--session <name>` 是全局旗标；入口在命令分发前拦截并转发到命名会话。
`ServeRequest` 有 `kind:'line'|'exec'`，`ServeReply` 带 `v:2` 与 `result: CommandResult`；
`repl --cmd --json` 的 `data.results[]` 按命令顺序带结构化结果（REPL 方言条目为 `null`）。

- **协议 v2**：`ServeRequest` 增 `kind`：`{id, kind:'line', line}`（旧，兼容）/
  `{id, kind:'exec', argv:string[]}`。`ServeReply` 增 `v` 与 `result`：
  `{id, v:2, result: CommandResult}`。旧 `lines[]` 形态保留（REPL 文本糖仍走 line）。
- **session server 侧**：收到 `exec` → `dispatchArgv(argv, ctx{client})` →
  `findCommand(argv[0]).run(ctx)` → 把 `CommandResult` 原样回。
- **客户端侧**：`src/index.ts` main 在 `parseArgs` 后、`findCommand.run` 前拦 `--session <name>`：
  `readSessionMeta` → `pidAlive(meta.pid)` → `sendToSessionExec(meta, argv, budget)` →
  拿到的 `CommandResult` 直接作为本进程输出（exitCode / data / human 全套）。
  - meta 存在、pid 死了：用 `meta.connectArgs` **自动重起**（死会话自愈，不必让用户手动复活）。
  - meta 不存在：退 2 + `先起会话：maafw-live repl --session <name> --project <dir>`。
- **`repl --cmd --json` 修复（白得）**：`--cmd` 的每行走 tokenize→dispatchArgv→CommandResult，
  信封里放 `result` 字段；`--json` 输出 `{name, pid, results: CommandResult[]}`。
  human 路径把 `result.human` 打出来（与交互式同文本）。

> 实现差异：原文「串行队列照旧（共用一条设备连接，排队是对的）」已被阶段一调度取代——
> `exclusive` 忙时立即 `SESSION_BUSY`，`control` / `observe` 走独立通道，不排队（见 §4）。
> 原文「转发预算 = max(命令自身预算, 60s)」也已由阶段二的按命令推导预算取代（见 §5）。

### L3 REPL switch → argv 翻译（消灭第二实现，最大风险层）

**现状：部分实现。** `repl --session --cmd` 的每条命令先 `replToArgv`，能翻译的走
`dispatchArgv`（与一次性 CLI 同一份实现）；交互式 `click` 也走 `dispatchArgv`，其余命令多数仍使用 `runReplLine` 的 switch，
所以不能把整份 L3 标为完成。`stream` / `logs` 没有升格为独立 Command，仍是 REPL 私有命令
（只能在交互式 REPL 或 `--cmd` 的 line 路径使用）。

- `runReplLine(line)` → `tokenize` → **`replToArgv(tokens)`**（纯函数，别名表）→ `dispatchArgv`。
- 需要别名/升格的命令：
  | REPL 写法 | argv | 备注 |
  |---|---|---|
  | `connect project d` | `connect --project d` | 直接映射，已实现 |
  | `connect win32 <t>` | `connect --kind win32 --target <t>` | 已实现 |
  | `wait stable/change` | `wait --mode stable/change` | 已实现 |
  | `frame get/status` | `frame get/status` | 已是子命令 |
  | `stream start/stop/status` | **升格为真 Command** `stream` | 未升格：仍是 REPL 私有命令 |
  | `logs [n]` | **升格为真 Command** `logs` | 未升格：仍是 REPL 私有命令 |
  | `kf list/promote/…` | `kf …` | 对齐 kf.ts 子命令表 |
  | 手势 `click/swipe/key/…` | 同名 input 命令 | 已同名 |
- REPL 保留的本地糖：`help` / `quit` / `exit` / 命令名建议（suggestHead）/ 提示符。
- **判据**：switch 全部 case 删掉后，REPL 行为通过 `unit-session-named` + 交互冒烟验证。
  漂移从结构上消失——因为不再存在第二份实现。
  **当前未达成这一判据**：交互式 REPL 的 switch 仍在；已达成的是 `--cmd` 路径不再维护第二份解析。

### L4 会话必需命令的空会话闸门（~1h）

**现状：已实现。** `Command.requiresSession` 支持布尔或按子命令谓词；`planDispatch` 在
一次性形态（无 `--session`、非 REPL 上下文）命中时退 2（`SESSION_REQUIRED`）并给出
`--session` 指路。`logs` / `stream` 没有独立 Command，不在这张表内（仍是 REPL 私有命令）。

`Command` 增 `requiresSession?: boolean`。命中条件：无 `--session`、非 REPL 上下文
（即一次性 daemon）→ 退 2（USAGE）+ `这条命令需要会话态，用 --session <name> 或 repl`。

| 命令 | 一次性形态为什么没意义 |
|---|---|
| `stop` | 停的是刚起的空 daemon，回 ok 误导 |
| `disconnect` | 为断开先新连一次 |
| `wait` | 预热截图不进环 → 恒 NO_FRAME；就算有帧也没流 |
| `frame get` | 环恒空 → 恒 NO_FRAME |
| `events`（无 --watch） | 原文设计要拦；当前实现未设 `requiresSession`：一次性形态只读空事件环，命令仍能给出可用回答（提示用 `--watch`） |
| `kf promote` | 本进程 seq=0 → 恒失败 |
| `logs`、`stream` | 原文设计为「新 Command，只有会话态才有环可停/日志可读」；实际仍是 REPL 私有命令，不是独立 Command |

实现细节：`stop` / `disconnect` / `wait` 为整命令 `requiresSession: true`；`frame` 只在
`frame get` 子命令命中；`kf` 只在 `kf promote` 命中。`events` 的 `requiresSession` 未设——
无 `--watch` 的一次性形态只读空事件环，但命令本身能给出可用回答（会提示用 `--watch`）。

## 3. 语义边界（最终行为）

1. **`run --session x` 按 Ctrl-C**：中断的是转发方 CLI，**任务在会话里继续跑**
   （signal-guard 装在本地 run 路径；会话内 run 由 server 进程持有）。
   停任务用 `maafw-live stop --session x`。这是"任务属于会话"语义的自然结果。
2. **watch / wait / screencap / reco --act 等独占命令**：都按 `exclusive` 处理。
   已有独占命令在跑时，后续独占命令**立即**得到 `SESSION_BUSY`（稳定错误码，退出 1），
   **不再排队到长任务结束才执行**。长任务期间可并行的是 `control`（`stop`、REPL `quit` / `exit`）与只读缓存观测
   （不带连接参数的 `frame status` / `frame get`、无 `--watch` 的 `events`、`kf list`/`resolve`、
   REPL 的 `logs` / `stream status` 等）；`--watch` 或带连接参数的观测命令仍是独占。
3. **异步 `run` 尾巴（post_task 返回后事件后到）**：完成事件仍落会话级 `unclaimed` 队列，
   只随下一条 line / exclusive 回执带出；**不串进并行的 control / observe 回执**。
4. **`requiresSession` 命令在 REPL 内**：天然有 client，直接跑，闸门不拦；一次性 CLI 无
   `--session` 时退 2 + `SESSION_REQUIRED`。
5. **请求隔离与收尾**：每条请求有自己的 socket / 请求 id / 输出缓冲 / 完成状态，回执只回给
   发起它的调用方；调用方超时或断开后命令可自然收尾，但 `exclusive` 槽要等命令真正结束才释放；
   重复 `stop` 幂等，不损坏会话。
6. **交互式 REPL 的 `run`**：仍立即回「已提交」并把完成行进 `unclaimed`；`--session` 的
   **line** 路径把 `act.run` 的 Promise 交给独占槽——任务未结束前 `click` 等独占命令立即
   `SESSION_BUSY`。`stop` / `quit` / `exit` / 缓存观测仍可并行。`--session` / `--cmd` 的 exec `run` 同样
   持有到任务真正结束。交互式本机 stdin REPL（无 `--session`）仍由 daemon 的「已有任务在跑」兜底。
   `quit` / `exit` 先回 `closing`，约 150ms 后关闭管道，等待 daemon 退出再结束会话进程。
   只停任务不停会话仍用 `stop`。停完任务仍占槽时用 `repl --session <name> --session-stop`。
7. **host 准备期也可停**：命名会话把 `run` 列为 exclusive 之后，真正的 daemon `run` 还要等
   `ensureSession`（连接 / 项目扫描 / pretask）。独占请求进入时分配 host 取消身份；`stop`
   记下该身份并 `run_stop`。`ensureSession` 返回后若已被取消，同一条 `run` 不再提交 daemon。
   下一次 `run` 换新身份，旧 stop 不影响。不靠杀掉设备连接来取消。回执 `stopReason` 区分
   `timeout`（任务时限自停）与 `run_stop`（调用方停止）；准备期手动停即使 `durationMs` 超过
   `--timeout` 也是「被停止」，不是「超时截断」。host 未提交 daemon 的回执 `framesCaptured` 为 `null`，
   不能写 `0` 冒充进程累计帧序。

## 4. 阶段一调度分类

分类发生在命令执行之前，依据是**解析后的命令与参数**：exec 请求走 `planDispatch`（与真实
执行同一份参数解析），line 请求先 `replToArgv`，翻不了的 REPL 私有命令再按 head / 子命令判定；
未知命令、解析失败一律 `exclusive`。

| 类别 | 命令（按解析后的命令 / 子命令） | 行为 | 依据 |
| --- | --- | --- | --- |
| `exclusive` | `connect` / `disconnect`、`run`、`screencap`、`wait`、全部输入命令（`click` / `dbclick` / `press` / `swipe` / `key` / `keys` / `scroll` / `move` / `text`，REPL 私有 `touchdown` / `touchmove` / `touchup`）、`reco`（含 `--act`）、`crop`、`annotate`、`color`、`calibrate`、`timing`、`probe` / `device`（设备枚举）、`events --watch`、带连接参数的 `frame status` / `frame get`、`kf promote`、REPL 的 `stream start` / `stream stop`、未知命令与解析失败 | 同一时刻只允许一条；忙时立即回 `SESSION_BUSY`（退出 1，exec 回执同时带 `result.error.code`），不排队 | `Command.sessionAccess` 缺省 `exclusive`；`classifyReplLine` 对未分类 line 也回 `exclusive` |
| `control` | `stop`（对应 daemon 侧 `run_stop`）；REPL `quit` / `exit` | 长 run 期间也走独立通道立即执行，仍用同一会话与控制器，不新建设备连接。`quit` / `exit` 收掉会话进程 | `stopCommand.sessionAccess: 'control'`；`classifyReplLine` 把 `stop` / `quit` / `exit` 判为 `control` |
| `observe` | `frame status`（不带连接参数）、`frame get`（不带连接参数，读已有缓存）、`events`（不带 `--watch` 且不带连接参数）、`kf status`（不带连接参数）/ `kf list` / `kf resolve`；REPL 私有 `logs`、`stream status`、`frame`（REPL 内全部）、`events`、`help`；`--help` | 可与长命令并行；只读缓存，不隐式 `connect`、不 `screencap`、不 `stream_start`；没有缓存时如实返回不可用 | `frameCommand` / `eventsCommand` / `kfCommand` 的 `sessionAccess` 谓词；`classifyReplLine` 按 head / 子命令判定；带连接参数的观测命令可能触发 `ensureSession` 连接，按 `exclusive` |

补充口径：

- `frame status` / `frame get` / `kf status` 的「不带连接参数」很关键：`ensureSession` 在显式给
  `--project` / `--kind` / `--hwnd` / `--address` 时会规划并连接设备，那是写操作，不能进
  `observe` 通道。
- `events` 的 `--watch` 会自起帧流，`reco --act` 会执行真机动作，`screencap` 会发新截图，
  都不属于只读缓存；它们与 `wait` 一样按 `exclusive`。
- REPL 私有命令不是独立 CLI 命令：`logs` / `stream` / `touchdown` 等只能在交互式 REPL
  或 `repl --cmd` 的 line 路径使用，不能写成 `maafw-live logs` / `maafw-live stream`。

## 5. 阶段二预算表

两条口径分开命名：

- **任务时限**（`taskTimeoutMs`）：`run --timeout` 的原值，决定 daemon 何时 `post_stop`；
  `0` = 不自动停止（停止权交调用方），不是"立即超时"。
- **调用等待时限**（`callWaitMs`）：某个调用方最多等回执多久。它只影响调用方，不改变任务时限；
  超时后不重放动作、不重跑任务。

| 场景 | 任务时限（决定何时停止任务） | 调用等待时限（调用方等回执） | 依据 / 说明 |
| --- | --- | --- | --- |
| `run`（一次性 / `--cmd` 内执行） | `--timeout` 原值；缺省 30s；`>0` 时 daemon 侧最短 500ms；`0` = 不自动 `post_stop` | `min(24h, 任务时限 + 60s 准备 + 15s 收尾)`；`0` → 24h 等待上限 | `runCallWaitMs`、`actions.run`；`timeout=0` 的 24h 只决定调用方等多久，不是任务停止时间 |
| `run --session`（命名会话转发） | 同上（在会话 daemon 内执行） | `run` 调用等待 + 30s IPC 余量 + 180s 启动预算（首次/重起，或转发 argv 带 `--project`/`--kind` 时会在会话内再走一次 `ensureSession`/pretask）；总上限 2^31−1ms | `runSessionWaitMs`、`forwardWaitForArgv`、`session-forward.ts`；180s = pretask 120s + 60s |
| `reco`（含候选 / sweep / 多例） | 无任务时限（识别单测是同步工作，由子进程超时约束） | 先定本层调用等待 `min(子预算 + 20s, 父层剩余)`，再扣 20s 得到子进程 `budgetMs`。父层剩余 100s、30 例 → 等待 100s、子预算 80s。调用等待短于 20s（含显式较短超时）时子预算为 0，拒绝启动。子进程启动时再扣本请求已耗时，**不设 1s 地板**；耗尽则拒绝启动 | `recoCallWaitMs`、`recoChildBudgetForParent`、`recoSpawnTimeoutMs`；`reco_test.budgetMs` 与 daemon 自身 `recoChildBudget` 取较小值 |
| 命名会话排队 / 转发 | — | `exclusive` 忙时立即 `SESSION_BUSY`，**不排队**；`control` / `observe` 可并行；首次启动 / 死会话重起最多等 180s 管道就绪；非 `run` 命令转发沿用 600s 保守上限 | `SessionServer.handle` / `rejectBusy`、`SESSION_START_WAIT_MS`、`DEFAULT_FORWARD_WAIT_MS` |
| `ping`（调用超时后的探活） | — | 3s 探活窗：有应答 → 只失败该次调用（`CALL_TIMEOUT_ALIVE`），保留进程 / 会话 / 缓存；无应答 → 硬杀重启（`CALL_TIMEOUT_RESTARTED`），会话需重新 `connect` | `client/daemon.ts` 的 `probeAlive`、`PING_WAIT_MS` |
| 收尾 | — | `shutdown` 回执后最多等 1.5s 再硬杀；`run` 的 15s 收尾余量已含在调用等待内 | `CLEANUP_WAIT_MS`、`RUN_WRAPUP_MARGIN_MS` |

补充约定：

- 所有预算拒绝 NaN / 负值 / `Infinity` / 溢出，不把非法值交给 `setTimeout`；`run --timeout`
  非法直接 `BAD_ARGUMENTS`（退 2），`reco_test.budgetMs` 非法由 daemon 直接拒绝（NaN、`<=0`、
  超过 2^31−1 都不接受）。
- 跨进程只传**剩余时长**（毫秒），不传 `performance.now()` 读数；进程内耗时用单调时钟。
- 已开始任务的调用方超时后不重放、不重跑：会话态 `run` 的 `CALL_TIMEOUT_ALIVE` 返回
  `data.taskMayStillRun = true` 与 `pending` 提示；会话转发超时返回 `SESSION_TIMEOUT` 并指路
  `stop` / `frame status` / `events`；`SESSION_BUSY` 用于忙拒绝，不用于超时。
- daemon 能响应 `ping` 时保留进程、连接与缓存（只失败该次调用），不能把普通调用超时退回
  无条件硬杀。

## 6. 原始验收条目（保留设计原文，供对照）

- `maafw-live run 8bitEntry --session m9a --json`：exitCode/data 与直接 `run` 同形。
- `maafw-live repl --session m9a --cmd "frame get" --json`：data 含真实 frame 结果（不再只有 name/pid）。
- `maafw-live stop --json`（无会话）：退 2 + requiresSession 提示。
- `repl` 内 `run X --option k=v`：生效（漂移修复点）。
- `repl --session m9a` 死会话自愈：kill serve pid 后下一条 `--session` 命令自动重起。
- `unit-session-named` 全过；新增 dispatchArgv / replToArgv / requiresSession 闸门单测。

> 最终行为核对以第 3–5 节为准；`stop --json`（无会话）现在返回稳定错误码 `SESSION_REQUIRED`。

## 7. 不做什么

- 不做多 daemon 路由（一会话一设备一 daemon 的模型不动）。
- 不做 REPL 与一次性的 help 统一（usage 文本已是同一份）。
- 不重写 daemon 协议主体：阶段二只给 `reco_test` 增加可选 `budgetMs`（只增不改），其余
  handlers 保持原合同；会话调度、转发与预算计算在客户端与会话 IPC 层完成。
