# daemon 协议（maafw-live core）

这份文档是**为了被复用而存在**的：任何宿主（编辑器插件、自动化平台、CI 脚本、
其他语言写的壳）都可以直接跟这个 daemon 说话，而不必依赖本仓库的 CLI 或 TypeScript 客户端。

实现：`src/daemon/framed.mjs`（随包发布为 `lib/daemon/framed.mjs`）。
客户端参考实现：`src/client/daemon.ts`（`@windsland52/maafw-live/client` 导出）。

## 传输

    node <daemon>/framed.mjs --child

- **stdin**：每行一条 JSON 请求 `{ id, cmd, ...args }`。
- **stdout**：每行一条 JSON 消息（见下）。**非 JSON 行不是错误**——它是 maa 框架的原生日志，
  逐行收进日志环（识别失败的根因常常只在这里出现）。
- **stderr**：同样是原生日志。两边的 MuMu 触点坐标行都不收。
- 不带 `--child` 时该模块无副作用，可直接 import（`__test` 导出纯函数用于无设备回归）。

一进程一会话：**一个 daemon 子进程 = 一个设备会话**（一个 Controller + Tasker + 帧流）。
Resource 不是会话态：每次 `run` / `reco_test --act` 都按本次声明的资源来源新建，加载完的旧句柄
会被销毁——同一份 Resource 上反复 `post_bundle` 是叠加语义，留着它会让下一次命令带着上一轮的 bundle 跑。
同一台设备同一时刻只允许一个所有者；需要多设备就起多个子进程，但占用规则由调用方负责。

daemon 本身没有会话管理命令：`--session` / 命名会话是 CLI 客户端层的复用机制（把命令 argv 转发给常驻
`repl`，再由同一个 daemon 执行），不改变本文件任何一个 `cmd` 或参数。

## 消息

| 形状 | 方向 | 含义 |
|---|---|---|
| `{ id, cmd, ...args }` | 调用方 → daemon | 请求；`id` 由调用方自增，`-1` 可作一次性通知 |
| `{ kind:'reply', id, ok, data }` | daemon → 调用方 | 应答成功 |
| `{ kind:'reply', id, ok:false, error }` | daemon → 调用方 | 命令在 daemon 侧**抛异常**（客户端 `call` 会 reject）；**业务失败通常是外层 `ok:true` + 回执 `data.ok:false`**（各命令在回执里自述 error），消费方按 `data.ok` 判业务结果，别把外层 `ok` 当结论 |
| `{ kind:'frame', meta, preview? }` | daemon → 调用方 | 每接受一帧的元数据；`preview` 是预览帧 PNG 路径 |
| `{ kind:'event', ev }` | daemon → 调用方 | 画面变化/稳定事件与 Tasker 节点消息（按帧序对齐） |
| `{ kind:'stream_error', error }` | daemon → 调用方 | 帧流这一拍截图失败（设备掉线等）；流不停，每秒重试一次，连续失败次数看 `stream_status` |
| `{ kind:'stream_stopped', reason }` | daemon → 调用方 | daemon 主动停流（控制器被销毁，如 `connect` 重建）：流已不在跑，要看帧得重新 `stream_start` |

`meta` 至少含 `seq`（帧序，单调递增）、`t`（毫秒时间戳）；差异检测命中时含 `diff`。
`ev.type` 取值：`change` / `stable`（画面）、`run`（节点级消息，含 `node`、`msg`、`id`）。

**像素默认不出 daemon。** 调用方先拿 `frame` 元数据，需要画面时再用 `frame_get` 精确取
（可带 `roi`）。这条是为了让 LLM 的上下文不被像素挤爆，也是面板与模型共用同一份缓冲的原因。

## 命令

| cmd | 参数 | 返回要点 |
|---|---|---|
| `ping` | — | `{ ok, t }`；无状态活性探针：客户端调用超时后先问它——能应答 = 事件循环没死、只是那条调用慢（只失败该次调用，不杀进程），无应答才按卡死硬杀重生。复用宿主做活性探测请用这条，别借 `probe`（设备扫描）或 `run_stop`（有副作用） |
| `init` | `runDir`、`kfQuotaBytes?`（字节，>0 生效；缺省 1GiB，env `MAAFW_KF_QUOTA_BYTES` 亦可覆盖；env `MAAFW_NOTIFY_DUMP=<file>` 把框架原始通知逐行 JSON 落盘，用于诊断"记录字段到底是谁填的"，默认关） | `{ ok, previewPath, daemonId, framesDir, kfQuota }`；设定预览帧落盘路径与关键帧库磁盘配额。应在 spawn 后立刻发一次——本仓客户端把它当**握手**（`client.init()`）：回执里的 framesDir / daemonId / kfQuota 对宿主可见，无应答或失败会如实回报并进错误环，不再被静默丢弃 |
| `probe` | — | `{ version, adb, win32, errors[] }`：绑定版本与设备发现数 |
| `screencap_probe` | `intervalMs?`（500–20000，默认 3000）、`occluded?`（用户声明"窗口被完全盖住"） | `{ ok, intervalMs, first{ok,w,h,hash,mean,error}, second, changed, verdict, note, occluded }`；两次 `post_screencap` 比 `blockHash` 与亮度。`verdict`：`changing`（像素在变——`occluded:true` 时即"后台可截"，A 路前提）、`static`（像素静止：目标停渲染或恰好没动）、`black`（近全黑：截图方法不兼容，换 `win32.screencap`）、`error`（`post_screencap` 抛错/空）。探针不验"是否真的遮挡"——`occluded` 如实回传用户声明（默认 `null`），判据只在遮挡态成立 |
| `device_list` | `kind: all\|adb\|win32` | 设备数组：`{ kind, id, name, cls?, adbPath? }`；只发现 adb/win32（macos/playcover/linux 没有自动发现，靠 `connect` 的 target/config 显式指定） |
| `connect` | `kind: adb\|win32\|gamepad\|playcover\|macos\|linux`（playcover/macos 仅 macOS，linux 仅 Linux），`target`（adb 地址 / win32·gamepad hwnd·窗口标题·类名 / playcover `<address>/<BundleId>`（BundleId 如 `com.playgame.app`，PI 缺省地址 `localhost:1717`）/ macos 窗口 id·标题 / linux config JSON；`device_list` 只枚举 adb/win32，macos/playcover/linux 没有自动发现，必须显式给 target/config），可选 `screencap`/`mouse`/`keyboard`/`input`/`gamepadType`/`macosTitleRegex`（枚举名；`screencap` 用于 win32/gamepad/macos，`mouse`/`keyboard` 仅 win32，`input` 仅 macos（`MacOSInputMethod` 表，缺省 `GlobalEvent`），`gamepadType` 仅 gamepad（`Xbox360`/`DualShock4`，`DS4` 映射 `DualShock4`），`macosTitleRegex` 仅 macos——PI `macos.title_regex`，daemon 侧 `MacOSController.find()` 按正则选窗）、`uuid?`/`address?`（playcover：BundleId 与服务地址，缺省 `maa.playcover` / `localhost:1717`，不给 target 也按缺省构造）、`agent?`（adb：MaaAgentBinary 路径，maa-node 可选第 6 参）、`linuxDecl?`/`linux?`（linux 声明式 config：interface.json linux{} + 用户字段，daemon 按 maa-support/MXU 规则组 JSON——方法名转数值、缺省 Wlr/Wlr、Wlr 必填 `wlr_socket_path`、`pipewire_source:Portal` 拒绝）、`config?`（linux，等价于 target 的 JSON），可选 `shortSide`/`longSide`/`rawSize`/`expand`（**display_* 互斥**：rawSize / expand / longSide / shortSide 只允许给一个，MXU DisplayOptions.validate 同款规则，多给直接拒）。<br>**gamepad 可不配图**：不给 target 且没有可选窗口时 `GamepadController` 以 `hwnd:null` 构造（仅虚拟手柄输入、不截图），给 target 没匹配上仍报错 | `{ ok, session, streamStopped? }`；`session` 含 `kind/target/name/cls/method/resolution/warns`。**会先销毁已有 Controller**——因此若上一轮在跑帧流，本次连接会**显式停掉它并回 `streamStopped:true`**，同时向订阅者推一条 `stream_stopped`（要看帧就重新 `stream_start`；旧行为是流循环静默死掉而状态仍报"在跑"）；连接失败（`post_connection` 非成功）回 `data.ok:false` 的 `{ok:false,error}`，不登记控制器/会话 |
| `disconnect` | — | `{ ok }`；停流、销毁 Tasker/Controller。adb 的 destroy 偶发阻塞 → 客户端超时后硬杀自愈 |
| `screencap` | `out` | `{ ok, path, bytes, w, h, seq }` 或 `{ ok:false, error }`。截图失败一律报错、不产生 `seq`：绑定在失败时仍会给出缓存的上一张图，daemon 不把它当新帧（帧流、`calibrate`、`screencap_probe` 同） |
| `stream_start` | `fps`(1-30)、`scale`(160-1280)、`maxFrames`(20-600)；可选 `l0Roll`/`l0Anchor`/`l0Bytes`/`blockThresh`/`changeGlobal`（L0 与变化检测调优） | `{ ok, fps, scale, maxFrames }` |
| `stream_stop` / `stream_status` | — | 状态含 `running, fps, scale, maxFrames, seq, ring, events, full, session, failStreak, lastError`；`failStreak` 是当前连续截图失败次数（成功一次即清零），`lastError` 是最近一次失败原因，停流后两者都清空。帧流在上一帧完全没变（含局部）时降到 1 秒一帧，有 `wait` 在等时不降 |
| `events_list` | `since?`（只取 `seq > since` 的事件）、`limit?`（只取尾部，默认 20） | `{ ok, total, matched, cap, truncated, events[] }`；事件环活在 daemon 里，而一次性 CLI 退出即断连——所以由 daemon 按需吐出（与 REPL 的 `events` 是同一份 `S.events`，上限 1200 条）。`total` 是环内总数、`matched` 是 `since` 过滤后的条数、`truncated` 表示被 `limit` 截过（只截尾部）；`events[].frame` 是画面锚点（`{seq, retained: 'l0'\|'gone', source?, w?, h?}`；`l0` 时带尺寸、`gone` 时只有 seq），据此再 `frame_get`。CLI `maafw-live events` 走这条命令 |
| `frame_get` | `seq?`（缺省最新）、`roi?: [x,y,w,h]`、`out?`、**`src?: auto\|full\|ring`**（缺省 `auto`） | `{ ok, path, bytes, w, h, seq, t, diff, ctrlW, ctrlH, source, sourceResolution, degraded, requested?, warn? }`。`seq` 滚出环形缓冲但原图还在 L0（`l0_status` 里列着、事件锚点为 `l0`）时同样能取，此时 `diff` 为 `null`。`roi` 是**控制器分辨率坐标**，与 pipeline 里的 roi 同空间。<br>**带 `roi` 时**：`auto` 先从该 seq 的 L0 全分辨率原图 1:1 裁（`source:"l0-full"`、`sourceResolution:1`），L0 已淘汰才退环形缓冲小图（`source:"l1-ring"`）并**附 warn**；`full` 只要原图，淘汰即报错——**绝不拿一张缩小图冒充**；`ring` 强制小图（显式选择，不附警告）。<br>**不带 `roi`（整帧）时**：**只有显式 `full` 才是 L0 原图**；`auto` / `ring` 一律给环形缓冲那一帧（既有契约，`sourceResolution` 如实标注）——整帧小图是缺省行为而非降级，**不警告、不判 findings**，否则最普通的 `frame get`（不带 roi）会时不时退 3。<br>**`degraded`** 是**相对"调用方要什么"**的判断，不是"分辨率 < 1"：带 `roi` 的 `auto` 退成小图才算降级（`true` + warn，CLI 退出 3）；显式 `ring` 与整帧小图都是预期行为（`false`）。消费方按这个字段决定要不要报警，别拿 `sourceResolution` 自己反推。<br>**⚠ 行为变更（0.2.0 → 未发布）**：**仅**带 `roi` 的缺省路径由"必走 L1 小图"变为"有 L0 就用控制器分辨率原图"；不带 `roi` 的整帧行为**未变**。依赖 `w/h` 恒为小图尺寸的消费方请显式传 `src=ring`，或改读 `sourceResolution` |
| `frame_diff` | `a`、`b`（两个缓冲 seq）、`rois: [[x,y,w,h],…]`（控制器分辨率） | `{ ok, a, b, dtMs, rois[{roi,meanDiff,maxDiff,pixels}], ranked, sourceResolution, note }`。**回答"这一步究竟改了哪几块 / 哪几格"**——帧流事件只给整帧 bbox，而离散网格（棋盘 / 背包 / 技能格）要的是每格变了多少。`ranked` 按 `meanDiff` 降序给 roi；`meanDiff` 是 0..255 的平均亮度差，**判"变了/没变"的闸门要先用静止画面实测**（同 calibrate 的思路），不当普适常数用 |
| `wait` | `mode: stable\|change`、`timeout?`（ms，200–120000，默认 10000）、`quiet?`（ms，默认 600）、`roi?`、`threshold?`（默认 3） | `{ ok, mode, satisfied, waitedMs, seq, quietMs, roi?, threshold?, lastRoiMeanDiff?, warn? }`。**状态谓词：等到条件成立再往下读，取代调用方硬睡时钟**。判据复用帧流同一套（`change` 事件 + 可选 ROI 内逐帧均值差 `>= threshold` 记为"在动"），不另立阈值口径。**`stable` 只看命令开始后的新帧**：它们跨满 `quietMs` 且期间没动过才成立，所以至少要等 `quietMs`。**超时不是命令失败**：`ok:true` + `satisfied:false`（CLI 退出码 3）——"没等到"是观测结果。帧流没在跑、中途停过（包括停了又起）、或连续截图失败时**直接报错**（`ok:false`），不空转到超时再给"画面持续变化"这种假原因——先 `stream_start`。`change` 的回看窗口含命令开始前 `quietMs` 内的事件，所以紧接 `click` 之后的 `wait change` 可能秒满足——它说的是"**动了**"，不说明"到了目标界面"；到了哪一屏要用识别或留存帧复核 |
| `l0_status` | — | `{ ok, seq, roll, anchor, bytes, framesDir, library }`：L0 滚动区/锚区条目与字节用量（两区共享帧只计一次）、关键帧库用量与配额 |
| `kf_promote` | `seq`（数字）或 `latest:true` | `{ ok, id, record, path, sha256, idempotent? }`；捕获身份在接受请求时固定，L0 已淘汰则失败（不改取新帧冒充）；同一捕获重试幂等返回原对象。契约见 [keyframe-retention-contract-v0.md](keyframe-retention-contract-v0.md) |
| `tpl_crop` | `roi:[x,y,w,h]` 或 `point:[x,y]` + `pad?`、`resourceDir`（自匹配要加载资源）、`seq?`（缺省最新一帧的 L0 原图，已被字节预算淘汰则报错，不用更早的帧顶替）、**`kfSource?`**（关键帧库留存帧：`{id,path,sha256,ctrlW,ctrlH,captureSeq,capturedAt}`，与 `seq` 二选一）、`out?`、`cross?`（`false` 关跨帧验证；库帧路径缺省关，`true` 才做）、`prov?`（`false` 不写 L2 出处侧车）、**`provOut?`**（出处侧车改写到该目录下、保持同名；缺省写在模板旁——用于"模板进资源包、出处留包外"的项目，此时不变量是同一相对路径而非同一目录）、**`keepSource?`**（热缓存路径下，把**本次裁剪实际用的那一帧**升格进关键帧库，出处随即带上可复核的 `kf:` 身份；不取最新帧。来源本就是 `kfSource` 时无意义）、**`snapTol?`/`snapFrac?`**（snap 收紧阈值的**测量用覆盖**，默认即生产常数 90 / 0.12；定标时 A/B 用）、**`edge?`**（**边缘收紧那一路，默认 `false`**：`true` 时把"局部对比度"判据也放进候选池，常数可再覆盖 `edgeZ?`（环上对比度 p90 的倍数，默认 2）/`edgeMin?`（绝对地板，默认 24）/`edgeFrac?`（行/列命中比例门槛，默认 0.02）。**定标结论：不采用为默认**——在 `scripts/truth/1999-720p.json`（12 例）上它单独用 IoU 均值只有 0.50–0.59，而背景差分是 0.804；边缘判据找到的是**元素内部结构**（文字笔画/图标细节）而不是元素范围，所以"取更紧者"会把框收进元素内部（实测 0005 物品卡片 0.866 → 0.449，严口径 precision 91.7% → 83.3%）。旋钮留着是为了可复跑这张对照表） | `{ ok, path, seq, source, provPath, provenance, spaceCheck, box, loose, tighten, snapped, score, positionOk, selfMatchBox?, cross?, tries, w, h, ctrlW, ctrlH, keptSource?, warn?, warns? }`；snap 收紧 + 同帧自匹配逐边精修，判据**位置正确优先于得分**（纯色模板的 CCOEFF_NORMED 得分是噪声）。`kfSource` 路径**不需要设备**，裁剪前校 sha256 与像素尺寸（不符即拒），`seq` 为 `null`；`source.kind` 是 `kf` / `l0-cache`；`spaceCheck` 是源帧空间与当前控制器尺寸的比对（未连接时为 `{current:null,match:null}`）；`provenance` 同时写 `<out>.prov.json`（契约 §5）。**`tighten`** 是贴合度信号：`{from:[w,h], to:[w,h], areaRatio, grew, looseMatch?}`——`grew:true` 表示"收紧反而放大"（背景差分没收到元素边界，留白仍在）并会带一条警告；`looseMatch` 是宽松框自己的自匹配结果，**有才带**（池内提前命中就会跳过它）。**别拿"宽松框 vs 最终框的得分"判贴合度**：自匹配是自洽指标，实测同一元素在 40×61 / 80×80 / 120×120 三种窗口下都是 1.0 且都落回自己——几何比例才分辨得出 |
| `color_probe` | `roi?: [x,y,w,h]`（控制器分辨率，缺省全帧）、`seq?` | `{ ok, seq, roi?, pixelRoi, count, mean, hsv, dominant, space }` |
| `annotate` | `resourceDir?`（OCR 候选源需要）、`seq?`（会话内环）、**`kfSource?`**（关键帧库留存帧，与 `seq` 二选一：控制器分辨率、**不需要设备**）、`out?`、**`roi?: [x,y,w,h]`**（只保留落在该区域内的候选，**在取上限之前过滤**——区域内的候选只跟自己竞争）、**`somScale?: full\|small`**（检测面；缺省 `full`）、**`somLimit?`/`somMaxAreaRatio?`/`somEdgeZ?`/`somEdgeMin?`/`somIoU?`**（候选上限、巨框剔除阈值、边缘 z 门槛、边缘绝对地板、合并 IoU 的**测量用覆盖**，默认 30 / 0.12 / 1.2 / 2000 / 0.6）、**`emitCrops?: <dir>`**（每个进表候选从 work 图批量切 PNG + 写 `.prov.json`；出处复用 L2 契约，`selfMatch:null`——这是批量出图不是"选号并验证"，要自匹配仍走正式 `tpl_crop`） | `{ ok, out, seq, source, detectionSource, count, limit, mergedTotal, sources, filtered, availability, sourcesUnavailable?, emitted?:{dir,count,files[]}, small, ctrl, candidates[] }`；候选 = OCR / 连通域 / 边缘密度 / diff 区域（IoU>0.6 去重合并），`candidates[].ctrl` 是控制器坐标，另带 `areaRatio`（控制器空间面积占比，供排序：越小越像小按钮）与 OCR 的 `score`。<br>**检测面分辨率决定小目标能不能被找到**：缺省优先用同一 seq 的 **L0 全分辨率原图**做检测（`detectionSource:"l0-full"`），L0 已淘汰才退降级小图（`"l1-ring"` + `source.degraded` 与说明）。**为什么必须这样**：实测主页面顶部一个 42×55 的图标，在 480 宽的 L1 上四个源一个都没探到（合并池仅 30 条、零截断却仍然没有它），在 1280 宽原图上连通域一次就命中——**漏报的根因是分辨率，不是上限**。代价是耗时上升（单次约 20–40 秒），要旧行为给 `somScale:"small"`。<br>**上限截断按横向分带轮转，带内再按来源轮转**（旧行为是带内保持源优先级，OCR 几十条会把 conn/edge 挤光，而图标类目标恰多来自 conn/edge）。`mergedTotal` 是去重后的真实规模，与 `count` 不等即表示有截断。`filtered` 是被门槛拒掉的计数（`conn: {passed,tooSmall,tooLarge,tooNarrow}`、`edge: {passed,belowZ,belowMin,singleBlock}`）。<br>**`availability` 是"看起来有结果 ≠ 有结果"的护栏**：`{limit, mergedTotal, truncated, dropped:{tooSmall,tooBig,duplicated}, maxAreaRatio, roi?, byBand[{band,yFrom,yTo,inPool,inTable}], outResolution, detectionResolution}`——分带三列一起读才分得清"这一带真没有"与"这一带被门槛/上限拿掉了"。**注意 `tooSmall` 的 8px 门槛在检测面空间**：检测面从 480 升到 1280 后，同一门槛在控制器空间相当于松了约 2.7×，跨检测面的 `dropped`/`filtered` 数字不可直接比（`detectionResolution` 就是用来对冲这件事的）。库帧路径 `seq` 为 `null`、`small` 与 `ctrl` 同为帧尺寸（换算系数 1），且 **diff 源不可用**（没有会话事件，如实报在 `sourcesUnavailable`，不拿别的区域顶替） |
| `calibrate` | `frames?`（6-60，默认 24）、`interval?`（ms，默认 300） | `{ ok, frames, block, global, recommended{blockThresh,changeGlobal}, apply, warn? }`；静止画面定噪声地板 |
| `run` | `entry`、`resourceDir` 或 `resourceDirs[]`、`override?`、`agents?`（PI 声明的 agent 桥接）、**`allowNoAgent?`**（`true` = agent 连不上也照跑，缺省不提交任务）、`timeoutMs?`（缺省 30000，下限 500；`0` = 不自动 `post_stop`，停止权交调用方）、**`hostRunId?`**（host 在 `ensureSession` 期间分配的取消身份：此前 `run_stop` 带同一 id 则本次不再 `post_task`）。**daemon 只执行任务时限**：`0` 只表示任务不自动停，daemon 不会因为调用方等得久就停止任务；客户端最多等多久（例如 CLI `run --timeout 0` 的 24h 等待上限；会话转发另加 IPC / 启动余量）是调用方行为，不是本命令的回执语义 | `{ ok, record }`。**没提交任务的失败是 `ok:false` + `code`、没有 `record`**：`RESOURCE_LOAD`（资源链某段加载失败，`reco_test` 同；`error` 点名第几段，6.x 绑定还给文件 / 节点 / 字段，结构化在 `errors[]`）、`AGENT_CONNECT`（agent 起不来、握手超时，或提交前已退出）、`AGENT_VERSION_MISMATCH`（握手被拒，`error` 写明两边版本）、`TASK_REJECTED`（框架没有接受任务）、`RUN_BUSY`（已有任务，或上一个任务的动作还没停下；`input`、`connect`、`reco_test` 的 `act` 同）。给了 `allowNoAgent` 时 agent 失败记在 `record.agent = {ok:false, code, error}`。<br>`record.stopReason` 为 `timeout`（任务时限到了自己 `post_stop`）、`run_stop`（调用方停止，含准备阶段未 `post_task`）、`cancelled`（任务内部自己停的，如自定义动作 `post_stop`）或未停止时为 `null`。被停止的任务 `status` 在 6.x 是 `6000`、5.x 是 `0`，判断停止看 `stopped` / `stopReason`。停止后会等正在执行的动作收尾（最多 10 秒）再返回；到时仍没结束则 `record.stillRunning:true`，它真正停下前上述命令都返回 `RUN_BUSY`。CLI 结论词「超时截断」只认 `stopReason=timeout`，不凭 `durationMs ≥ timeoutMs` 臆断。`record.nodes[]` 含每节点 `id/name/nameSource/status/ms/seq/msgs`（`status` 取 `running` / `ok` / `fail` / `cancelled`；6.x 外部停止的节点为 `cancelled`）+ **`reco`/`action`**（框架 `reco_details`/`action_details` 的透出，有才带）：`reco` = `{name,algorithm,hit,box:[x,y,w,h],score?}`（识别框，`hit:false` 也要如实带出——miss 是结论性证据），`action` = `{name,action,success,box:[x,y,w,h]}`（动作落点框），`frameSeq` = 该节点结束帧的锚区 seq（**按节点留帧**：节点结束时读 `cached_image` 入锚区；画面与上一张已留帧相同（blockHash 去重，hashDist<0.02）就跳过——此时没有 `frameSeq`，消费方按"有才读"）。`startSeq/endSeq` 用于把节点事件对回帧序，`record.retention` 是任务边界帧。**`baseline`/`space` 落账**：`baseline` = 控制器交付帧的短边（`min(space)`，跨项目迁移时与计划 `baseline` 不一致即拒——trace 契约 §meta 的同一条），`space` = `{w,h}` 控制器实际分辨率。`name` 取自框架的 `node_details.name`（`nameSource: "node_details"` = 权威）；框架在 `PipelineNode.*` 顶层填的是**任务入口名**，所以完成前该字段可能是 `entry` 兜底值（`nameSource: "entry"` = 未确认，此时别拿它当"跑了哪个节点"）。`record.nextCandidates` 是框架本轮**宣布过的候选序列**（`{seq, name, polls, jumpBack?, anchor?}`，连续重复折叠成 `polls` 计数，上限 50 条；`nextCandidateCount` 是公告总次数）——分支可见性用它，配合节点名即可还原"轮询了哪些出口、最后走了哪个"。超时内置 `post_stop`，防 JumpBack 死循环 |
| `run_stop` | `hostRunId?`（取消 host 侧尚未提交的那次 `run`；缺省只停 daemon 已分配的 `runId`） | `{ ok }` |
| `input` | `kind: click\|dbclick\|press\|swipe\|key\|keys\|scroll\|move\|text\|app\|touch_down\|touch_move\|touch_up` + 对应参数（见下） + **`expectSeq?`/`expectFrame?`（帧身份守卫，`click` 用）** | `{ ok, kind, ms, retention, path?, viaCount?, stepMs? }`。动作前后各抓一次，`retention.before` 和 `retention.after` 分别记录抓帧结果，可含 `seq` 和 `file`。附件写入 `runDir/action-frames/`，用 daemon ID、帧号和阶段区分，保留 24 小时，不占 kf 配额。控制器的每步输入在 `job.wait()` 后检查状态，失败返回 `ok:false`、`code:'INPUT_FAILED'`、`step`、`status`、`failures[]` 和可用的边界帧，CLI 退出 1。<br>常驻会话中的 `click` 可指定 `expectSeq` 或 `expectFrame`。`expectSeq` 先在当前连接的 L0 中固定所见帧，再与动作前新截图逐像素比较 RGB 和尺寸。`expectFrame` 对比 `frame get` 返回的 64 位二进制 `frameHash` 与新截图的分块明暗哈希，仅作近似判断。同时指定时两项都要通过。无可用原图、截图失败、连接切换或校验不符均拒发，返回 `ok:false` 和 `code:'EXPECT_FAILED'`，CLI 退出 3。CLI 拒绝非法帧号或哈希值，退出 2。 |
| `reco_test` | `resourceDir`（单包）或 **`resourceDirs[]`**（整条资源链：interface.json 的 `resource.path[]` 按声明序叠加 + 控制器 `attach_resource_path`；`reco --project` 发的就是它）、`type`、`image` / `seq` / **`kfSource?`**（关键帧库留存帧：`{id,path,sha256,ctrlW,ctrlH,captureSeq,capturedAt}`，控制器分辨率、**不需要设备**，与 `image`/`seq` 三选一）、`param?`、`sweep?{key,min,max,step}`、`node?`（整节点 JSON 透传，V1/V2 由框架解析）、**`nodeName?`**（按资源里的**原名**跑，与 `node` 互斥；dump 只进回执、不参与识别）、`act?`（配 `node`：识别拿框 → 真机执行动作半）、`templateImage?`（调用方裁好的模板，不写资源目录）、**`budgetMs?`**（父层扣过准备/收尾余量后的子进程预算，ms；daemon 再与自身 `recoChildBudget`（按用例数 90s–120s）取较小值，启动子进程前再扣本请求已耗时，不设 1s 地板；NaN / `<=0` / 超过 2^31−1 一律拒绝）、**`candidates?: [[x,y,w,h],…]`**（候选 ROI 集合：每例换一个 roi 跑同一条识别，`roi-compare` 走的就是这条；与 `sweep` **互斥**——sweep 是"同键换值"、candidates 是"逐例换 roi"，同给会静默丢候选，所以直接报错；**`node`/`nodeName` 与 `candidates`/`sweep` 同给同样互斥**——整条节点路径有自己完整的 param，没有"逐例换值"的位置） | `{ ok, type, meta, results[], resource:{dirs}, layer:'resource' }`；`nodeName` 路径另带 `nodeName` 与 `nodeDump`（资源合并后的 DumpTask，只给人看）。`meta.source` 是 kf ID / 文件路径（库帧路径如实报 kf 身份）；`seq` 路径为 `l0-full` 或 `l1-ring`：**优先用该帧的 L0 原图**（`roi` 与命中框都是控制器坐标），原图淘汰后使用环形缓冲（`meta.source:"l1-ring"`）。仅在缓冲帧尺寸与捕获时不同的情况下返回 `meta.degraded:true` 并带 `warn`——模板与 roi 都对不上比例，未命中不说明问题。`act` 时含 `reco/action/stage/retention`。除 `act` 外在**一次性子进程**里执行：beta 绑定遇到无效模板会原生崩溃，子进程炸掉只损失一次测试。`nodeName` 查无此节点 → `ok:false, code:'NODE_MISSING'`（回执带 `candidates[]`：按编辑距离给最接近的资源节点名）；识别是 `Custom` → `ok:false, code:'CUSTOM_NODE'`（本通道不桥接 agent 子进程，别当成 miss）。**识别跑了但一个置信度都没带回来**（`results[].detail.detail.best` 空、`all` 为空）与"分数低的未命中"是两种形态：前者是模板/资源当时读不到，别当画面不匹配处置 |
| `shutdown` | — | 停流 + 断开 + 退出进程；回执 `{ ok:true }` **先落地再退**（`process.exit` 不冲 stdout，而调用方在等这条应答） |

`input` 的参数：`click{x,y,contact?,pressure?}`、`dbclick{x,y,gap?}`、`press{x,y,duration?,contact?,pressure?}`、
`swipe{x1,y1,x2,y2,duration?,contact?,pressure?,via?}`、`key{code}`（Android KeyEvent 码）、
`keys{codes,hold?}`（数组或逗号/加号分隔）、`scroll{dx,dy}`（格数，建议 120 的倍数）、
`move{dx,dy}`（相对移动，Win32/MacOS）、`text{text}`、`app{action:start\|stop,intent}`、
`touch_down{x,y,contact?,pressure?}` / `touch_move{x,y,contact?,pressure?}` / `touch_up{contact?}`。
全部经 maafw 控制器本体注入，不直接调 adb。

**`swipe` 的 `via`**：中途路径点（`[[x,y],…]` 或 `"x,y;x,y"`）。给了它就走
`touch_down → 逐点 touch_move → touch_up`，也就是**一条笔画画出折线**（回执带 `path`/`viaCount`/`stepMs`）；
不给则走原生 `post_swipe`（只有两个端点，只能画直线）。**为什么需要**：连线 / 谱曲 / 拖拽排序这类玩法
要求"按住 → 经过若干点 → 抬起"，且**中途不能抬手**——一旦抬手就是新笔画，很多玩法会把新笔画当成
另一次操作或直接静默忽略。需要跨多条命令维持同一次按压时，用裸原语
`touch_down` / `touch_move` / `touch_up` 自己拼序列。

## 坐标系（最容易出错的一条）

识别与输入共用**控制器分辨率空间**：默认按 interface.json 的 `display_short_side`（缺省短边 720）
缩放。`roi`、模板图、`click` 坐标全在同一空间。只有显式传 `shortSide`/`longSide`/`rawSize`
才会改变它——那意味着项目里所有 roi 与模板都要按新尺寸重算。

## 落盘约定（`out` 类参数）

会产出文件的命令（`screencap` / `frame_get` / `tpl_crop` / `annotate`）都接受 `out` 指定路径。
**不传 `out` 时落在 daemon 的 run 目录下 `out/`（缺省是 `~/.maafw-live/`，不是临时目录），不写调用方的 cwd**——
调用方的 cwd 通常就是项目仓库，而这些命令本质是"看/量"，产物只是顺便落盘（实测踩过两次：
`maa_frame_*.png`、`maa_som_*.png` 进了仓库根）。要留住产物就显式给 `out`。

## 稳定性约定

- 命令**只增不改**：参数名与返回字段名一律不重命名，删字段等于静默破坏所有消费者。
- 新增命令请同时更新本文件与 `src/runtime/actions.ts` 的封装/类型（客户端是泛型 `call`；逐命令回执类型在 actions 层）。
- 帧元数据与事件的字段同样只增不改（面板与 timing 反推都按字段名读取）。

## 复用示例

    import { spawnDaemon } from '@windsland52/maafw-live/client'

    const c = spawnDaemon({ runDir: '/tmp/maa-run' })
    try {
      const info = await c.call('probe')
      await c.call('connect', { kind: 'win32', target: '记事本' })
      await c.call('stream_start', { fps: 10 })
      c.subscribe('event', (ev) => console.log(ev))
      const shot = await c.call('frame_get', { roi: [0, 0, 200, 120] })
      console.log(shot.path)
    } finally {
      c.close()
    }

CLI 侧的等价物是 `maafw-live repl`（一次连接、多步操作），以及 `maafw-live probe|device|connect|run|click|reco` 等一次性命令。
