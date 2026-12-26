# maafw-live

给 AI agent 的 MaaFramework **实时观测与设备交互底座**：常驻 daemon 提供连续帧流、变化/稳定检测与
环形缓冲；确定性 CLI 以稳定 JSON 输出观测与交互能力，节点和识别参数靠实际运行测量。

解决 AI agent 使用 MaaFramework 的两大痛点：

- **看不到现场。** 此前没有面向模型的实时观测方案，agent 只能「截一帧、猜、再截一帧」。daemon 持续采样：帧流随时可取，画面变化/稳定有事件可订阅，历史帧有环形缓冲兜底。观测以事件与数字交付，像素默认不出 daemon——纯文本模型同样可用，要看画面时再按 seq / ROI 精确获取。
- **写不准识别。** 模板、roi、阈值、wait_freezes/delay 靠猜多半不准，而它们都能实测：识别单测与阈值扫描（`reco`）、模板裁剪（`crop`，裁后自匹配复核——判据为 best 落回裁剪处优先于得分，纯色模板的 CCOEFF_NORMED 得分是噪声）、探色（`color`）、实测节点时长与稳定时间（`timing`）；没有模板时，候选区域编号回画、选号即得坐标（`annotate`）。

CLI 面向 agent、脚本与人：命令是确定性的，输出有稳定 JSON 信封；daemon 协议与客户端不绑定任何
宿主，编辑器插件、自动化平台、CI 都能直接接。连续观测到的帧可选择性地留存为跨工作会话证据——
契约见 [`docs/keyframe-retention-contract-v0.md`](docs/keyframe-retention-contract-v0.md)。

## 三件东西

| 部分 | 位置 | 做什么 |
| --- | --- | --- |
| daemon | `src/daemon/framed.mjs` | 独立子进程，持有 Controller / Resource / Tasker、帧流与环形缓冲；说 JSON 行协议 |
| client | `@windsland52/maafw-live/client` | 可复用客户端：spawn、init 握手（拿 framesDir / daemonId / kfQuota）、应答配对、超时硬杀自愈、帧 / 事件 / 原生日志汇聚 |
| CLI | `bin/maafw-live.mjs` | 命令面：探针、设备、输入、识别、会话 |

协议的完整契约（消息形状、命令表、坐标系与稳定性约定）见 [`docs/daemon-protocol.md`](docs/daemon-protocol.md)。

## 安装

从 registry（包名 `@windsland52/maafw-live`，命令名 `maafw-live`——前者是装的那个，后者是敲的那个）：

```bash
npm install --global @windsland52/maafw-live
maafw-live version
```

本地开发（checkout 里）：

```bash
npm install
npm run build
npm link            # 之后可直接 maafw-live --help
```

需要 Node >= 22.13；`@maaxyz/maa-node` 会在安装时按平台取对应的原生包。

## 命令

| 命令 | 说明 |
| --- | --- |
| `maafw-live env` | 探测环境与能力：项目根、pipeline 目录、运行时绑定、外部工具（adb / python / git） |
| `maafw-live screencap-probe` | 截图能力探测：两次 `post_screencap` 比像素与亮度，判"后台可截"（A 路前提）——用窗口把目标完全盖住后带 `--occluded` 再测 |
| `maafw-live version` | 打印 CLI 与依赖版本 |
| `maafw-live probe` | 自检运行时：绑定版本、adb / win32 设备发现数 |
| `maafw-live device` | 列出可连接的设备（adb 设备与 win32 窗口） |
| `maafw-live connect` | 连接设备（进程态；多步操作用 repl） |
| `maafw-live disconnect` | 断开并销毁 Tasker / Resource / Controller |
| `maafw-live screencap` | 截一帧并落盘（同时进 L0 缓存，有捕获身份可升格） |
| `maafw-live frame` | 帧流状态与历史帧取用（可带 ROI，按该帧捕获时尺寸换算）；`--src full` 取控制器分辨率原图，降级为小图会明说并判 findings |
| `maafw-live wait` | 状态谓词：`stable`（画面静下来）/ `change`（画面动了）——取代调用方硬睡时钟，要先 `stream start`；**超时不是失败**，是观测结果（退出 3） |
| `maafw-live events` | 查帧流事件（stable/change/run），每条带画面锚点与 retained 状态；`--watch <ms>` 自起帧流现场采集 |
| `maafw-live run` | 运行 pipeline；项目模式合成 pipeline_override 四级链；`--timeout 0` 不自动停；退出码按任务级 `record.ok`；`--watch` 跟随日志（文件 / glob / 目录取最新一个，日更轮转不丢），`--watch-include`/`--watch-exclude` 正则筛行 |
| `maafw-live stop` | 停止运行中的任务 |
| `maafw-live click` / `swipe` / `key` / `keys` / `press` / `dbclick` / `scroll` / `move` / `text` | 经 maafw 控制器注入输入，回执附可用的动作前后截图。常驻会话内可用 `click --expect-seq N` 校验原图，或 `--expect-frame <hash>` 近似核对画面 |
| `maafw-live reco` | 识别单测（子进程隔离）：`--param`/`--param-file`/`--sweep` 阈值扫描，`--node`/`--node-file` 整节点透传（V1/V2），`--node-name` 按资源原名跑（整条资源链含 attach），`--act` 识别拿框 → 真机执行动作半；给 `--image` 即离线评估，不连设备 |
| `maafw-live roi-check` | ROI 验真：外来模板比对「本位置」与「偏移半周期」候选，分不出来时明确报 AMBIGUOUS（退出 3） |
| `maafw-live roi-compare` | 候选集合比较：外来模板在 `--rois`/`--offsets`/`--scan` 生成的一批位置假设上排序，报 bestGap 与并列带 |
| `maafw-live color` | 探色：ROI 实测均值 / HSV / 主色，选色后用 reco ColorMatch 出框 |
| `maafw-live crop` | 模板裁剪：宽松框或点 → snap 收紧 → 原图裁剪（L0 热缓存 / `--from-kf` 库内留存帧）→ 同帧自匹配逐边精修 + 跨帧验证；产出 L2 派生图与 `<out>.prov.json` 出处 |
| `maafw-live annotate` | 轻量 SoM：OCR / diff / 连通域 / 边缘密度候选区域 + 编号回画（模型选号 → ctrl 坐标）；`--from-kf` 可在关键帧库留存帧上离线跑；`--emit-crops <dir>` 每个进表候选批量出 `cand-NN.png` + `.prov.json`（出处完整、不经自匹配；选号验证走 `crop`） |
| `maafw-live calibrate` | 变化检测阈值校准：静止画面定噪声地板，推荐 blockThresh / changeGlobal |
| `maafw-live timing` | 跑任务反推 timeout / wait_freezes / delay 建议：节点时长 + 动作后画面稳定时间；`--runs n`（1-10）多次采样取 P50/P95 分布 |
| `maafw-live kf` | 关键帧：status 看 L0 缓存，promote 升格原图进本地库，list / resolve 离线解析（库帧可直接作 crop 的源） |
| `maafw-live repl` | 交互 / 管道会话：连接一次，命令复用 |
| `maafw-live skill` | 随包 agent skill：看包内副本与指纹、`--check` 比对已装副本（有漂移退出 3）、`--install` 逐字节写出 |

`env` 是前置命令：动手前先问它「现在有什么」，而不是各自写一遍环境检测。它有一条硬要求——
**自身永远不能因为环境残缺而失败**，缺依赖都是探测结果，不是错误。

它按**应用开发者视角**探测：写 Maa 应用的人不需要 clone 框架源码，所以默认结果里没有框架源码项。
只有显式给 `--checkout <MaaFramework 源码目录>`（或环境变量 `MAAFW_CHECKOUT`）时才追加一项版本
对账（native 绑定 vs checkout 里的 schema），供框架开发与静态校验使用。

## 连接：优先 `--project`

两种连法：

- `--project <dir>`（推荐）：读项目 `interface.json` 的 `controller[]` —— 控制器类型、窗口类名与标题
  正则、截图与输入方法、识别缩放（`display_short_side`）全部按项目声明来。**不猜设备**：猜错不只是连错
  窗口，还会把 roi 与模板图的坐标系一起猜错。
- `--kind win32|adb|gamepad [--target ...]`：手动指定，窗口可用标题片段或 hwnd。

连接是**进程态**的：命令退出即断开。多步操作走 `repl`（连接一次、命令复用，也能被管道驱动）：

```bash
maafw-live repl --project ./my-maa-project
maa> stream start --fps 10
maa> frame get --roi 0,0,200,120
maa> click 100 200
maa> run StartUp --timeout 60000
maa> quit

printf "probe\nquit\n" | maafw-live repl      # 脚本 / agent 用法
```

### 命名会话：`--session`

`repl` 的连接是进程态的；要让帧流、事件环、L0 缓存与在跑任务跨命令保留，用命名会话：
首次 `repl --session <name>` 起一个常驻会话，之后所有命令加 `--session <name>` 复用同一个 daemon。

```bash
# 首次：起会话（连接参数记进会话 meta，可同时给 --cmd）
maafw-live repl --session m9a --project ./my-maa-project --cmd "stream start --fps 10"

# 后续：任意一次性命令加 --session，发给同一个会话
maafw-live frame status --session m9a
maafw-live run StartUp --timeout 0 --session m9a --json

# 长 run 期间：stop 走独立控制通道；已有缓存的 frame status / frame get / 无 --watch 的 events 可并行读
maafw-live stop --session m9a
maafw-live frame get 42 --session m9a --json

# 查看 / 收掉会话
maafw-live repl --session m9a --session-status
maafw-live repl --session m9a --session-stop
```

- **首次起会话**用 `repl --session <name>`（可同时给 `--project` / `--kind` 等连接参数和 `--cmd`）；
  之后用同名 `--session` 复用连接。普通命令转发时若会话进程已退出，会按记录的连接参数重启。
- **复用项目**时，`run` 不带连接参数和 `--resource-dir` 即可使用当前项目，无需重连或重跑 pretask。
  断开或切换连接后旧计划失效。改了 interface.json 或它 import 的文件，下次 `run` 自动用新内容；控制器声明要重新
  `connect --project` 才换新。转发命令默认沿用会话启动目录，显式 `--cwd` 只影响本次调用。
- **保护点击**时，先在当前连接中用 `frame get` 查看画面，再用
  `maafw-live click 100 200 --expect-seq 42 --session m9a` 核对所见帧。
  点击前会重新截图，要求与第 42 帧的原图尺寸和 RGB 像素一致。原图被淘汰、截图失败或不匹配都拒绝点击。
  `--expect-frame` 接受 `frame get` 的 64 位二进制 `frameHash`，它只反映分块明暗，可能漏掉细微变化。
  重连或重启后请重新取帧，帧号只在所属 daemon 内有意义。
- **会话断线**且未收到完整回执时，`SESSION_IO` 表示结果未知。请先查询任务状态，避免重复提交。
  `--session-stop` 优先请求正常退出。无法确认进程归属时返回 `SESSION_STOP_FAILED` 并保留记录。
- **长任务期间**：`stop` 不排在 run 回执后面，而是走独立控制通道直达 daemon；不带连接参数的
  `frame status` / `frame get`（已有缓存）/ 无 `--watch` 的 `events` 可并行读缓存，不触发新的
  连接、截图或起流。第二个 `run` / 输入命令忙时会得到 `SESSION_BUSY`，不会排队到任务结束才执行。
- **混版**：会话由旧版 CLI 起、当前 CLI 已升级时，human 提示保留；`--json` 信封的 `warnings`
  追加 `session-version-mismatch:` 前缀的稳定告警，原有业务 warnings 不被覆盖。
- **可解析**：`--json` 输出仍是标准信封（`exitCode` / `data` / `warnings` / `error`），
  `repl --session --cmd ... --json` 的 `data.results[]` 逐条带结构化结果，不是只有 `{name,pid}`。

工作台接入（常驻会话 → 预览 → 固定具体 seq → 留存 → 离线裁剪）的验收动线与边界见
[`docs/workbench-integration.md`](docs/workbench-integration.md)。

## 坐标系（最容易出错的一条）

识别与输入共用**控制器分辨率空间**：默认按项目的 `display_short_side` 缩放（缺省短边 720）。
`roi`、模板图与 `click` 坐标都在这一空间。只有显式传 `--short-side` / `--long-side` / `--raw`
才会改变它——那意味着项目里所有 roi 与模板都要按新尺寸重算。

## 从留存帧裁模板（不需要设备）

观测到不可复现状态时**当场升格**——L0 热缓存会淘汰，攒到最后就没有像素了（契约 §3）：

```bash
maafw-live repl --project ./my-maa-project
maa> stream start --fps 10
maa> kf promote latest --note "活动弹窗"
```

事后（可以换一天、设备早已不在那个画面、甚至**根本没连设备**）再从库帧裁模板：

```bash
maafw-live crop --from-kf kf:<库UUID>:0142 --roi 640,300,220,80 \
  --project ./my-maa-project --out assets/tpl_popup.png
# → assets/tpl_popup.png            L2 派生图（提交进仓库的那个）
# → assets/tpl_popup.png.prov.json  出处：来源帧身份 + 裁剪变换 + 自匹配结论
```

几条边界，都是有意为之：

- 库帧是 **L0 原图本体**（契约 §2）：控制器分辨率、捕获时刻的整帧，与当时在 `repl` 里看到的是同一份字节。
- 裁剪前校 **sha256 与像素尺寸**：解析之后被替换的字节、库记录与文件不同源的条目，一律拒绝，不拿"另一个字节"当依据。
- **模板空间 = 该帧捕获时尺寸**。它不等于"当前控制器尺寸"——改过 `shortSide` / 换过设备时会警告（契约 §5）。
- **跨帧验证缺省关**：留存帧对应的状态通常已不在画面上，拿当前帧比只会得到假警告；状态可复现时给 `--cross` 才做。
- 裁剪**只读**库帧：L2 与出处落在 `--out` 指定处，L0 与库目录不被改动。

## 复用 daemon

```js
import { spawnDaemon } from "@windsland52/maafw-live/client"

const c = spawnDaemon({ runDir: "/tmp/maa-run" })
try {
  await c.call("connect", { kind: "win32", target: "记事本" })
  await c.call("stream_start", { fps: 10 })
  c.subscribe("event", (ev) => console.log(ev))
  const shot = await c.call("frame_get", { roi: [0, 0, 200, 120] })
  console.log(shot.path)
} finally {
  c.close()
}
```

一个 daemon 子进程 = 一个设备会话。**像素默认不出 daemon**：先拿帧元数据，需要画面时再按 seq / ROI
精确取——这是为了让模型上下文不被像素挤爆。

## 全局约定

### JSON 信封

`--json` 时 stdout 只输出信封，可被管道直接解析：

```jsonc
{
  "schemaVersion": 1,
  "command": "env",
  "ok": true,
  "exitCode": 0,
  "root": "/path/to/project",
  "written": [], "removed": [], "skipped": [], "pending": [],
  "suggestedCommands": [], "warnings": [],
  "data": { },
  "error": null
}
```

**信封字段只增不改。** 消费方按字段名读取，改名等于静默破坏所有调用方。

### 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 正常完成，未发现问题（run 的任务级 `record.ok=true`） |
| 1 | 命令自身失败（未预期异常、IO 错误、控制器输入失败 `INPUT_FAILED`）；**run 的任务失败**（`record.ok=false`，含超时被停止） |
| 2 | 参数 / 用法错误 |
| 3 | 点击校验未通过（`EXPECT_FAILED`，未发送输入）、run 的**调用级**失败（未连接 / 资源缺失 / 已有任务在跑）、reco 识别未命中（含 `--act` 单测失败；`--sweep` / 多例里**任一例**未中就退 3，所以阈值扫描通常几乎必然 3）、`reco --seq` 的原图已淘汰且缓冲帧已缩小、crop / color / annotate / calibrate 的失败或警告、kf manifest / promote 失败、device 未发现设备、frame 取不到帧（帧流未开 / 环形缓冲为空）与**带 `roi` 时帧降级为小图**（`--src auto/full` 下 L0 已淘汰；显式 `--src ring` 与不带 `roi` 的整帧小图都是预期行为，不算）、wait **超时未成立**（"没等到"是观测结果，不是命令失败）、timing 采样未跑起来（资源缺失 / 任务没跑起来 / `--runs` 次全未成功）、`version --check` 查到新版、`skill --check` 检出已装副本漂移 |
| 4 | 前置环境缺失 |

关键是 **1 与 3 的区分**：1 是「没跑成」（含任务失败），3 是「跑成了但有问题」。任务级结果看
JSON 信封的 `data.record.ok`，不是外层 `ok`——外层只代表调用完成。

### 全局选项

`--json` / `--yes` / `--no-interactive` / `--no-color` / `--cwd <dir>` / `-h` / `-V`。`--no-color` 是自动化
场景的硬要求：ANSI 转义会混进 JSON（非 TTY 下自动无色）。`--no-interactive` 与 `--yes` 当前无门控——
本工具没有交互式提问与确认步骤，照传即可，防后续版本引入交互提问挂住自动化调用。

`--dry-run` / 全局 `--limit <n>` 未实现：传了直接退 2（`FLAG_NOT_IMPLEMENTED`）——
"接受但不生效"会让 agent 以为在试跑、其实已经落盘。`events` 有自己的 `--limit`（命令私有，生效）；
`--verbose` 已接 `describeSession` 的 `note:` 建议行门控（默认压制，传了才打出建议性说明）。

## 代码结构

```
src/
  index.ts            入口：解析 → 分发 → 输出。领域逻辑一律不许进来
  protocol.ts         信封 / 命令契约 / 退出码
  flags.ts            全局选项与默认值
  exec.ts             外部命令执行（永不抛异常）
  usage.ts            帮助文本
  pkg.ts              读取自身包信息
  daemon/
    framed.mjs        设备 daemon（独立子进程；逐字节发布，不经打包器）
    reco_child.mjs    识别单测的一次性子进程（崩溃隔离）
  client/daemon.ts    可复用的 daemon 客户端
  runtime/
    actions.ts        动作层：把 daemon 命令包成有类型 / 超时 / 默认值的函数
    session.ts        一次性命令如何先连接再干活
  interface/          interface.json（ProjectInterface v2）的窄解析：控制器规划与资源路径
  commands/           命令面（index 是注册表；env / runtime / input / reco / repl / version）
bin/maafw-live.mjs     启动器（未构建时给人话提示，而不是堆栈）
docs/                 协议与留存契约
scripts/              回归与构建辅助
```

**加一个新命令**：在 `src/commands/` 写一个导出 `Command` 的文件，在 `commands/index.ts` 注册。
选项解析、cwd 校验、错误兜底、JSON 输出都由入口统一处理。注册表只放能跑通的命令，未实现的能力
不挂空壳也不进 help——挂空壳会让失败原因从「没这个命令」变成「没实现」，help 描述未来就会过期。

## 回归

```bash
npm test           # unit-* 单测：解析/合成/帧流/L0 淘汰/snap/SoM/interface override 链/库配额（纯 headless）
npm run test:all   # unit + device + contract 三组全跑（CI 用这个）
npm run test:device   # device-*：起真 daemon 连真控制器（内部 t.skip 自守卫，环境不符跳过）
npm run test:contract # contract-*：设计态契约的可执行验收（自带参考实现，落地后改测真身）
npm run verify     # 装配级回归：全部通过真实子进程断言外部契约
node scripts/accept-kf-offline.mjs      # 契约验收（离线）：库读侧——同 ID 跨库、manifest 各类坏法、半写
node scripts/accept-emulator.mjs --target 127.0.0.1:16384   # 契约验收（需模拟器在线）：改分辨率旧帧 ROI、升格路径、磁盘失败注入
```

断言的是**外部契约**（stdout / stderr / 退出码），不是内部函数——消费方看到的正是前者，内部重构不该
影响它。最要紧的两条：信封字段集与文档逐字一致；`--json` 时 stdout 必须是纯 JSON。单测与验收脚本
补的是另一层：信封级回归测不到的数值行为与契约语义（验收记录见
[`docs/keyframe-retention-contract-v0.md`](docs/keyframe-retention-contract-v0.md) §9）。

## 依赖

| 依赖 | 用途 |
| --- | --- |
| `@maaxyz/maa-node` | 官方 Node 绑定（6.1.0-rc.1）：设备连接、截图、识别、输入。原生能力全走它，不走旁路 |

interface.json 的解析与控制器规划内建在 `src/interface/`（无外部依赖）。

## 路线图

已落地的大件：**关键帧留存与引用**（L0 原图缓存
滚动区 + 锚区、输入 / run 边界帧、升格与本地关键帧库、离线帧解析、**从库帧裁出带出处的 L2 派生图**——
离线可用、不需要设备；契约与验收用例在
[`docs/keyframe-retention-contract-v0.md`](docs/keyframe-retention-contract-v0.md)）、PI v2 解析补齐
（import 合并、pipeline_override 四级链、preset 默认值）、**agent 完整桥接**（run 时 spawn agent
子进程并经 `maa.Client` 接入；注意 agent 侧 maa 库须同为 MaaFW 6.x（MaaAgent 协议 v9，5.x 会被握手拒绝））、
变化检测双阈值（分块亮度差 + 事件携带变化区域 bbox、阈值校准命令）、输入原语补齐、探色、
节点级单测（reco `--act`）、模板裁剪（crop，位置优先判据 + 跨帧验证）、轻量 SoM（annotate）与
timing 反推（节点时长 + 动作后稳定时间 → delay/timeout 建议，`--runs n` 取分布：P95 × 余量，失败 run 不计入建议）。

**在设计中（未实现）：示范轨迹（demo-trace）**——把一次示范（人做的 / 旧脚本跑的 / 框架跑的）变成
「操作前帧 + 手势 + 落点帧 + 屏判别式 + 派生识别条件」的有序轨迹，供 agent 翻译成计划与脚本，
不再靠猜坐标。契约 [`docs/demo-trace-contract-v0.md`](docs/demo-trace-contract-v0.md)（含**反定位**：
五条同时成立才有意义），离线夹具 [`test/contract-demo-trace.mjs`](test/contract-demo-trace.mjs)。采集三路按
**C（框架自报动作：旧脚本迁移 / 回归基线）→ A（自绘点击面，需截图支持后台）→ B（前台限制下的
外部观测：`adb getevent` 优先，win32 需原生）**推进——前台限制的代价是 UI 从"实时"降级为"事后"。

不在本包范围（各有归属）：

| 域 | 归属 |
| --- | --- |
| 静态知识（validate / graph / lookup / project） | MaaLLMWiki 技能 |
| pipeline 改写（node / migrate / interface） | maafw-pipeline 技能 + agent 对文件的直接编辑 |
| 模板资产（template audit / crop） | pipeline 编写动线；裁剪派生物（L2）在留存契约内 |
| 日志与诊断证据（log / evidence） | MaaEvidenceKit + maa-evidence 技能 |

## Agent Skill（随包发布）

给 agent 用的使用动线在本仓 `skills/`：**纪律、判据与反模式**（怎么观测、怎么实测识别、怎么裁模板、
怎么在状态消失前留档），字段与协议仍以 `docs/` 为唯一出处——skill 不复述协议，避免出现第二份。

```bash
npx skills add https://github.com/Windsland52/maafw-live --skill maafw-live --global
```

- [`skills/maafw-live/SKILL.md`](skills/maafw-live/SKILL.md)：硬护栏、四条动线、判定与退出码、反模式。
- [`skills/maafw-live/references/workflows.md`](skills/maafw-live/references/workflows.md)：命令级选择与实测经验值。
- [`skills/maafw-live/references/pitfalls.md`](skills/maafw-live/references/pitfalls.md)：真实教训（判定、会话、坐标、原生坑）。
- [`skills/maafw-live/references/examples.md`](skills/maafw-live/references/examples.md)：真机样例（一次性状态留档 → 离线裁模板；分辨率空间守卫）。
