/**
 * agent 子进程的 `PI_*` 环境变量（PI v2.5.0 起）。
 *
 * 为什么需要这一层：项目里的 agent 常用 `PI_CONTROLLER` / `PI_RESOURCE` / `PI_CLIENT_MAAFW_VERSION`
 * 决定"选哪套资源、用哪种语言、能不能跑"。不注入时它们**不报错**——直接落到 agent 自带的默认值，
 * 于是任务"跑通了，但不是同一个东西"。协议用规范性"应"要求 Client 注入，同时允许逐项缺省，
 * 所以这里只填拿得到值的项：拿不到就不写，不编默认值。
 *
 * 出处：MaaFramework 6.1.0-rc.1 `3.3-ProjectInterfaceV2协议` 环境变量表
 * （pinned commit 166dad1d067860fc83b380cba1b2bfc8e226ee56）。共 9 个变量；
 * `PI_USER_DATA_DIR`（PI v2.11.0 / MaaFW 5.15.0+）指向本工具的用户目录 `~/.maafw-live`，
 * 与 sessions / runs 等本地状态同级。v2.12.x 的 Custom 控制器声明仍不支持，不向上报。
 *
 * 已知偏差：本工具不解析 i18n 的 `$` 键，所以 `PI_CONTROLLER` / `PI_RESOURCE` 里的
 * label / description 可能是原始 `$key` 而不是展示文本（协议要求已解析）。项目没配
 * `languages` 时不存在这个问题；i18n 落地后这里要跟着改。
 */
import type { LoadedInterface } from '../interface/load.js'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { cliPackage, maaNodeVersion } from '../pkg.js'

/**
 * 本工具**实际兑现**的 PI 能力版本。
 *
 * 不写"最新"：这个值给 agent 判特性用，谎报会让它以为没实现的行为存在。
 * 当前兑现到 v2.11.0：option 四级链 / preset / import / `attach_resource_path` /
 * option 适用性过滤 / `resource.hash` 完整性校验（v2.6，warn-only）/ pretask（v2.7）/
 * input 密码与 checkbox 数量约束（v2.10）/ `PI_USER_DATA_DIR`（v2.11）。
 */
const PI_INTERFACE_VERSION = 'v2.11.0'

/** 本 CLI 的人类输出固定中文、没有 UI 语言切换——按协议示例的 `zh_cn` 形态如实报。 */
const PI_CLIENT_LANGUAGE = 'zh_cn'

/** 通用用户数据目录：本工具所有跨会话状态都在 `~/.maafw-live`，必须是绝对路径。 */
export function userDataDir(): string {
  return resolve(homedir(), '.maafw-live')
}

export interface PiEnvInput {
  loaded: LoadedInterface
  controllerName: string | null
  resourceName: string | null
}

/** 生成要注入 agent 子进程的环境变量；返回空对象表示本次没有可注入的项。 */
export function buildAgentEnv(i: PiEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    PI_INTERFACE_VERSION,
    PI_CLIENT_NAME: 'maafw-live',
    PI_CLIENT_VERSION: cliPackage().version,
    PI_CLIENT_LANGUAGE,
    PI_USER_DATA_DIR: userDataDir(),
  }
  const maafw = maaNodeVersion()
  if (maafw) env.PI_CLIENT_MAAFW_VERSION = maafw
  /* 顶层 version 是**项目**版本（不是 interface_version=2） */
  if (i.loaded.projectVersion) env.PI_VERSION = i.loaded.projectVersion
  const c = i.controllerName ? i.loaded.controllers.find((x) => x.name === i.controllerName) : undefined
  if (c && c.raw !== undefined) env.PI_CONTROLLER = JSON.stringify(c.raw)
  const r = i.resourceName ? i.loaded.resources.find((x) => x.name === i.resourceName) : undefined
  if (r && r.raw !== undefined) env.PI_RESOURCE = JSON.stringify(r.raw)
  return env
}
