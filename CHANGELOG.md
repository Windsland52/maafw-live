# Changelog

maafw-live 的重要更改记录。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.5.0] - 2026-12-26

### 新增

- **agent 子进程输出落盘**：每个 agent 的 stdout / stderr 写入 `<runDir>/runs/agent-<时间>-<序号>-<identifier>.log`
  （权限 0600），桥接回执的 `record.agent.logs` 列出日志路径，启动失败错误里也带路径；清理时先收齐子进程
  输出再关日志，最多各等 200ms / 2s。未传 runDir 时不写日志，写入失败不影响 agent 桥接。
- **会话运行期停止与观测**：命名会话的 `SessionServer` 改为每条请求独立 socket / 请求 id / 输出缓冲 /
  完成状态，按解析后的命令与参数分 `exclusive` / `control` / `observe`。长 run 未结束时 `stop`
  走独立控制通道直达 daemon 的 `run_stop`；`frame status`、已有缓存的 `frame get`、无 `--watch` 的
  `events` 可并行读缓存，不隐式 `connect` / `screencap` / `stream_start`；第二个 `run` 或输入命令
  立即回 `SESSION_BUSY`，不再排队到前一条结束才迟到执行。旧 line 异步尾巴仍归会话级 `unclaimed`，
  只随下一条 line / exclusive 回执出现，不串进 control / observe 回执。新增
  `test/unit-session-control.mjs` 与可控桩。
- **工作台接入验收**：新增 `scripts/accept-workbench.mjs` 与 `docs/workbench-integration.md`：
  常驻会话 → 预览 → 固定具体 seq → `frame get --src full` + `kf promote` 同一捕获 → 断开会话 →
  离线 `kf resolve` + `crop --from-kf`；覆盖源帧已淘汰、仅有 L1、帧尺寸变化与解析后源文件被替换
  （真机重连改尺寸沿用 `accept-emulator` R1），并验证长任务期间缓存观测与停止通道。脚本显式接收
  设备 / 项目参数，不默认猜地址，只清理自建会话、文件与临时库。

### 变更

- **运行时升级到 MaaFramework 6.1 RC1（`@maaxyz/maa-node` 6.1.0-rc.1）**：按 6.x 的通知与停止语义适配——
  节点记录只认 `Node.{PipelineNode,RecognitionNode,ActionNode}.*` 生命周期，`Node.NextList.*` 新增的
  `node_id` 不再被误当节点、候选只在 `Starting` 收一次；外部停止的节点记 `cancelled`，不再残留 `running`。
  agent 子进程环境变量补 `PI_USER_DATA_DIR`（`~/.maafw-live` 的绝对路径），`PI_INTERFACE_VERSION`
  升到 `v2.11.0`；hotkey 模板同时接受 PI v2.12.1 的 `{名称}.primary` 写法（旧 `{名称.primary}`
  兼容），单键引用缺失的修饰键改为整条覆盖放弃并告警，不再补 0。**兼容性**：MaaAgent 握手协议为 v9，
  agent 子进程须使用 MaaFramework 6.x（5.x agent 握手被拒并报 `AGENT_VERSION_MISMATCH`）；
  项目 pin 仍是 5.x 时 `env` 会如实告警。
- **会话停止覆盖 host 准备与 daemon 执行**：`run` 准备阶段的 `stop` 按本次 `runId` 生效，成功回复后不再
  `post_task`（回执 `stopped:true`）。命名会话的独占请求进入时分配 host 取消身份，`stop` 同时覆盖
  host 的 `ensureSession`（连接 / 项目扫描 / pretask）与 daemon 执行：连接返回后同一条 `run` 不再提交；
  不靠杀掉设备连接实现取消。回执带 `stopReason`（`timeout` / `run_stop`），结论词「超时截断」只认任务时限自停，
  不把准备期手动停止因 `durationMs ≥ timeoutMs` 误报成超时。host 未提交 daemon 的回执 `framesCaptured` 为 `null`。
  交互式 `repl --session` 的 line `run` 立即回「已提交」，但独占槽持有到 `act.run` 结束，期间 `click` 等得
  `SESSION_BUSY`；`stop` / `quit` / `exit` / 缓存观测仍可并行。单测入口、CLI 装配回归与 `accept-workbench`
  把 `MAAFW_LIVE_RUNS_DIR` / `MAAFW_LIVE_RUN_DIR` 指进临时目录，不修剪用户 `~/.maafw-live/runs`（已有回执不事后删除）。
  reco 先定本层调用等待再扣 20s 准备/收尾（父层剩余 100s、30 例 → 等待 100s / 子预算 80s）；调用等待短于 20s
  （含显式较短超时）时子预算为 0，拒绝启动子进程。启动子进程时再扣已耗时且不设 1s 地板。准备阶段 stop 发生在 `setupAgents` 之后时先收 agent 子进程，再销毁尚未 adopt 的 Resource。
  离线关键帧读侧（`kf resolve` / `crop --from-kf` 等）的缺省库根跟随 `MAAFW_LIVE_RUN_DIR`，与 daemon 写入侧同一 `frames/`。
- **select / switch 没有取值也没有 `default_case` 时取第一个 case**，checkbox 按空选，与图形客户端一致。此前整层跳过、落回
  资源原值，行为可能与默认相反。`run` / `timing` 的 `--option` 写错选项名、字段名或取值时，在 pretask 与连接之前退 2
  （`OPTION_INVALID`，列出可选项）。checkbox 多选按声明顺序合并（协议要求），此前按勾选先后，结果会随顺序变。input 的空字符串默认值不再被当成没有默认值而连累整条模板。
- **调用预算与超时语义**：任务时限与调用等待时限分开命名——`run --timeout` 原值只决定 daemon 何时
  `post_stop`（`0` = 不自动停）；客户端等待按任务时限 + 准备 / 收尾余量计算，`run --timeout 0` 的
  24h 是**等待上限**，不是任务停止时间。`run --session` 转发不再被固定 600s 提前截断，首次启动 /
  死会话重起另加 180s 启动预算。`reco_test` 新增 `budgetMs?`（父层扣余量后的子进程预算，daemon 取自身
  `recoChildBudget` 与它的较小值，非法值直接拒绝），reco 子进程预算按用例数在 90s–120s 之间并受
  父层剩余约束；超时后不重放动作、不重跑任务，保留 `stop` / `frame status` / `events` 查询路径。
  `DaemonCallError` 新增稳定错误码 `CALL_TIMEOUT_ALIVE` / `CALL_TIMEOUT_RESTARTED` / `DAEMON_EXIT` /
  `SEND_FAILED`，会话侧新增 `SESSION_TIMEOUT` / `SESSION_BUSY`；调用超时后先做 3s `ping` 探活，
  有应答只失败该次调用，无应答才硬杀重启。
- **命令行参数写错一律退 2**：多余的位置参数、非数字的数值参数、空字符串不再被忽略或换成默认值与 0 后照样发到设备。
  `scroll 0 -120` 这类负数参数可以直接写，不用加 `--`。
  `--cmd` 里的 `screencap a.png` / `events 5` / `device adb` / `wait stable` 此前会丢参数或报错，现在与 REPL 一致；
  `frame --out f.png` 会真的取帧。
- **混版会话告警进入 JSON**：会话创建版本与当前 CLI 不一致时，human 提示保留，并在
  `CommandResult.warnings` 首位追加 `session-version-mismatch:` 前缀的稳定告警；不覆盖业务结果
  自身的 warnings，不改变 `data` / `exitCode` / `error`；旧 meta 缺少 `cliVersion` 时不虚构不一致。
  `repl --session --cmd --json` 的顶层 `warnings` 同样带出。新增 `test/unit-session-warnings.mjs`
  覆盖同版 / 混版 / 缺 `cliVersion` / 原有业务 warnings 四类。

### 修复

- 命名会话里改了 interface.json 或它 import 的文件后，`run` 自动用新内容，不重连、不重跑 pretask；主文件读不了时报错，import
  文件解析失败时告警。控制器声明变了会提示，重新连接前仍按连接时的声明装配任务。
- `click --expect-seq` 比较同一连接的历史原图和动作前新截图。截图失败、原图缺失或画面变化时拒绝点击。
  交互式 `click` 与 CLI 共用参数校验。控制器执行失败时返回 `INPUT_FAILED` 和失败步骤。
- **截图失败不再返回旧图**：绑定在失败时仍给出缓存的上一张，`screencap`、帧流、`calibrate` 与探测此前把它当成新帧。
  现在一律报错，`stream_status` 增加 `failStreak` / `lastError`。会话里 `crop` / `color` / `annotate` 截帧失败时不再改用
  上一张旧图，`screencap` 不再把没写出的文件记进 `written`，`events --watch` 不再把截图失败说成画面没有变化。
- **`wait stable` 只认命令开始后的新帧**，至少等满 `quiet`；帧流没在跑时 `wait` 直接报错。此前画面刚开始动、甚至没开流也
  立即成立。局部动画不再让帧流降到 1 秒一帧；截图途中 `stream stop` 再 `start` 不再并跑多条帧流。
- **设备断开或卡死时说清楚**：截图、点击一直不返回时，超时提示改为先查设备再重连，不再说「会话无需重连」；`wait` 等待期间一张
  新画面都没来时如实说明，不再说成画面没动、建议加大时限。
- 失败时附的原生日志不再被 MuMu 的触点坐标占满（一次滑动上百行）；`logs <n>` 按行数取，此前按输出块取。
- 关键帧按捕获时的连接归档。重复升格时校验磁盘文件的 SHA-256。不同 daemon 的动作截图使用独立文件名。
- **`reco --seq` 优先用该帧的控制器分辨率原图**，`roi` 与命中框都是控制器坐标。原图淘汰后使用环形缓冲，
  仅在缓冲帧缩小时提示比例变化并退出 3。此前固定用 480 宽的小图，本来满分的模板会未命中。
- 滚出环形缓冲但原图仍在的帧可以用 `frame get <seq>` 取到；会话里 `crop` 不带 `--seq` 用最新一帧，不再误用更早的锚点帧。
  交互式 `events` 改为现查，不再把已淘汰的画面标成可取。
- L0 锚区：一段连续动画最多占两个位置（开头一帧和最新一帧），满了先淘汰画面变化 / 稳定帧，动作、run 与节点帧留到最后。
- 命名会话中的 `run` 复用当前项目。转发命令支持调用方的 `--cwd`。任务异常时关闭日志跟随。
  `repl --cmd "connect adb <地址>"` 将指定地址传递给控制器。
- **agent 连不上时不提交任务**：`run` 返回 `AGENT_CONNECT` / `AGENT_VERSION_MISMATCH`（写明两边版本），连上后到提交前退出的也算；
  此前的 pretask 与设备连接照常。`--allow-no-agent` 保留照跑的旧行为（`timing`、REPL 同）。可执行文件不存在不再导致 daemon 退出；
  多个 agent 有一个失败时已启动的一并收掉；interface 里固定的 `identifier` 会传给 daemon。握手限 60 秒（此前因类型写错从未生效），
  `stop` 可以打断；连上后不限制自定义动作的时长。
- **资源加载失败有原因**：`run` 返回 `RESOURCE_LOAD` 并指出第几段，绑定支持时还给出文件、节点与字段；`reco` 同。
- **任务在跑时 `disconnect` 不再卡死后台**：先等任务真正停下再拆；此前流水线还在转时会和通知回调互相等，只能强杀。
- **停止后等动作收尾**：最多 10 秒，超过则 `record.stillRunning`。任务真正结束前，新的 `run`、输入、`connect` 与 `reco --act`
  返回 `RUN_BUSY`，不和旧动作抢设备。任务自己停的记 `stopReason:"cancelled"`，不误报成超时。
- `timing` 与 `run` 共用同一份项目装配：任务不支持当前控制器时拒绝，装配告警进 `warnings`。
- IPC 提前断开时立即报告结果未知。关闭会话先请求退出，强制回收前核对进程身份，失败时保留记录。
- 带 agent 的任务后重新 `connect` 会先停流并报告 `streamStopped`，再收 agent、销毁旧控制器，避免下次运行或断开时崩溃。

## [0.4.0] - 2026-11-14

### 新增

- **`roi-check`：ROI 验真**——用外来模板比对「本位置」与「偏移半周期」两套候选，分不出来时明确报
  `AMBIGUOUS`（退出 3）。判据是外来目标而不是自匹配；`--pitch` 是案例专用的候选生成器（单一周期、
  y 不偏移）。
- **`roi-compare`：候选集合比较**——外来模板在 `--rois`（显式全套）/ `--offsets`（相对 --roi 平移）/
  `--scan`（发现模式）生成的一批位置假设上排序，报 `bestGap` 与 `withinGap` 并列带；三态结论
  （唯一最优且过门槛 → 0 / 歧义·未命中·有候选无法评估 → 3 / 参数错 → 2）。
- **`run` 的 `record.nodes[]` 透出识别框/动作框 + 按节点留帧**：新增 `reco`（`{name,algorithm,hit,box,score?}`）与
  `action`（`{name,action,success,box}`），取自框架 `reco_details`/`action_details`——以前只有"哪个节点
  跑过"，不知道"这一步看的是哪个元素/点的是哪"（示范轨迹前置缺口）。`hit:false` 也如实带出（miss 是
  结论性证据）；只增不改，消费方按"有才读"处理。**按节点留帧**：节点结束时读 `cached_image` 入锚区
  （`frameSeq` 记进节点），画面与上一张已留帧相同（blockHash 去重）就跳过——以前每节点无条件留一帧，
  同屏循环跑会白占锚区与字节。**`baseline`/`space` 落账**：`record.baseline` = 控制器交付帧短边、
  `record.space` = `{w,h}`——trace 契约要求的元信息（跨项目迁移按它拒"坐标不在同一空间"的记录）。
- **controller 对齐 maa-support-extension + MXU**（第二轮，`src/daemon/framed.mjs` + `src/interface/{load,plan}.ts`）：
  - PlayCover 缺省对齐：不给 target 时按 `localhost:1717` / `maa.playcover` 构造（maa-support
    `buildControllerRuntime` 同款硬编码缺省），`TARGET_REQUIRED` 移出 playcover。
  - `display_expand` 接线：`screenshot_target_expand` setter 已生效；display_* 互斥校验按
    MXU `DisplayOptions.validate`（raw/expand/long/short 只许一个），多给直接拒。
  - Linux 声明式 config：interface.json `linux{screencap,input,pipewire_source,use_win32_vk_code}`
    + 用户字段按 maa-support / MXU `build_linux_controller_config` 规则组 JSON（方法名转数值、
    缺省 Wlr/Wlr、Wlr 必填 `wlr_socket_path`、`pipewire_source:Portal` 明确拒绝——portal
    helper 未接）；`--target <JSON>` 原路保留。
  - adb `agent` 可选第 6 参透传（maa-node 5.14.2 签名；MXU 传 MaaAgentBinary 路径）。
  - `DS4` 别名与 MXU 一致（`DualShock4`）；gamepad 空 hwnd 超出两家实现（它们都要求 hwnd），
    保留为更宽松的规范语义（原生 `GamepadController` 接受 null）。
- **controller 对齐 maafw**（`src/daemon/framed.mjs` + `src/interface/{load,plan}.ts`）：
  - 修 macOS `input_method`：此前误用 `MacOSScreencapMethod` 表 + `keyboard` 参数，改为
    `MacOSInputMethod` + `input`（缺省 `GlobalEvent(1)`）；接 `interface.json` 的 `macos.{screencap,input}`。
  - 修 adb 方法掩码：`caps`/`inputs` 是 `Uint64` 字符串，数组兜底 `[1,2]` 换成
    `AdbScreencapMethod.Default`/`AdbInputMethod.Default`。
  - gamepad 可不配图：不给 target 且无可选窗口时 `GamepadController(hwnd:null)` 仅输入（规范允许）；
    `gamepad_type:"DS4"` 映射 `DualShock4`。
  - PlayCover `uuid` 语义更正为 Bundle Identifier（如 `com.playgame.app`），提示同步。
  - interface 解析新增 `macos.{title_regex,screencap,input}`；`title_regex` 交给 daemon 侧
    `MacOSController.find()` 正则选窗（macos 仍要 `target` 或 `title_regex` 二选一）。
- **`screencap-probe`：截图能力探测（A 路前提）**——两次 `post_screencap` 间隔比 `blockHash` 与亮度，
  输出 `verdict`：`changing`（像素在变；带 `--occluded` 声明窗口被完全盖住时即"后台可截"）、`static`（静止：
  目标停渲染或恰好没动）、`black`（近全黑：截图方法不兼容，换 `win32.screencap`）、`error`（抛错/空）。
  契约 §3 要求"判定由工具输出"，不是让人读 `constant.d.ts` 的截图方法表推断；探针不验"是否真的遮挡"，
  `--occluded` 如实回传用户声明（默认 `null`）。
- **`click --expect-seq`/`--expect-frame` 帧身份守卫**："我是在看到 seq=N 那帧之后决定要点的"——抓完
  before 帧、派发输入前核对**当前帧**与期望身份，不符就**不发输入**（FINDINGS 退出，`code:'EXPECT_FAILED'`）。
  `expectSeq` 核帧号（单调计数器、同 seq 必同像素）、`expectFrame` 核 64bit `blockHash` 串（跨 seq 也能核——
  同一画面重现时 seq 变了但像素没变）。`frame get` 回执新增 `frameHash` 供取期望 hash。
- **`events`：查帧流事件（stable/change/run）**——每条带画面锚点与 `retained` 状态（`l0` 可
  `frame get`/`kf promote`，`gone` 已滚出）；`--watch <ms>` 自起帧流现场采集（一次性 CLI 里事件环
  不跨进程存活，这是拿到事件的可靠方式）。
- **`reco --node-file` / `--param-file`（`-` = stdin，按 JSONC 读）**：整节点 JSON 以前只能走 argv，
  Windows 上 `bash → cmd.exe`(npm shim) → node 会把 `^` 当转义符吃掉（`expected: "^解锁"` 到进程时
  已变成 `"解锁"`，三种正则给出相同结果，一度被误判成"工具不应用 `expected` 过滤"）。文件通道绕开的
  是**参数被 shell 改写**，不是 JSON 解析。`--node-file` 指向节点表会失败并提示改用 `--node-name`。
- **`reco --node-name`：按资源里的原名跑，整条资源链都加载**——`resource.path[]` 按声明顺序叠加，
  末尾追加当前控制器的 `attach_resource_path`。以前 `reco` 只加载单个 bundle，overlay 段的节点改写、
  只存在于 overlay 的模板、被 `And`/`Or` 按名引用的子节点全会缺，验的不是项目里那个节点。回执带
  `nodeDump`（只给人看、不注入识别）、`resource` 链与 `layer: resource`；Custom / agent 节点直接报
  `RECO_CUSTOM_NODE`（不桥接），不当成 miss。项目模式的资源链也一并进回执。
- **miss 原因与计数**：回执新增 `missReason` / `missReasons` / `rawCount` / `filteredCount`（逐例与
  回执级）。按算法分口径：OCR 是"roi 内无文字" / "expected 无匹配"，模板匹配是"低于阈值" /
  "模板与画面不匹配"——不再一律指向"模板读不到"。**OCR 的空结果还会先查模型**：链上没有
  `model/ocr` 的 `det.onnx` + `rec.onnx` + `keys.txt` 时，原因是"OCR 模型不在资源链里"——模型缺失时
  框架不报错、只回空结果，以前会被报成"roi 里没有字"，让人去改 roi。模型文件**损坏**则是另一条：
  子进程捕获异常、回执 `detail: null`，原因写成"识别调用报错：<原生消息>"，不冒充未命中。
- **`env` 报的是正在运行的那份 maa-node**：以前按 cwd 的 `node_modules` 优先解析，全局安装时实际
  加载的却是包自带那份。现在并列 `maa-node(cwd)`，并与项目 pin（`package.json` / `requirements.txt`；
  `uv.lock` 仅辅证）对账给 warning。

### 变更

- **`reco --image` 不连设备**：给了静态图就是离线评估。旧行为 `--project --image` 会 `ensureSession`
  连一次设备，而同一份回执又把它标成"离线评估"——工具自身的口径分叉。REPL 里已有会话照旧复用。
- **`--param` / `--param-file` / `--sweep` 只作用于 `--type` 路径**：与 `--node` / `--node-file` /
  `--node-name` 同给时报参数错误（旧行为是静默忽略，回执看不出用了哪套）；节点来源三者互斥。
- `repl` 的 `reco` 与一次性命令同源：资源取整条链、补 `--node-file` / `--node-name` / `--param-file`，
  miss 原因与计数在本地派生（daemon 只回原始 `detail`，之前那条 `missReason` 是读不到的字段）；
  `-`（stdin）在 REPL 里直接拒绝——REPL 的 stdin 是命令流。管道驱动 REPL 也能绕开 `^` 被 shell 吃掉。
  类型是位置参数：选项 / k=v 打头时回缺省 `TemplateMatch`（`reco --param-file p.json` 不会被当成类型）。
- **`reco` 的退出码对齐文档契约**：未命中 / 识别调用报错 → `FINDINGS(3)`，全部命中才是 0
  （README 码表与 `protocol.ts` 的 FINDINGS 注释一直这么写，实现此前钉的是 0）。**这是调用方可见的
  行为变更**：只看退出码的脚本会开始看到 3；`--act` 失败、`RECO_CUSTOM_NODE`、`RECO_NODE_MISSING` 仍是 3。
  多例（`--sweep` / 候选批量）按"**任一例**未中"判——阈值扫描几乎必然有未中例，所以 sweep 通常退 3，
  这是有意的：扫描结果本来就该被当"有发现"读。
- `--node-name` 拼错时给**近邻节点名建议**（按资源 `node_list` 的编辑距离），不再只有一句"资源里没有"。
- `env` 的 pin 对账认 Python 绑定的真实写法：`requirements.txt` 里的 `MaaFW` / `maafw`，以及 PEP 440
  预发布版本（`5.15.0b1` / `5.15.0rc1`）——CLI 5.14.2 与项目 `5.15.0b1` 这类差异现在会报警。
- 新增 `npm run accept:reco-node`：离线、真 daemon，钉住 overlay 同名节点覆盖、`attach_resource_path`
  进链、`--node-name` 按原名跑、Custom 与查无节点两种失败、近邻节点名、OCR 模型缺失、`nodeDump`
  落文件再 `--node-file` 与 `--node-name` 的 hit/box 等价、And 内嵌 Custom；已接进 CI 与发版门禁。

### 修复

- **`crop` 的资源链加载失败不再被说成"低纹理/不独特"**：`reco` 把资源链报成 `RESOURCE_LOAD` 之后，
  自匹配拿到的是 `ok:false` 而不是空结果，旧判据只认空结果，于是又退回"模板不独特"这个错方向
  （处置相反：去修资源 vs 去换框）。现在两条都算"自匹配没跑起来"，警告里带上具体原因
  ——库帧裁剪在空资源包上会直说"资源链加载不出来——…"。
- **`connect` 不再把连接失败当成功**：5.14.2 的 `post_connection().wait()` 在连接失败时照常 resolve
  （status=4000、不抛异常），原实现不查 status 就写 `S.ctrl` / `S.session` 并回 `ok:true`，CLI 摘要
  还显示"已连接"、下一条命令踩半残控制器。现在失败即销毁控制器、清会话并回 `ok:false`（连接成功
  之后才登记会话状态）；新增裸协议单测钉住回执与"不留会话"。
- **REPL `run` 与一次性 `run --project` 走同一条装配链**：REPL 以前只吃 `--override`，同项目同入口的
  option / default_case 在会话里静默不生效（REPL 没有 `--preset` 入口）。现在 `connect project` 之后 `run`
  调同一个 `prepareProjectRun`：入口解析、task 适用性、四级 pipeline_override、pretask/agent 提示与
  `--preset` 全部与 CLI 一致，提交前打印生效的 `override:` 行。新增装配层单测与 REPL/CLI 双端回执对照。
- **REPL `run --resource-dir` 仍解析 interface 任务名**：收口时入口解析被短路进了项目分支，
  `connect project` 后显式覆盖资源目录会把中文 task 名原样发给 daemon（`task not exist`）。
  现在 `--resource-dir` 只换资源来源，入口解析仍按 `state.plan`；顺带 REPL `--timeout` 非数字
  也像 CLI 一样直接报用法，不再把 NaN 往下传。新增 `--resource-dir` 回归测与 timeout/agents 断言。
- **`run --resource-dir` + `--preset` 不再静默丢参数**：bundle 模式不叠 interface 四级链，preset
  没有可应用的地方；REPL 打一行警告，CLI 写进 `warnings`，不再让人以为 P1 已生效。
- **REPL 提示符显示连接状态**：启动连接失败、daemon 层重连失败（`CONNECT_FAILED`）或主动
  `disconnect` 后显示 `maa(未连接)>`；规划阶段失败发生在 connect 之前、旧会话还在，提示符保持连接态。
- **`reco` 的资源链探针不再改动会话资源**：单包也走一次性 `Resource`（加载完销毁），并把失败点名到
  具体哪一段。原先单包走 `ensureResource`，会把这一段叠进 REPL 长活会话的资源里，之后
  `run --resource-dir <别的包>` 会带着上一轮的 bundle 跑。
- **OCR 模型判据按框架的合并规则**：`det.onnx` 与 `rec.onnx` 可以来自不同资源段，`rec.onnx` 与
  `keys.txt` 必须同段；只看"某一段三件套齐全"会把拆分存放误报成"模型不在资源链里"。
- **`env` 的 pin 对账不误报也不漏报**：release 线与**归一化后的** qualifier 都比——`5.15.0b1` 与
  `5.15.0-beta.1` 是同一 pre-release 的两种生态拼写（算一致），而正式版 `5.14.2` 与同线预发布
  `5.14.2b1` 是两份不同构建（要报）；两处声明都读，精确声明优先于范围声明（不让 `package.json` 的
  `^5.14.2` 顶掉 `requirements.txt` 里的精确 pin）。
- **识别调用报错与未命中分开读**：子进程捕获异常时逐例标 `[报错]`、回执置 `failed: true`（一次性
  CLI 与 REPL 一致：REPL 单独一行，不再写成"未命中原因"）；同一回执里两种都有时两行都给，报错不会
  把另一例的真未命中吞掉。退出码随后已改为 `FINDINGS(3)`（见「变更」）。
- **And / Or 里嵌的 Custom 子识别**同样报 `RECO_CUSTOM_NODE`（回执 `customPaths` 指出位置），
  不再落回 miss 或"调用报错"；dump 里 V1 字符串形态的 `recognition: "Custom"` 也不漏判——
  但只有落在**识别类型位**（`recognition` / `type`）的字符串才算，`expected: "Custom"` 这类参数值
  不会被误认成 Custom 识别。
- **资源的会话共享态已删除**：`run` 与 `reco --act` 每次按本次的资源来源新建 `Resource`（原先单包走
  会话资源，长活 REPL 里上一轮的 bundle 会残留到下一次 `run --resource-dir`）；上一份在换新时销毁、
  `disconnect` 时销毁，加载中途失败也不留句柄。销毁顺序是硬约束：**先让 tasker 指向新对象再销毁上一份**
  （加载失败时上一份原样保留）；`reco --act` 在有任务运行时直接拒绝——它会改写 `tasker.resource`，
  等于把正在跑的任务的资源换掉。`crop` / `annotate` 本来就各自 spawn 识别子进程，不受影响。

### 文档

- `docs/daemon-protocol.md` 补齐合同：新增 `events_list`（此前已落地并被 CLI `events` 调用，命令表里
  却没有）；`connect` 的 kind 集补 `playcover` / `macos` / `linux` 与平台限制、`target` 形态、各 kind
  可用的可选参数；修正 macos 的输入合同为"未接 `MacOSInputMethod`、不可选"，并写明 `device_list`
  只枚举 adb/win32、其它平台必须显式给 target/config；修正 reply 的 `ok:false` 语义（它只对应
  daemon 抛异常；业务失败通常是外层 `ok:true` + `data.ok:false`），并写明连接失败不登记会话；
  "新增命令要更新哪里"改指向 `src/runtime/actions.ts` 的封装（客户端本身是泛型 `call`）。
- 删掉实现前的关键帧核查和已落地的 reco 提案。留存契约 §7 改为现行消费口径：L0、跨会话
  `kf:` ID、带 `roi` 的 `frame_get` 缺省走原图都已落地。
- skill 写明两处和 `reco` 整链不一致的口径：`crop` / `annotate` 只加载 `resource.path[0]`；
  `--act` 不接受 `--node-name`。并写明 `connect project` 之后 REPL `run` 与一次性 `run --project`
  走同一条装配（四级 `pipeline_override`、`--preset`）。

## [0.3.0] - 2026-10-10

来源于《重返未来：1999》活动小游戏「众声的谱成」的从零实战压测（观测 → 定标 → 交互全链路）。
下面每一条都对应那次案例里**实际卡住过**的位置，不是推演出来的需求。

> **新包名的首版是本地发布（无 provenance）**：trusted publisher 只能挂在**已存在**的包上——对不存在的
> 包名，`POST /-/package/<pkg>/trust` 直接 404，所以 0.3.0 由本地 `npm publish` 发出，OIDC 留给下一版
> （未经验证的 trust 配置 2 天后失效，下次发版前重建一次，见 RELEASING.md）。另：新包名下出现的
> `0.0.0-stage` 是 npm 建包时自插的占位（`Temporary package placeholder for staged publishing`，
> 2 文件 / 345 B），不是本仓发布的版本。

### 新增

- **`wait stable|change`：状态谓词，取代调用方硬睡时钟**——判据复用帧流同一套（最近 `quiet` 内有无
  `change` 事件 + 可选 ROI 内逐帧均值差），不另立阈值口径。**超时不是命令失败**：`ok:true` +
  `satisfied:false`（退出 3）——"没等到"是观测结果。动机：没有这个原语时只能 `sleep`，实测硬睡
  39 次共 155 秒，**而且等了也不保证对**（抓到过渡帧并据此误判当前界面）。
- **`frame diff --a --b --rois`（REPL 内）：两帧在若干 ROI 上的差分**——帧流事件只给整帧 bbox，而离散网格
  （棋盘 / 背包 / 技能格）要的是"每格变了多少"。回执按 `meanDiff` 降序给 `ranked`。
  **只在 REPL 支持**：一次性 `maafw-live frame` 只认 `status` / `get`（`diff` 需要帧流缓冲，进程态拿不到）。
- **`swipe --via "x,y;x,y"` 与裸触点原语 `touch_down`/`touch_move`/`touch_up`**——`via` 走
  `touch_down → 逐点 touch_move → touch_up`，即**一条笔画画出折线**（中途不抬手）。动机：连线 /
  谱曲 / 拖拽排序这类玩法要求"按住 → 经过若干点 → 抬起"，而 `post_swipe` 只有两个端点；绑子里
  `post_touch_move` 一直存在，只是 daemon 从没调用过。
- **`frame_get --src auto|full|ring`**：`full` 从 L0 全分辨率原图 1:1 裁，淘汰即报错——**绝不拿
  缩小图冒充**；回执恒带 `source` / `sourceResolution`。动机：`frame get --roi` 以前恒返回 0.375× 的
  L1 小图，**坐标空间对、分辨率错**，而且没有任何提示——读小字号全部失败却看不出原因。
- **`annotate --roi` / `--som-limit` / `--som-max-area-ratio` / `somScale`，以及 `availability` 回执**：
  - **检测面升到 L0 全分辨率原图**（缺省；`somScale:"small"` 可退旧行为）。动机是本轮最反直觉的一条：
    主页面一个 42×55 的图标在 480 宽的 L1 上**四个源一个都没探到**（合并池仅 30 条、零截断却仍然没有它），
    在 1280 宽原图上连通域一次就命中——**漏报的根因是分辨率，不是候选上限**。
  - **`--roi` 收窄且在上限之前过滤**：区域内的候选只跟自己竞争。这是截断的正解，不是把上限调大
    把上下文成本推给调用方。实测同一帧同一目标：整帧默认覆盖率 **0%**，加 `--roi` 后 **62.1%**（目标成了 1 号）。
  - **巨框剔除**（面积比 > `somMaxAreaRatio`，默认 0.12，OCR 框不参与）：背景 / 立绘 / 整屏变化区
    以前稳定占 2 个位置，还因为面积大反而**遮住真目标**。
  - **带内改按来源轮转**（旧行为是带内保持源优先级）：OCR 常有几十条，会把 conn/edge 挤光，
    而图标类目标恰多来自 conn/edge。
  - **`availability` 是"看起来有结果 ≠ 有结果"的护栏**：截断 / 剔除 / 分带三列 / 两种分辨率一起给，
    候选另带 `areaRatio` 与 OCR `score`。没有它，"30 条候选"会被读成"画面就这些可点区域"。
- **REPL 命令拼错给编辑距离建议**；**REPL 分词剥成对引号**——不剥时 `--roi "400,20,200,60"` 整串进参数，
  `Number('"400')`=NaN → JSON null → daemon `Number(null)`=0，**退化成 `w=200,h=0` 的"合法错框"且不报错**，
  正是"数值看着正常、结论全错"那一类。
- **REPL `stream start` 暴露 `--l0-roll`/`--l0-anchor`/`--max-frames`**：协议本就支持，命令面不可达时
  调用方会把"我不知道"当成"没有"——`l0-roll` 恰好决定"我有多久回看窗口"（实测缺省 16 帧 ≈ 1.6 秒 @10fps）。

### 变更

- **包名改为 `@windsland52/maafw-live`**：与仓库名、命令名、skill 名同词。此前是 `@windsland52/maa-live`，
  scoped 前缀之外还少了 `fw`——五处自我指称（仓库 / 命令 / skill / 文档标题 / 包名）里唯一的异类。
  动机是已经兑现过的代价：0.2.0 文档节记着 README、协议、留存契约三处照抄 `maafw-live/client`，
  包名不同形时这类错误只能靠人眼抓；同形后 `@windsland52/maafw-live/client` 与仓库里的写法一字不差。
  **命令名不变**，安装行改为 `npm install --global @windsland52/maafw-live`。
- **旧名 `@windsland52/maa-live` 的四个已发布版本留在原处可继续安装**，不再接收新版本；发布下一版时
  用 `npm deprecate` 把它指向新名（一次性配置与命令见 RELEASING.md）。

### 修复

- `frame_get` 显式 `src=ring` 不再附"L0 已淘汰"的降级警告（那是假话，L0 可能活得好好的），
  也不再被判成 findings——显式要小图不是降级。
- `wait` 在环形缓冲一帧都没有时**直接报错**，不再空转到超时后给"画面持续变化"这种假原因
  （会把人引去调阈值，而事实是从头到尾没有帧）。
- `annotate` 回画复用检测阶段的 L0 解码结果，不再二次 `findL0`：两次查找之间隔着最长 60 秒的
  OCR await，而 L0 滚动窗只有约 1.6 秒——检测命中原图、回画时已淘汰的话，`outResolution.source`
  会说谎（图是对的，标签是错的）。
- `input` 的 `via` / `touch_*` 分支改为**先 `job.wait()` 再抓 `retention.after`**，与共享尾同一口径——
  抓早了会截在抬手落地之前，而手势类动作恰恰要验证抬手后的画面。
- CLI `wait` 与 REPL `wait` 都**显式校验模式**（`chnage` 之类拼错以前被静默当成 `stable`，
  而同一轮刚给 REPL 加了拼写建议，口径不一致）；REPL 的 `--timeout/--quiet/--threshold` 也做数值校验
  （NaN 会一路传进客户端超时，表现为"调用秒超时，看起来像工具坏了"）。
- `--som-limit 0` / 负值、`--som-max-area-ratio` 越界改为**显式拒绝**，不再被 daemon 的 `> 0` 守卫
  悄悄换回默认——`--som-limit 0` 被当成 30 时，调用方以为"不限量"，拿到的是截断表。REPL 侧同口径。
- **整帧导出收窄回文档口径**：`frame get` 不带 `roi` 时**只有显式 `--src full` 才导 L0 原图**，
  `auto` / `ring` 一律给环形缓冲那一帧。原先写成 `full && !wantRing`，等于让 `auto` 也悄悄换成
  1280×720——既改了最常见调用的产物尺寸，又让"整帧小图"被当成降级而**动不动退 3**。
  降级判据同时由"`sourceResolution < 1` 反推"改为 daemon 的显式 **`degraded`** 字段
  （它按"调用方要什么"判：带 `roi` 的 `auto` 退小图才算降级）。

### 构建

- **`scripts/copy-daemon.mjs` 在复制前 `node --check`，语法错即让构建失败**。`.mjs` 既不过 tsc、
  也不被其它任何环节检查，于是"daemon 里一个括号没配平"能一路通过 `npm run build` 与
  `npm run typecheck`，直到**真去 spawn daemon** 时才炸成 `SyntaxError`——而调用方看到的只是一句
  "daemon 已退出 (code=1)，会话失效"，与病因无关。实测踩过：一次编辑留下悬空的 `return {`，
  构建通过、typecheck 通过，只有真机会话挂掉。

### 文档

- `docs/daemon-protocol.md`：`frame_get` 的 `src` 与新字段、`frame_diff` 与 `wait` 两行、
  `input` 的 `via` 与 `touch_*`、`annotate` 的检测面 / `roi` / `availability` / 带内来源轮转全部补齐；
  并显式公告**行为变更**：带 `roi` 的 `frame_get` 缺省路径由"必走 L1 小图"变为"有 L0 就用原图"。
- `README.md`：命令表补 `wait`；退出码 3 补两个新生产者（frame 降级、wait 超时未成立）。

## [0.2.0] - 2026-10-09

### 新增

- **`crop --keep-source`：顺手把源帧留在库里**——热缓存路径下，把**本次裁剪实际用的那一帧**（按 `seq`，
  不取最新帧）升格进关键帧库，出处随即从"只有一个随进程消失的 seq"升级为**可复核的 `kf:` 身份**；
  回执多一个 `keptSource`。没加它而出处是热缓存来源时，`crop` **如实警告**（出处无从复核，建议加 `--keep-source`
  或先 `kf promote`）。动机是真机开发里踩到的：先做的五张模板出处**全是 l0-cache**，sha256 之外无从复核——
  契约的模型是「L0 缓存 → 选择性升格 → 从库帧裁 L2」，而中间那一步以前只能人手补。
  实现上**升格必须在裁剪计算之前**：自匹配 + 跨帧验证要 1–2 秒，滚动区小的时候（实测 `l0Roll=2`、流 5fps）
  那一帧早被淘汰——验收里就是这么先失败一次的。
- **`crop --prov-out <dir>`：出处侧车可以写到资源包外**——缺省仍在模板旁（"同生共死"，复制/改名时出处跟着走）；
  给了这个开关就把 `<out>.prov.json` 写到该目录下、保持同名。动机是真机开发时撞到的：模板要进资源包的
  `image/`，而发行打包按 `interface.json` 的 `resource[].path` **整目录拷贝**——侧车（含本机库 UUID）会
  随包发给用户，而它是给开发者的过程资产。配套把不变量从"同一目录"改成**同一相对路径**（契约 §5 已同步：
  建议与 `image/` 同构，例如 `state-plan/provenance/`），并可在项目里加一条对账检查防漂移
  （本仓试验项目加了 `tools/check-provenance.mjs`，挂进它的 `pnpm check`）。验收 +4：K11a–c（落点/模板旁不留/逐字段一致）
  与 CLI 的 C1e。
- **`version --check`：更新检查（只报不换）**——对 registry 查 latest，报出"该升级了"并给出升级命令。
  刻意的取舍：**不自动切换运行时**（agent 长任务跑到一半换版本，比晚一天升级风险大）；**只在交互终端自动查**
  （管道与 agent 调用不付代价）；**限频 24h**（结果缓存到 `~/.maafw-live/version-check.json`）；
  **可关**（`MAAFW_LIVE_NO_UPDATE_CHECK=1`）；**失败一律静默**（离线不影响 `version` 本身）。
  显式 `--check` 不受 TTY/限频约束：查到新版退出 `FINDINGS(3)`，查不到退出 `ENV(4)`（离线要说出来，
  不能假装"已是最新"）。
- **`survey:crop --truth`：裁剪定标的误报/漏报（补上"对外可验证"的那一半）**——`--truth <json>` 吃人工标注的
  元素框（`[{id,label,box:[x,y,w,h],frame?,why?}]`，id = 库内序号后四位），把每个最终框与真值按 IoU 对账：
  **recall** = 被某个最终框覆盖的真值比例（严口径，IoU ≥ `--truth-iou`，默认 0.5），**precision** = 沾到某个
  真值框的最终框比例（松口径"重叠即算"）。两个方向各另报一种口径，并附命中框的**贴合度**（最终框/真值框
  面积比），好把"没找到"/"找到了但框太松"/"框落在没标注的空处"三种失分分开读——只看「位置正确率」时，
  这三种是同一种"通过"。两条分母规则同样钉住：**没有标注的帧不判分**（记 `unscored`）、
  **没有被任何输入框问到的真值不算漏报**（记 `uncovered`，`truthsAsked` 才是 recall 的分母）——
  后者是 `--cases` 只跑一半元素时的坑："没问"不是"没找到"。
  不给 `--cases` 时按 `--truth-pad`（缺省 `6,25%`）从真值框自动生成两档输入：
  每边 +6px（按建议余量给框）与长边 25%（给大框，正是历史上 snap 会偏的那种输入）。
  人工真值**种子集** 6 个元素在 `scripts/truth/1999-720p.json`（判定口径、标注规则、加标注流程见同目录
  README）——这是种子集、要长，首批只覆盖此前真机验证过的元素，不是全集。
  首批数据（4 帧 12 例，离线复跑两次逐例一致）：**recall 100%（6/6）、precision 100%（12/12 沾到真值）、
  严口径 precision 91.7%、命中框面积比中位 1.09（最大 1.83）**。唯一一处"压住了但框不贴合"是「窗中侧写」
  按长边 25% 给框（IoU 0.362、面积 2.76 倍，自洽指标 `positionOk` 对它全绿）；真值还量出「今日奖励」那张
  此前真机用过的框面积是文字的 2.3 倍（IoU 0.39）——"位置正确 + 自匹配 1.0"看不出这两件事。
  拿它复评**上一轮的真机框数据集**（`--cases` + `--truth`，15 例）就看得更清楚：recall **80%**
  ——唯一漏报就是「今日奖励」（两个余量档的最佳 IoU 0.389 / 0.103），而那两张框当时 `positionOk` 全是"对"；
  负控（弹窗下半屏大面积极化模糊）被同时记为**严松两个口径的误报**，`positionOk=false`。
  也就是说：自洽指标能抓"完全找不到自己"，抓不到"框不贴合"。
- **`crop` 的贴合度信号 `tighten`（roadmap 待办 2 的修法③，最小那一步）**：宽松框 → 最终框的
  `{ from:[w,h], to:[w,h], areaRatio, grew }`，`grew:true`（收紧反而放大）时带一条可行动警告，
  人类输出把**两个框的尺寸、面积比与位置判定放在同一行**——贴合度调试最缺的就是"到底差多少"。
  **为什么不是"两个框各自的得分对比"**：自匹配是自洽指标——实测同一元素在 40×61（元素本体）/
  80×80（点选窗口）/ 120×120 三种窗口下**都是 1.0 且都落回自己**，得分分辨不出"框不贴合"，
  几何比例才分辨得出。宽松框自己的自匹配结果在池内被评到时一并带出（`tighten.looseMatch`；
  多数情况下会被"提前命中达标候选"跳过，所以**有才带**，不额外跑一次子进程）。
  合成帧上的确定性放大例（16×16 窗口落在条纹交界 → 19×24、1.781×）进了验收；真机也验过
  （宽松框 80×80 → 元素 40×61、0.381×；偏小窗口那次如实带出 `宽松框自匹配 0.752（位置漂移）`）。

### 变更

- **skill 的 §0 写清"项目从哪来不影响本工具"**（`skills/maafw-live/SKILL.md`）：本工具只读 `interface.json`
  里的控制器条目与 `resource[].path`，`resource/` 与 `resource/base/` 这类布局差异都实测能连能跑；
  识别空间由控制器条目（如 `display_short_side`）决定、与目录布局无关，**唯一要守的是别把两套坐标系混起来**。
  自己新建项目时跟随该项目生态的既定布局即可——skill 不指定任何一套脚手架。
- **skill 补一条真机撞出来的反模式**（`skills/maafw-live/references/pitfalls.md`）：
  **识别框默认就是动作框**——`Click` 落点是 target 框内的随机点，没给 `target` 时 target 就是识别框，
  所以"框里有一片空地"就有概率点在空地上（实测：宽 115px 的入口模板右侧 40% 是空地，一次 `run` 的点击
  就这么丢了，而动作回执照样 `Action.Succeeded`——**动作成功 ≠ 点到了东西**）；对策是把模板裁成按钮本体
  （`crop --point` 点图标中心）或显式给 `target`。
- **skill 补「首次上手：一条最短路径」与 `[JumpBack]` 分支的读法**（`skills/maafw-live`，随包发布）：
  SKILL.md 新增 §0 六步表（认清环境 → 连一次 → 先看见 → 实测 → 裁 → 看到就留档），每步带一条"过不了就别往下走"
  的判据，并写明**第 6 步是唯一无法补救的一步**（前四步都能事后重做，唯独"当时那一帧"只有升格过才重做得了）；
  references/examples.md 新增样例 8：带 `[JumpBack]` 的两候选分支真机跑通（一对一错候选，模板全来自留存帧），
  把 `record.nextCandidates` 在分支场景里的读法写死——**序列第一条是任务入口本身、不是一次轮询；
  `polls` 折叠只发生在同一候选连续重复时，多候选交替公告时 `polls` 恒 1、要按条数数轮次；
  `[JumpBack]` 候选带 `jumpBack: true` 且从不折叠；没命中的候选不产生节点记录**——所以"轮询过哪些出口"
  只能从 `nextCandidates` 读、"实际走了哪条"从 `record.nodes` 读，两层合起来才是分支的完整故事。
- **`annotate` 回执新增 `filtered`**：分别记下被门槛拒掉的候选——`conn: {passed, tooSmall, tooLarge, tooNarrow}`、
  `edge: {passed, belowZ, belowMin, singleBlock}`。"某一段没有候选"是内容如此还是被过滤掉，以前只能从结果侧猜。
  首批实测（3 帧）：面积窗下界拒掉约 **97%** 的连通域（通过 27–53、`tooSmall` 1460–1698），
  而 edge 的绝对地板**从不触发**（`belowMin` 全 0）、门槛全在 z 上。
- **清掉三处死代码**（都是"没人引用却一直留着"）：`repl.ts` 的 `replFail`（导出但全仓零引用，
  连带把只剩它一个用处的 `fail` 导入去掉）、`env.ts` 里 `framework` 明细的 `if (maafw)` 内又判
  `!maafw` 的那一支（永远不可达）、`version.ts` 的 `...(explicit ? {} : {})` 空展开。
  死代码本身无害，但它会让"这条分支到底什么时候走"变成需要现场推演的问题。
- **发版门禁补 `accept:crop`**（`release.yml` 的 check 作业）：CI 四腿（含 ubuntu / Node 24）已连续绿，
  证据已足——它是唯一覆盖 client spawn / 应答配对与离线识别入口的验收，发版前值得跑一遍。
- **roadmap 修法①（给 snap 收紧加一路边缘/纹理判据）试过了，数据不支持，因此不采用为默认**：
  实现了一路"局部对比度"收紧（自适应阈值 = 边框环对比度 p90 × z，与绝对地板取大者），与背景差分
  **一起进候选池**（更紧的排前面，让既有的"位置正确优先"objective 裁决，而不是硬交集）。
  对 `scripts/truth/1999-720p.json` 的 12 例做了参数敏感度表（6 组参数，纯函数、逐例算 IoU）：
  **背景差分 IoU 均值 0.804，边缘路每种参数只有 0.50–0.59**——边缘判据找到的是**元素内部结构**
  （文字笔画/图标细节）而不是元素范围，"取更紧者"会把框收进元素内部（`0005 物品卡片` 0.866 → 0.449；
  `0006 今日奖励` 0.983 → 0.506）。端到端复核：`survey:crop --edge` 让严口径 precision 91.7% → 83.3%
  （winner 分布 edge=2 / bg=10），面积比几乎不变。
  所以：**边缘路默认关**，只作为"测量用覆盖"留着（`edge`/`edgeZ`/`edgeMin`/`edgeFrac`，survey 有同名旋钮），
  默认路径与改前**逐例完全一致**（12/12 框相同、全部指标相同）。这条负结论与复跑方法一起记进了协议文档
  与 roadmap——下次动它从这张表开始，不用重新发明。

### 修复

- **重连后帧流静默死掉**（真机验收 R1 抓到的 flaky）：`connect` 会先销毁并重建 Controller，而流循环
  `streamTick` 撞到空控制器时**只 `return`、不再排期**，于是循环死了而 `stream` 状态仍是"在跑"——
  之后 `stream_start` 被"已启动"挡回去，表现为**重连后一帧都不来**（实测：`frame_get` 停在旧 seq/旧尺寸，
  而 `screencap` 一切正常，很容易误判成"设备卡了"）。现在：tick 撞到空控制器会**把流显式停掉**并推
  `stream_stopped` 事件；`connect` 也主动停流并在回执里报 `streamStopped:true`（CLI 会打印一行"帧流已停止…
  要看帧就 stream start 重开"）。验收 R1 补上"重连后必须重开流"这一步并恢复为稳定通过。
- **`resolveFrame` 对非字符串 id 抛 TypeError**：调用方漏字段时（实测：验收里读 `derivedFrom.id` 为 undefined）
  解析函数抛 `startsWith` 异常，把整条验收打断。它的契约是"如实报状态"，现在非字符串/空 id 一律返回
  `missing` + 说明，并加单测钉住（5 种坏输入）。
- **`crop` 把"资源里没有可加载的 pipeline"误报成"低纹理/不独特"**：自匹配要起识别子进程，而资源包为空时
  子进程会安静地回 `ok:true` + `results: []`（一个 case 结果都没有），旧代码把这句翻译成
  "模板在同帧上都定位不到自己（best 落在 null，得分 0.000）"——**工具的安装问题被说成了内容问题**，
  处置方向正好相反（去修资源 vs 去换框）。实测：真机上 `resource/pipeline/` 还是空的时候连撞两次；
  放一个（哪怕无关的）pipeline 文件后，同框同 roi 的自匹配立刻 1.0。
  现在：子进程回空结果即判定"自匹配没跑起来"，警告直说原因与下一步（先写一个 pipeline 节点或给
  `--resource-dir`），并明确"这次的框**未经自匹配验证**，不要拿它去写 pipeline"；`positionOk` 仍为 `false`。
  验收加 K10 四条（空资源包仍出图、警告如实归因、不再出现"低纹理"、未验证状态如实）。
- **`survey:crop` / `survey:som` 的进度点与末尾汇总会被截断**：`process.exit()` 在 stdout 是管道时
  （`> out.txt`、`| tee`）会丢掉还没落地的缓冲——实测 12 个进度点只冲出 6 个，汇总行也可能一起没。
  改为 `process.exitCode` 让事件循环自然排空（daemon 已 shutdown）。
- **`npm run survey:som` 根本不存在**：`scripts/survey-som.mjs` 在、文档也在教它跑，但 `package.json`
  只定义了 `survey:crop`——照做的 agent 拿到 "Missing script"。补上别名，与 `survey:crop` 对称。
- **`--dry-run` / `--limit` / `--verbose` 是假承诺**：三个都只被解析、全库无人消费（`--dry-run` 说
  "只计算不落盘"，实际照样写模板与帧文件）。现在帮助文本、README 与 `GlobalFlags` 注释统一标为
  **预留未实现**——解析位照留（防后续引入时挂住自动化调用），但不再承诺行为。
- **根目录 13 张设备截图（`maa_som_*` / `maa_screencap_*`，合计 8.1MB）从索引移除**：它们是
  `out` 缺省落 cwd 时代的产物（`6882ac1` 进 11 张、`a8f67d1` 又进 2 张），并给 `.gitignore`
  加上 `maa_*.png`。历史里仍可取回；工作区文件未删。随后这批图**从全部历史中清除**（重写了含它们的
  4 个提交，作者/日期/message 逐字节保留；tag 与已发布版本不受影响，`.git` 从 13.6MiB 降到 395KiB）。
- **`out` 类参数的缺省落点是调用方 cwd**（上一条那 13 张就是这么进去的）：`screencap` / `frame_get` /
  `tpl_crop` / `annotate` 四处都把"没给 `out`"落到调用方当前目录，而这几个命令本质是"看 / 量"、产物只是
  顺便落盘，调用方 cwd 通常就是项目仓库根——默认值不该做这种副作用。现在四处统一走 `defaultOutFile` →
  `<runDir>/out/<prefix>-<ts>.png`（一次性命令给的是临时目录），要留住产物就显式给 `out`；
  协议文档新增「落盘约定」一节。纯函数 `defaultOutFile` 有单测钉住（含"不落 cwd"断言）。
- **`stream_stopped` 是"只发不收"的孤儿消息**：daemon 在控制器被销毁时推它（`framed.mjs`），但客户端
  `DaemonMessageKind` 里没有它、分发链里也没分支——消息被静默丢弃，订阅者收不到、日志也不留痕，
  只能从 `connect` 回执的 `streamStopped` 间接推断。现在：类型联合加 `stream_stopped`、分发链补分支
  （进错误环 + 推给订阅者）、协议文档消息表补一行、`subscribe` 的载荷按种类写进类型注释。
- **`crop --keep-source` 在坏参数上也会升格**：框参数（`--roi` / `--point`）的校验排在取源与升格之后，
  于是"忘了给框"的失败调用照样往关键帧库塞一条留存帧。现在校验提到最前——坏请求不取源、不解码、不升格；
  升格仍在自匹配之前（那条纪律不变）。
- **`survey:crop` 每跑一次漏一个 `%TEMP%` 目录**：自造的资源目录（`maafw-survey-res-*`）从不回收，
  实测本机攒了 14 个。现在 runDir 与自造目录统一回收；清理失败也不再盖掉测量结果（Windows 上
  `close()` 的 kill 有 1.5s 延迟，紧接着 `rmSync` 偶发 EPERM）。
- **`tplCrop` 的 TS 参数类型失真**：`provOut` / `keepSource` 已实装并被 CLI 使用，类型里却没有
  （靠对象展开逃过多余属性检查），`snapTol` / `snapFrac` 也缺——补齐后调用方传错名会被 typecheck 拦住。
- **`pngDecode` 对像素数据长度不作校验，会静默产出全黑图**：IDAT 解压后字节不足时，`line[x]` 取到
  undefined → `NaN & 255` 变成 0，于是"解码没解出东西"和"画面本来就是黑的"长得一模一样——
  观测类工具最不能出的错就是把解码失败当证据。现在解压后断言正好 `h ×（1 + 行字节）`，不符即报错
  （截断的文件本来就在 `inflateSync` 那步抛，这条挡的是"合法 deflate 但字节不够"那一类）。
- **`shutdown` 不回执就退出**：`process.exit(0)` 排在应答之前，于是"最后一条命令没有回执"——
  调用方若真的 `await` 它，只能拿到超时或"daemon 已退出"。现在 shutdown 回 `{ ok:true }`，
  并等这条回执写到 stdout 再退（`process.exit` 不等冲刷，所以用 write 回调兜住）。
- **配额注释说"≤0 视为不设限"，但 env 与 init 都到不了 0**：`S.kfQuota > 0` 的判据本身是有意的
  "0 = 不设限"（单测直接改 `S` 走这条），注释却把不可达的入口写成了用法。改成如实描述：
  代码层 0 = 不设限，但 `MAAFW_KF_QUOTA_BYTES` / `init kfQuotaBytes` 都只认 >0。
- **`accept-emulator` 的 R2e 故障注入在 Linux 上不生效（会假失败）**：原来把 `manifest.json`
  `chmod 0444` 来注入写失败，但 daemon 是 tmp + rename 写入——POSIX 的 rename 只看目录写权限、
  不看目标文件的只读位，于是 Linux 上照样写得进去，"必须写失败"的断言就成了假失败（只有 Windows 有效）。
  改成把 `manifest.json.tmp` 这个路径**占成目录**：POSIX 报 EISDIR、Windows 报 EPERM/EACCES，
  两端都必失败，而且不必再改动库文件本身。真机复跑 R2e/R2e2/R2e3 全过（判据没被削弱）。
- **`accept-emulator` 的临时 runDir 从不回收**：本机实测攒了 15 个 `maafw-acc-*`（每跑一次漏一个）。
  现在 R1–R3 读完后统一回收，并用 `maxRetries` 兜住 Windows 上 close 的 kill 延迟导致的 EBUSY/EPERM。
- **`accept-emulator` 末尾汇总可能被 `process.exit` 截断**：与 survey 脚本同一个坑（stdout 还没冲完
  就退出，管道里尤其明显）。改成 `process.exitCode` 让事件循环自然排空。
- **`tpl_crop` 的非数字入参一路变成 NaN 框**：`roi` / `point` / `pad` 里只要有非数字元素，
  `Number()` 出来就是 NaN，夹取、裁剪、snap 全在 NaN 上跑，最后报出来的失败跟病因无关。
  现在算框之前先校验，直接报 `roi / point / pad 必须是数字`。线上会遇到的形态是 `[0,0,"x",10]`
  这类（JSON 里 NaN 会变 null，而 `Number(null)` = 0 是合法数字，所以只测 NaN 是不够的）。
- **`annotate` 的 TS 类型缺四个测量覆盖**：`somLimit` / `somEdgeZ` / `somEdgeMin` / `somIoU` 在 daemon
  与协议文档里都有、客户端类型里没有（与 `tplCrop` 同一类失真）——补齐并逐字段写明语义。
- **客户端的 `init` 回执被静默丢弃**：spawn 后用 `id:-1` 把 init 发出去就不管，而分发链只认
  pending 表里的 id——回执被当"未知 id"丢掉，于是宿主拿不到 `framesDir` / `daemonId` / `kfQuota`，
  init 失败（例如 runDir 建不出来）也无从得知。现在它是一次真正的**握手**：`client.init()` 返回
  `{ ok, data }` 或 `{ ok:false, error }`，失败另进错误环；同时**不把"对方不回 init"变成致命错误**
  （协议要求每条请求都有应答，但客户端不该因为对方没回一条就全盘不进）。
  `kfQuotaBytes` 也随之可验证地透传（真机探针：`12345` 原样回来）。
- **REPL 的输入命令完全不校验数字参数**（空参 `click` 会在真机上点 (0,0)）：CLI（`input.ts`）每条
  都有 `Number.isFinite` 校验，REPL 一条都没有——`Number(undefined)` = NaN → JSON 里变 `null` →
  daemon `Number(null)` = 0。REPL 复用同一个设备会话，敲错一个坐标就是一次真实输入，这条比 CLI
  更要紧。现在 8 个输入命令都先校验：不合法只打印用法、**一个请求都不发**（用记录型桩 daemon 验过：
  旧代码发的是 `{"kind":"click","x":null,"y":null}`，新代码什么都不发），`--duration` / `--gap` 之类
  的旗标同样走校验，`keys` 与 CLI/daemon 统一成"只保留正整数"。
- **一次性命令的截帧临时文件从不回收**：`crop` / `annotate` / `color` 每次自动截一帧喂 L0，落盘的
  那份用完就不管了——本机实测攒了 **42 张 / 53.71 MB**。现在收口成 `seedObservation()`：截帧只为
  产生一次观测，daemon 收到时已把像素读进缓冲，落盘那份用完即删（失败也不抛，命令自己会报
  "先 screencap / stream"）。真机跑完三个命令，临时目录计数不变。
- **`timing --override` 与 `run --override` 对非对象值处理不一致**：`run` 有守卫（原样替换），
  `timing` 直接展开 `fields`——字符串会被摊成 `{0:'a',1:'b'}`、`null` / 数字静默变成空对象，
  等于把用户写的节点悄悄丢掉；而 `override.ts` 里的四级链本来就有正确守卫，同一判据三处各写一份。
  现在合并收口成唯一的 `mergeOverride()`，三条路径共用。
- **嵌套 option 自引用会栈溢出**：`case.option` 允许再列 option，A → B → A 这种自引用让递归停不下来，
  整条 `run` 被 RangeError 打断。现在记一条可行动的警告并跳过重复那一步，链上其他覆盖照常生效。
- **客户端写 stdin 的同步抛（EPIPE）没兜住**：daemon 在 spawn 与写入之间就死掉时，`write` 会同步抛
  `ERR_STREAM_DESTROYED`——`init` 的契约是"失败如实回报、不抛"，却会因此 reject；`call` 也会甩出
  一条看不懂的原生错误。两处都改成可读的失败（`init 发送失败` / `daemon 请求发送失败`）。
- **`reco` 没有离线库帧入口**（`crop` / `annotate` 都有 `--from-kf`）：以 `--image kf:…:0011` 喂库帧 ID
  （SKILL 与 roadmap 里都这么记过）会被当**文件路径** → `ENOENT`。现在 `--from-kf <kf:…>`（配
  `--frames-dir`）是一等入口，`--image kf:…` 作为等价写法一并认；daemon 的 `reco_test` 新增 `kfSource`
  分支（与 `crop`/`annotate` 共用同一套三层校验），并与 `--seq` / `--act` 明确互斥。
- **"识别跑了但拿不到分数"以前和"普通未命中"长得一模一样**：两者都打 `[未中]`，只是前者没有阈值建议行
  ——而这两件事的处置方向相反（前者是模板/资源**当时读不到**，后者才是画面不匹配）。现在人类输出直说
  "识别未返回任何置信度…别当成画面不匹配去调阈值"，JSON 信封加 `noConfidence: true`。
  **这正是 roadmap 那条"未解释的间歇"的签名**（当年现场：8 连未中、~222ms、无置信度行），
  并已用"模板文件不存在"确定性地复现该签名（`detail.best` 空、`all` 空、~226ms）——那一批不是
  "画面变了"，是输入当时读不到。
- **`reco_test` 写出的工作图从不回收**：会话缓冲帧路径（`--seq`）与新的库帧路径都会把工作图写到
  `%TEMP%/maa_reco_*.png` 却不管了。现在用完即删（A/B：关掉清理时真机实测 `0 → 1`，开着时 `0 → 0`）。
  与 CLI 侧截帧泄漏同一类，只是位置在 daemon。
- **`frame_get` / `color_probe` 的 `roi` 非数字会一路变成 NaN 框**：与 `tpl_crop` 同一类问题——
  `Math.max(0, Math.floor(NaN))` 还是 NaN，于是要么静默错剪一块、要么在下游报一个跟病因无关的错
  （"越界"/"参数类型"）。现在收口成 `readRoi()`：只接受 4 个有限数字，长度/类型不对直接给明确错误。
  **拦 NaN 不拦 0**：`null` 经 `Number(null)` 是 0，属"合法退化框"、由下游夹取兜住（与 `tpl_crop`
  的 roi/point/pad 同一口径）。真机实测：`["x",0,10,10]` / `[1,2,3]` / `"nope"` 都被明确拒绝，
  `[0,0,null,10]` 与合法 roi、不给 roi 三条照旧。
- **`parseJsonc` 不吃 BOM**：Windows 记事本等写出的 `interface.json` 开头带 BOM 时 `JSON.parse` 直接抛
  "Unexpected token"，而这个模块的定位就是"容错 JSON"。现在开头 BOM 先剥掉；单引号 / 无引号键 /
  多行字符串那类扩展**仍然不做**——越像 JSON 的输入越容易被静默改写成作者没写的意思。
- **`--resource <名|路径>` 会丢掉 `controller.attach_resource_path`**：不传 `--resource` 时附加路径
  会追加（v2.2.0："在 `resource.path` 加载完成后，额外加载"），可传了就走进两条**提前 return** 的分支，
  附加路径直接消失。它是**控制器的属性**、与选中哪个资源条目无关，所以三条分支都该追加。真实项目实测
  （MaaEnd，8 个控制器声明了附加路径）：`--resource 官服` 修复前只加载 1 条路径、`resource_adb` 丢失，
  修复后 2 条齐全——这类项目里附加包正是控制器专属的图像/模型，丢了就是"识别找不到模板"。
- **被导入文件里的 `import` 被静默吞掉**：`import` 不可嵌套——被引用文件由 `interface_import.schema.json`
  约束（MaaFW 5.14.2 @ `8061d5b`：顶层只有 `task`/`option`/`pretask`/`global_option`/`setting`/`preset`，
  且 `additionalProperties: false`；协议文档 3.3 的 `import` 节也没有嵌套写法）。此前我们既不展开也不报，
  于是"拆出去的二级文件"整份消失得无影无踪。现在记一条 problem 并说明（与 `controller`/`resource`
  不可导入的处理一致），提示作者改成平铺。

### 测试

- `stream_stopped` 推送分发 1 条（`test/unit-client-stream.mjs` + 桩 daemon `test/fixtures/`）：
  无设备、无 maa-node 也能跑——真 daemon 只在控制器销毁时推这条，而缺口在客户端这一侧。
- `tpl_crop` 坏参数不升格 1 条（`test/unit-crop-kf.mjs`）：用合法 L0 原图 + 临时 runDir，
  旧顺序会在 `runDir/frames` 下落库，所以这条用例有牙齿——单测总数 94 → 96。
- `pngDecode` 拒收像素数据不足 1 条（`test/unit-framed.mjs`）：自造"结构合法、IDAT 字节不够"的 PNG，
  并配一张同尺寸给足字节的对照，确认拒的是长度而不是别的东西。
- `shutdown` 回执 1 条（`test/unit-daemon-shutdown.mjs`）：裸协议 spawn 真 daemon 子进程，
  断言"先收到 `{ok:true}`、进程再退 0"——客户端把 shutdown 当"发了就不管"，所以这条只有裸协议看得见；
  shutdown 路径不碰 maa 绑定（`loadMaa()` 懒加载），CI 里也不需要设备。单测总数 96 → 98。
- `tpl_crop` 非数字入参 1 条（`test/unit-crop-kf.mjs`）：NaN、非数字字符串、非数字 pad 三种形态都要
  报用法错误、且不碰库——单测总数 98 → 99。
- **公开导出 `@windsland52/maa-live/image` 补 9 条单测**（`test/unit-image.mjs`）：尺寸、只缩不放
  （小图返回同一个 Buffer）、长边收敛与比例、maxSide 下限 16、裁剪像素逐点一致、越界夹紧语义
  （原点夹进画布、尺寸再夹边界——与 daemon `frame_get` 同源）、**RGBA 源归一化成 RGB**（自造
  colorType 6，`pngEncodeRGB` 只出 RGB，不测这条等于没测）、data URL 互转与坏输入返回 null。
- **客户端协议面 3 条**（`test/unit-client-protocol.mjs` + 桩 daemon）：init 握手回执可读、
  对方不回 init 时如实回报并留痕（沉默桩）、`stream_stopped` 订阅与错误环。两个桩都不需要设备与
  maa-node——这些缺口的本体都在客户端一侧。（原 `unit-client-stream.mjs` 并入本文件。）
- **override 合并 2 条**（`test/unit-interface.mjs`）：`mergeOverride` 的对象浅合并 + 非对象值原样
  替换（字符串 / null / 数字 / 数组四种形态）、嵌套 option 自引用只记警告不栈溢出（两条都做了 A/B：
  关掉守卫各自立刻变红）——单测总数 110 → 112。
- **REPL 输入校验的真机验证**：空参 `click` 只打印用法（记录型桩 daemon 确认零请求）；合法
  `click 620 520` 落到设备（`ok:true, ms=272`，带回前后 retention 帧）。
- **interface 解析 2 条**（`test/unit-interface.mjs`）：`resolveResourcePaths` 四条分支（缺省 /
  `--resource <名>` / `--resource <路径>` / 未指定控制器）都带上 `attach_resource_path`；
  被导入文件里的 `import` 记 problem 且不展开（两条都做了 A/B，各自关掉守卫立刻变红）——
  单测总数 112 → 114。
- **单测夹具写错了字段名**：三处 `interface.json` 夹具写 `version: 2`，而 PI v2 要的是
  `interface_version: 2`（`version` 是项目版本号，字符串）——于是每个夹具都白挂一条
  "缺少 interface_version" 的 problem，跟用例要验的东西混在一起。改对之后补了一条守卫断言：
  夹具自身必须是合法 PI 文件（断言里明写"字段名是 interface_version，不是 version"）。
- **`accept:crop` 新增 R 组 5 条**（离线、不需要设备、进 CI）：`reco --from-kf` 跑通且源身份是库帧、
  第三形态标记（`noConfidence`）、人类输出把第三形态说清楚、`--image kf:…` 等价入口、
  与 `--seq` 互斥 → **43 → 48 条**（汇总标签同步为 K/C/R/S）。顺带把这个脚本里同一处
  `version: 2` 夹具字段名改对。
- **对 roadmap 待办 1（reco 成批翻面）的复现尝试与形态签名**（离线、两条路线各 10 连跑）：
  旧路线（`kf resolve` 出文件）与新路线（`--from-kf`，daemon 每次新写一张临时 PNG——正是它怀疑的
  杀软场景）共 **20 次全部命中**（box 恒为 `58,162,40,61`、score 1、222–241ms），**未复现**。
  同时把四种形态的签名钉死：命中 / 分数低的未命中（都打分数行）→ 资源没加载（**0 例**、无 `[命中]`
  行）→ **拿不到分数**（`[未中]` + **无分数行** + `detail.best` 空 + `all` 空 + ~226ms，当年那次就是
  这一种）；后者现在自报家门。
- **`accept:crop` 新增 K12 组 4 条**（贴合度信号）：`tighten` 自洽（`from`/`to` 与 `loose`/`box` 一致、
  面积比 = 面积之比）、正常例不报放大、合成帧上的确定性放大例 `grew=true` 且警告带两个框尺寸与面积比、
  CLI 人类输出把"尺寸 + 面积比 + 位置判定"放在同一行 → **48 → 52 条**。
- **`survey:crop` 两处改进（定标仪器）**：`--json` 时进度点改走 stderr——stdout 必须只剩 JSON 信封
  （本仓对 CLI 有同样的硬要求，`verify-cli` 里"无多余前后缀"那条检查此前没覆盖 survey 脚本，
  于是 `--json | jq` 会炸）；逐例记录带上 `tighten` 原样字段，并新增 `--edge`/`--edge-z`/`--edge-min`/
  `--edge-frac` 旋钮——"哪一路收紧赢了、两路各给出多大的框"现在可以直接从 JSON 读出来做 A/B。
- **`parseJsonc` 补 9 条单测**（此前零直接覆盖）：注释里的引号、字符串里的 `//` 与 `/*`、转义引号不会让
  字符串提前结束、**"先去注释再去尾随逗号"的顺序**（`, // 注释\n}` 这种）、CRLF、BOM、以及"超出容错范围的
  如实抛"（无引号键 / 单引号 / 截断 JSON 都不猜）。
- **`readRoi` 1 条**：只收 4 个有限数字，长度/类型不对给明确错，并把 `null` → 0 那个边界钉住
  （"拦 NaN 不拦 0"的口径）——单测总数 118 → 128。
- **`unit-client-protocol` 的一条断言是时序竞态**（CI 在 Node 24 · ubuntu 上第一次抓到）：桩 daemon 在
  init 回执之后紧接着会推 `stream_stopped`，那条**按设计**会进错误环，于是"握手成功时错误环必须为空"
  这条断言本身不成立——本机（Node 22 / Windows）恰好每次都排在它后面。改成只钉"握手没被记成失败"
  （`/^init 失败/`），与推流通知无关，时序上不可能再红。这也是这次 push 唯一抓到的红：
  **`accept:crop` 在 Linux（Node 22.13 · ubuntu）与 Windows 两腿上都是绿的**——原生绑定在 ubuntu 上能跑，
  这条 CI 门禁值得留着。
- **补上两块结构性测试盲区**（都不需要设备，也不再依赖手工验证）：
  - `test/unit-repl-input.mjs` + **记录型桩 daemon**（`MAA_DAEMON` 指过去 + 管道喂 stdin）：REPL 的输入
    校验必须**只打印用法、零请求**——空参/非数字 `click`、`keys` 全非法、非法 `--duration`、参数不够的
    `swipe` 都算；同时合法 `click 620 520` / `scroll 0 -120` 必须照发。断言直接看桩收到的请求清单，
    所以"发没发出去"是可证的，不是从 stdout 猜的。
  - `test/unit-client-timeout.mjs` + **两阶段桩 daemon**（先卡死，放行标记出现后才应答）：调用超时 →
    **硬杀** daemon → 下次调用自动重生（`stats().restarts === 1`）。"硬杀"不靠 sleep 猜，而是轮询
    `stats().alive` 直到转 false——本仓刚在 CI 上被"靠时序的断言"坑过一次，这里刻意不重复。
  - 两条都做了 A/B：取修复前的 `repl.ts`（`4af7d49^`）→ **0 过 2 败**；把客户端的 `kill()` 改瞎 →
    断言"超时后必须硬杀 daemon"变红。**单测总数 114 → 117。**
- **真实项目核对**：拿本机 6 个 `interface.json`（MaaEnd / M9A / MST / maa-daily-lab /
  ArknightsAutoOperator / 官方 sample）跑只读探针，只有 MaaEnd 用 `attach_resource_path`（8 个控制器）；
  对它做了修复前后的 A/B——`--resource 官服` 由「1 条路径」变「2 条（含 `resource_adb`）」。
- **真机验收改动前后各跑一遍**（MuMu v5 / `adb 127.0.0.1:16384`）：`npm run accept` **27 过 / 0 败**，
  两遍一致；确认 R2e 换成"占目录"注入后判据仍成立，且临时 runDir 不再新增（跑前 15 / 跑后 15）。
- **`accept:crop` 挂进 CI**：它离线、不需要设备，却会真的起 daemon 与识别子进程（自匹配）——
  是唯一覆盖 client 的 spawn / 应答配对的验收。此前不进 CI 的理由是"需 maa-node 加载资源"，
  而 `@maaxyz/maa-node` 的平台包（含 `linux-x64`）本来就是 `npm ci` 装的，值得让 CI 说话。
  先只挂 CI（两个 OS）：它要是只在 ubuntu 上红，那是"服务器侧安装"的真实发现；
  确认绿过之后再决定是否同步到 release 的 check 作业（那条在 ubuntu 上跑且会挡住发版）。
- 验收新增/变更：`accept:crop`（离线）43 条——加 K11a–c（`--prov-out` 落点、模板旁不留、逐字段一致）与
  CLI 的 C1e；`accept`（真机，不进 CI）**27 条**——加 R4a–f（`--keep-source`：出处升级为 kf、`keptSource`
  与出处同 ID、落点、**该 ID 在本库可解析**，以及不加时的 `l0-cache` + 可行动警告），并修好 R1 重连流程。
- `resolveFrame` 非字符串 id 单测 1 条（5 种坏输入）——单测总数 92 → 93。
- 更新检查 6 条单测：数值段比较（`0.9.10 > 0.9.9`）、预发布低于同号正式版、24h 限频与坏缓存回落、
  scoped 名的 packument URL 编码、环境开关。
- 过滤器计数 2 条单测 + 一条实测记录：`passed` 必须等于实际返回框数；并钉住"`dev` 掩码是偏离局部均值，
  同色大块只留边缘环"与"`tooNarrow` 在合成形状上几乎不可达"这两个**实现语义**，免得后人当成 bug 去改。
- 真值判定 10 条单测（`test/unit-survey-truth.mjs`）：IoU 的退化情形（零面积、贴边、被包含）、两侧刻意不同的
  口径与各自的"另一种口径"、多对多（recall 记真值、precision 记最终框）、无标注帧只记 `unscored` 不冒充误报、
  没被输入框问到的真值只记 `uncovered` 不进 recall 分母（精度侧照常参与）、真值文件校验与**空间不符拒绝打分**、
  余量档位按长边换算并夹在帧内。

### 文档

- `RELEASING.md` 补三条实测坑：registry 传播延迟（实测 2–3 分钟，期间 `npm view`/安装全是 404，
  **不是发布失败**）、本机 npm 缓存会掩盖新版本（`ETARGET`，要 `--prefer-online`）、
  发布前必须本地干跑 `npm publish --dry-run`（`bin` 路径那类问题只有 publish 报）。
- **文档里的包名写错**：`README.md` / `docs/daemon-protocol.md` / `docs/keyframe-retention-contract-v0.md`
  都写 `maafw-live/client`，而包名是 `@windsland52/maa-live`（registry 上 `maafw-live` 不存在）——
  照抄示例必 `ERR_MODULE_NOT_FOUND`。全部改为 `@windsland52/maa-live/client`。
- **契约 §7 标注现状**：`reco` 参数丢失与 CLI 退出码两条早已修复，表头却仍写"均已证实、待实机复现"；
  同时删掉已被移除的"单次 run 超时上限 300s"（现为缺省 30s、`0` 不自动停，见 `daemon-protocol.md`）。
- **skill 里两条跑不通的命令**：`workflows.md` 让在 REPL 里跑 `l0 status` 与 `calibrate`，而 REPL 只有
  `kf status`、`calibrate` 是一次性 CLI 命令——改成实际可用的形态。
- `kf promote` 的 usage 写 `[--seq n]`，实际只吃位置参数（strict 解析下 `--seq 42` 直接退 2）——改为
  `<seq>|latest`。
- **`load.ts` 的 import 合并处写明上游口径与我们的取舍**（MaaFW 5.14.2 @ `8061d5b`）：被 import 的文件由
  `tools/interface_import.schema.json` 约束（顶层无 `import` → **不可嵌套**、无 `agent`、
  `additionalProperties: false`），而协议文档 3.3 的 import 节却把 **`group`** 列为可导入字段、合并表里
  还有 group 行——**上游文档与 schema 打架**。我们按 schema 走（`group` 既不消费也不报错；`agent` 是
  超出协议的宽容读取，已在注释里标明）。**后续：上游已就这条提 PR，结论是改 schema**（import 文件将来可
  合法带 `group`）；我们的行为不变（group 不消费）。草稿留在 `roadmap.local.md` 备查（本地文件，不入包）。

## [0.1.1] - 2026-10-08

> **首个经 CI + OIDC 发布的版本**：npm registry 走 trusted publishing（带 provenance），
> 同一份 tarball 同时进 GitHub Packages，并由工作流创建 GitHub Release。
> 0.1.0 是本地发布（无 provenance）、其 tag 的发布工作流因 action 版本写错未能运行——详见下节。

### 修复

- **`env` 在缺少某个探测目标的机器上会整条失败**（CI 的 Windows runner 必现，本地因 adb/python 齐全
  而一直没暴露）：`.cmd` / `.bat` 被直接交给 `execFile` 时，新版 Node 会**同步抛 EINVAL**
  （CVE-2024-27980 的修复），而 `src/exec.ts` 里那次 `.cmd` 重试没有兜住同步抛，于是 Promise 直接
  reject，`Promise.all` 炸掉——`env` 以 `UNEXPECTED: spawn EINVAL` 退出，连"缺 adb"这个诚实结论都
  没机会说出来。这违反了该模块自己写的不变量「永不抛异常」。
  现在：`once()` 把同步抛也收敛成结果对象；`.cmd` 改为**先用 `where` 解析可执行路径、再经 `ComSpec` 执行**
  （`cmd /d /s /c ""<path>" <args>"` + `windowsVerbatimArguments`，实测唯一能跑通的拼法），
  并优先取带可执行扩展名的匹配（`where npm` 会先列出无扩展名的 POSIX 壳）。
  顺带避开 `shell: true` 的两个坑：给 shell 传参会触发 `DEP0190` 弃用警告，且"命令不存在"会退化成
  "cmd 跑起来了但退出 1"（本地化报错，判不准）。新增 `test/unit-exec.mjs` 5 条把契约钉住。
- **发布工作流引用了不存在的 action 版本**：`actions/upload-artifact@v8` 不存在（该 action 最新 v7，
  `download-artifact` 才是 v8），导致 `check` 作业在 "Set up job" 就失败、发布链根本起不来。改为 `@v7`。
- **装配回归的诊断信息**：`env --json` 若整条失败，现在会把 `error.code/message` 与 stderr 直接打进
  回归输出——这次 CI 只显示三条 data 断言红，得翻日志才知道是 `spawn EINVAL`。

## [0.1.0] - 2026-10-08

> 首个发布版本，**本地发布到 npm registry（`@windsland52/maa-live`，无 provenance）**；同一 tag 的发布
> 工作流因 `upload-artifact@v8` 不存在而未能运行，故 GitHub Release 由人工补建、GitHub Packages 的
> 0.1.0 未发。首个经 CI + OIDC 发布的版本是 0.1.1。
> 此前仓库以工作快照推进（下游 MaaTutorial `maafw-debug` 技能的评审核出于快照 `35c4e493`），tag 与 Release
> 都还没有对外；本版发布前把声明与实现逐条对账——消除「声明了但没有」的第三态——并建立发布流程
> （CHANGELOG / CI / tag 触发的发布链）。下游结果契约「以本仓库文档为准」的引用请指向 `v0.1.0`。

### 变更

- **包改名为 `@windsland52/maa-live`（scoped），命令名仍是 `maafw-live`**，并同时发布到两个 registry：
  npm registry（`npm install --global @windsland52/maa-live`，公共通道）与 GitHub Packages（同 scope；安装需带
  PAT，属镜像/内部通道）。scoped 是两边共用的前提——GitHub Packages 要求 scope 与仓库 owner 同名，
  而 npm 包名只能小写。
- **`maafw-live version` 增打命令行名**：scoped 包最容易混的就是"装的名字"与"敲的命令"——现在输出
  `@windsland52/maa-live 0.1.0` 之后另起一行 `command    maafw-live`。装配断言改为按 `package.json`
  自称的名字/版本判定，不写死字面量（顺带补一条"命令名"断言）。
- **发布身份无长期凭据**：npm 侧走 **trusted publishing（OIDC，`id-token: write`）** + `--access public
  --provenance`；GitHub Packages 侧走 `GITHUB_TOKEN`（`packages: write`，GHCR 不支持 trusted publishing，
  也不接受 provenance，故不带 `--provenance`）。两个发布作业都先查该版本是否已存在，存在即跳过——
  部分失败后重跑安全。`release` 作业改为 `needs: [check, publish-npm]`：GHCR 是镜像通道，
  它失败不该挡住 GitHub Release 的创建。
  一次性配置（npm scope 归属、npm 侧 trusted publisher 绑定本仓 `release.yml`、GHCR 靠 `repository`
  字段关联）见 RELEASING.md。

### 新增

- **自带 Agent Skill**（`skills/`，随 npm 包发布）：把**使用动线、纪律、判据与反模式**写成可装载的 skill
  ——四条动线（实时观测 / 识别实测 / 模板资产 / 状态证据留存）、硬护栏、退出码与判定分级、反模式清单、
  真机样例（一次性状态留档后离线裁模板、分辨率空间守卫）。命令面与字段仍以 `docs/` 为唯一出处，skill 不复述协议，
  避免出现第二份。安装：`npx skills add https://github.com/Windsland52/maafw-live --skill maafw-live --global`
  （skill 与 CLI 分开安装，版本关系见 `skills/README.md`）。
- **`skill` 命令：skill 与 CLI 的字节对齐**——`maafw-live skill`（包内副本与逐文件指纹）、
  `--check <安装根目录>`（逐文件 same / different / missing / extra，有漂移退出 `FINDINGS(3)`）、
  `--install <目录>`（离线逐字节写出）、`--print [--format json]`（harness 自取）。
  `extra`（skills CLI 放进来的 agent 元数据）不计漂移；仅行尾不同仍算不同但标注成因。
- **从关键帧库留存帧裁剪 L2 派生图**（`crop --from-kf <完整 ID>`）：库内 L0 直接作裁剪源，**不需要设备、
  也不需要捕获它的那次会话还活着**——这正是「不可复现状态」要模板时的用法。裁剪只读库帧，跨帧验证缺省关
  （留存帧对应的状态通常已不在画面上，`--cross` 显式开）。
- **L2 出处记录**：裁剪产物旁写 `<out>.prov.json`（回执里同时给 `provenance`），记来源帧身份（完整 `kf:` ID
  或热缓存 seq + sha256 + **捕获时**尺寸）、裁剪变换（宽松框 → 裁剪框，无缩放）、自匹配结论；字段是白名单，
  设备地址 / 目标 / daemon 身份不落进 L2（L2 要提交进仓库，契约 §4.1）。
- **模板空间守卫**：源帧捕获时尺寸 ≠ 当前控制器尺寸时警告并退出 `FINDINGS(3)`（改过 `shortSide` / 换过设备
  就会出现），不静默产出可被误用的模板（契约 §5）。
- **任务记录补分支可见性**：`record.nextCandidates` 记下框架本轮**宣布过的候选序列**
  （`{seq, name, polls, jumpBack?, anchor?}`，连续重复折叠成 `polls`；上限 50 条，`nextCandidateCount` 给总次数）。
  名字为准了之后再看轮询序列，"轮询了哪些出口、最后走了哪个"就能从记录里读出来，不必靠屏幕猜。
  实测：两节点流程读作 `EnterGallery×1 → GalleryOpened×3`（页面切换期间被轮询三次）。
- **`annotate --from-kf <完整 ID>`：SoM 候选也能在留存帧上离线跑**（不需要设备）。库帧本就是控制器分辨率，
  换算系数为 1（`box` 与 `ctrl` 相同）；候选路径复用与裁剪同一套三层校验（不符即拒）。**库帧路径没有会话事件，
  diff 源如实报在 `sourcesUnavailable`**，不拿别的区域顶替。

### 修复

- **发布前干跑抓到 `bin` 会被 npm 静默删除**：`bin` 写成 `./bin/maafw-live.mjs`（带 `./`）时，
  `npm publish` 报 `bin[maafw-live] script name ... was invalid and removed` 并**删掉这条**——
  照那样发出去，用户装完没有 `maafw-live` 命令。改为相对路径 `bin/maafw-live.mjs`，并从**真正要上传的
  tarball** 里解包复核 `bin` 与文件都在。注意 `npm pack` **不报**这条、只有 `npm publish` 报：
  发布前必须干跑一次 `npm publish --dry-run`（本次就是这么发现的）。
- **`record.nodes[].name` 报任务入口名**：节点记录原先直接取框架 `PipelineNode.*` 通知的顶层 `name`，
  而该字段填的是**任务入口名**——真实两节点流程（`EnterGallery` → `GalleryOpened`）两条记录同名，
  可判别探针（下一节点识别设为永假）也证实第二条跑的是 `ProbeB` 却仍叫 `ProbeA`。
  改为优先取框架内嵌的 `node_details.name`（其次 `action_details` / `reco_details`），并新增
  `nameSource`（`node_details` = 权威 / `entry` = 顶层兜底、未确认）。修完同一流程读作
  `EnterGallery` → `GalleryOpened`，探针读作 `ProbeA` → `ProbeB`。
  诊断入口：env `MAAFW_NOTIFY_DUMP=<file>` 把框架原始通知落盘（默认关）。
- **SoM 候选表的位置偏置**：候选先按源优先级、再按扫描顺序（自上而下）排，原先直接截前 30 个 →
  候选表系统性偏顶部。实测（6 帧 1280×720）：去重后真实规模中位 54、最大 135，默认上限只放出 41%，
  大厅帧 63 个底部候选**一个都没进表**，看上去像"底部没有可点区域"。改为**按横向分带轮转**截断
  （带内保持源优先级），打满的帧分带从 22/6/2、20/10/0 变成 **10/10/10**，覆盖率同步上升
  （大厅 20% → 26.7%）。回执新增 `limit` / `mergedTotal`，不等即表示有截断。
- `tpl_crop` 解码后统一归一化为 RGB：`cropRgb` 按 3 通道步进，控制器交付 RGBA 帧时原先会静默错剪。
- 裁剪警告不再互相覆盖（原先跨帧警告会盖掉自匹配警告）：回执新增 `warns[]`，`warn` 保留为首条。

### 测试

- **分辨率鲁棒性（第三批定标）**：同一画面在 `shortSide 1080`（控制器交付 1920×1080）下复测——
  **裁剪侧与分辨率无关**（同元素 1.5× 坐标，4/4 位置正确、得分 1.0、9 次评估，仅慢 13%：成本由起子进程主导）；
  **SoM 侧上限与分辨率相乘**：候选供给变多（96 vs 720p 中位 54），但固定上限 30 让画面覆盖率从
  中位 19% 掉到 **6.2%**——高分辨率场景候选表是"取样"不是"覆盖"，使用侧要按分辨率调预期。
  采集侧同空间的做法已验：`repl --kind adb --target <addr> --short-side 1080` 一次会话里
  `screencap` + `kf promote latest`。详见 roadmap.local.md 第十六轮。
- **节点名取值回归**（`pickNodeName`，3 条单测）：形状照抄真机抓到的原始通知——`PipelineNode.Starting`
  只有顶层入口名（`nameSource=entry`，如实标未确认）、`PipelineNode.Succeeded` 的内嵌 `node_details.name`
  是真名并压过顶层名、缺字段时退化到 `action_details`/`reco_details` 或可辨认兜底。
- **SoM 候选测量仪器** `npm run survey:som`（`scripts/survey-som.mjs`，离线）：报各源候选数、保留/合并总数、
  是否打满上限、横向分带分布、画面覆盖率与候选面积分布；`--limit` 可放开上限看被截掉的部分，
  `--edge-z` / `--edge-min` / `--iou` 可对边缘门槛与合并 IoU 做 A/B。配套 `annotate` 新增
  `somLimit` / `somEdgeZ` / `somEdgeMin` / `somIoU` **测量用覆盖**（默认仍是生产常数，行为不变）。
  首批 6 帧数据（roadmap.local.md 第九/十/十三轮）：4/6 帧打满、去重后真实规模中位 54、默认上限只放出 41%，
  并据此修掉了候选表的位置偏置（见「修复」）；edge 门槛与合并 IoU 经 A/B **确认保持不动**。
- **裁剪参数测量仪器** `npm run survey:crop`（`scripts/survey-crop.mjs`，离线，不需要设备）：以关键帧库留存帧为  数据集、网格 ROI 批量跑 `tpl_crop`，输出 snap 触发率、**snap 真起作用率**（最终框≠原宽松框）、**塌陷率**、
  自匹配位置正确率、得分/评估次数/耗时分布，按帧分组汇总，可 `--json` / `--out` 落盘；
  `--cases <json>` 可换成**用例文件模式**（真实 UI 目标 + 同一元素的多档余量）。
  配套 `tpl_crop` 新增 `snapTol?` / `snapFrac?` **测量用覆盖**（默认仍是生产常数，行为不变）——定标靠 A/B。
  第一批数据（36 例网格）结论：默认常数在位置正确率上优于"更敏感"档（91.7% vs 83.3%），
  **塌陷是症状不是失败**；第二批（15 例真实 UI 目标）结论：位置正确 14/15、**框每边留 6–10px 最稳**，
  余量给到元素尺寸 60–80% 时 snap 会偏而 `positionOk` 不报警。详见 roadmap.local.md 第八/十五轮。
- 新单测 `test/unit-crop-kf.mjs`（7 条）：库帧三重校验（文件在 / sha256 对 / 像素尺寸与库记录一致）、
  L2 出处字段与白名单（整条库记录递进来也不带设备来源）。
- 新验收 `npm run accept:crop`（`scripts/accept-crop-fromkf.mjs`，26 条，**离线不需要设备**）：
  库帧裁剪、出处落盘、L0 不可变、空间比对如实为 null、替换与尺寸不符各自拒绝、CLI 一行命令走通。
  该脚本需 maa-node 加载资源，不进 CI（与 `accept` 同属需要原生绑定的验收）。

### 新增（首批实现）

- **daemon + 客户端 + CLI 三件套**：常驻 daemon 持有 Controller / Resource / Tasker 与连续帧流
  （fps / scale / maxFrames 可调）、环形缓冲与原生日志环，JSON 行协议不绑定宿主；可复用客户端
  `maafw-live/client`（spawn、应答配对、超时硬杀自愈）；确定性 CLI 输出稳定 JSON 信封（`--json`）
- **变化检测**：分块亮度差 + 全局位差率双阈值，change / stable 事件按帧序对齐；`calibrate` 静止
  画面定噪声地板，推荐 blockThresh / changeGlobal
- **观测与像素按需取用**：帧元数据先行，`frame` 按 seq / ROI（控制器分辨率坐标，按该帧捕获时
  尺寸换算）精确取图；像素默认不出 daemon，纯文本模型可用
- **运行与输入**：`run` 运行 pipeline（项目模式合成 pipeline_override 四级链，`--timeout 0`
  不自动停，任务级 `record.ok` 定退出码，节点事件按帧序对齐）；`stop`；输入注入十原语
  （click / swipe / key / keys / press / dbclick / scroll / move / text，经 maafw 控制器本体，
  动作边界帧自动入 L0 锚区）
- **识别实测**：`reco` 子进程隔离单测（`--param` / `--sweep` 阈值扫描、`--node` V1/V2 整节点
  透传、`--act` 识别拿框 → 真机执行动作半链路）；`color` 探色；`crop` 模板裁剪（snap 收紧 +
  同帧自匹配逐边精修 + 跨帧验证，位置正确优先于得分）；`annotate` 轻量 SoM 候选区域编号回画；
  `timing` 实测节点时长与稳定时间反推 timeout / wait_freezes / delay 建议（`--runs` 取 P50/P95
  分布）
- **关键帧留存契约 v0**：L0 原图缓存（滚动区 + 锚区、字节配额）、输入 / run 边界帧自动入锚区、
  `kf promote` 升格本地库（捕获身份固定、幂等重试、sha256 校验、磁盘配额）、`kf:` 引用离线解析；
  契约与验收记录见 `docs/keyframe-retention-contract-v0.md`
- **interface.json（ProjectInterface v2）解析**：控制器规划（控制器类型 / 窗口匹配 / 截图与输入
  方法 / 识别缩放）、资源路径四级 override 链、import 合并、preset 默认值；**agent 完整桥接**
  （项目声明 agent 时 run 自动 spawn agent 子进程并经 maa.Client 接入，maa-node 与 agent 侧
  maa 库须同版本）
- **测试面**：纯函数单测（变化检测 / L0 淘汰 / snap 收紧 / SoM 候选 / interface 链 / 库配额 /
  timing 分布）、装配级回归 `npm run verify`（断言 stdout / stderr / 退出码外部契约）、离线与
  模拟器两套契约验收脚本
- **发布流程**（对齐 create-maa-project / MaaEvidenceKit）：本 CHANGELOG 为 release notes 唯一
  来源；`RELEASING.md` 记录流程；`.github/workflows/ci.yml` 跑 push / PR 回归；tag 触发
  `.github/workflows/release.yml` 校验（tag 与 package.json 版本一致、CHANGELOG 段落存在、全量
  回归、npm pack）后创建 GitHub Release——notes 由 `scripts/release-notes.mjs` 从 tag 树的
  CHANGELOG 提取，tarball 挂为附件。全程只用内置 `GITHUB_TOKEN`，无凭据配置，不经 npm registry

### 修复（发布前对账）

- 退出码 **130（用户中断）删除**：仅有常量声明、无信号发射点（Ctrl-C 由 shell 兜底）。下游不应
  再写 130 分支
- README 退出码表第 3 行只列真实触发条件：「校验不通过 / 存在待处理项」在本仓库无生产者。现列：
  run 的调用级失败（未连接 / 资源缺失 / 已有任务在跑）、reco 识别未命中（含 `--act` 单测失败）、
  crop / color / annotate / calibrate 的失败或警告、kf manifest / promote 失败、device 未发现
  设备。1 与 3 的核心区分不变：1 = 没跑成（含任务失败 `record.ok=false`），3 = 跑成了但有问题
- `--help` 删除过期路线图：timing 与关键帧留存均已实现却被列为「尚未实现」。help 只描述现状
- `docs/daemon-protocol.md` 与实现对齐（该文件是下游引用的唯一协议出处）：
  - `run` 的 `timeoutMs` 硬上限残留（≤300000）改为真实语义：缺省 30000、下限 500、`0` 不自动停
  - `input` 补全 10 种 kind（此前缺 dbclick / press / keys / scroll / move）与 `retention` 返回
    （动作边界帧，自动入 L0 锚区）
  - `reco_test` 补 `node` / `act` / `templateImage` 参数与 `act` 的返回形状
  - `frame_get` 返回补 `ctrlW/ctrlH`，并注明 `w/h` 是缓冲小图尺寸
  - 补 6 个从未入表的命令：`l0_status`、`kf_promote`、`tpl_crop`、`color_probe`、`annotate`、
    `calibrate`（含 kf promote 语义：身份接受时固定、L0 淘汰即失败、重试幂等）

### 变更（首批）

- `--no-interactive` 与 `--yes` 措辞降级：两者当前均无门控（本工具没有交互式提问与确认步骤），
  照传即可——保留解析是防后续版本引入交互时挂住自动化调用
- 许可证 BSD-3-Clause → **MIT**，并补上此前缺失的 LICENSE 文件（快照只有 package.json 声明、
  无许可文本）；去掉的仅是「不得用作者名义背书」条，对下游使用无影响
- 本地工作区文档移出 `docs/`（根目录 `roadmap.local.md`，入 `.gitignore`）：`files` 白名单目录
  会压过 ignore 规则，留在 `docs/` 内会进 npm 包

[Unreleased]: https://github.com/Windsland52/maafw-live/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/Windsland52/maafw-live/releases/tag/v0.5.0
[0.4.0]: https://github.com/Windsland52/maafw-live/releases/tag/v0.4.0
[0.3.0]: https://github.com/Windsland52/maafw-live/releases/tag/v0.3.0
[0.2.0]: https://github.com/Windsland52/maafw-live/releases/tag/v0.2.0
[0.1.1]: https://github.com/Windsland52/maafw-live/releases/tag/v0.1.1
[0.1.0]: https://github.com/Windsland52/maafw-live/releases/tag/v0.1.0
