/**
 * `run --option` 的 argv 解析。
 *
 * 只做**切分**，不判 option 类型、不查 case 是否存在——类型、适用性、case 名合法性只有 interface
 * 知道，判定收口在 `computePipelineOverride` 一处，CLI 与 REPL 各写一套就会分叉。
 *
 * 两种写法：
 * - `<键>=<值>`：select / switch 的 case 名；checkbox 用逗号分隔多个 case，留空 = 一个都不选
 * - `<键>.<字段>=<值>`：input 的输入字段（占位符 `{字段名}` 引用的就是它）
 */
export interface OptionArgs {
  /** option 键 → case 名（单值或数组） */
  cases: Record<string, string | string[]>
  /** option 键 → { 字段名: 原文 } */
  fields: Record<string, Record<string, string>>
  /** 写法非法时的原因（调用方决定怎么报） */
  error?: string
}

export function parseOptionArgs(list: unknown): OptionArgs {
  const out: OptionArgs = { cases: {}, fields: {} }
  const items = Array.isArray(list) ? list : list === undefined ? [] : [list]
  for (const item of items) {
    const s = typeof item === 'string' ? item : ''
    const eq = s.indexOf('=')
    const lhs = eq > 0 ? s.slice(0, eq).trim() : ''
    if (!lhs) {
      out.error = '--option 要写成 <键>=<值> 或 <键>.<字段>=<值>：' + JSON.stringify(item)
      return out
    }
    const rhs = s.slice(eq + 1)
    const dot = lhs.indexOf('.')
    if (dot > 0) {
      const key = lhs.slice(0, dot)
      const field = lhs.slice(dot + 1)
      if (!field) {
        out.error = '--option 的字段名不能为空：' + JSON.stringify(item)
        return out
      }
      out.fields[key] = { ...(out.fields[key] ?? {}), [field]: rhs }
    } else {
      out.cases[lhs] = !rhs.trim() || rhs.includes(',') ? rhs.split(',').map((x) => x.trim()).filter(Boolean) : rhs
    }
  }
  return out
}

/** 参数写错。命令里直接抛，dispatchArgv 收敛成 BAD_ARGUMENTS（退 2）+ 该命令的用法。 */
export class UsageError extends Error {}

/**
 * 命令行上的一个数。给了但不是有限数就报错，不换成默认值：`--duration 1s` 静默按 300ms 滑、
 * 空变量变成坐标 0，都会真的发到设备，而调用方看到的是成功。
 */
export function parseNumber(name: string, raw: unknown): number {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) throw new UsageError(name + ' 必须是数字（收到 ' + JSON.stringify(raw ?? '') + '）')
  return n
}

/** 选项里的非负数（时长、触点号、压力）；没给返回 undefined。 */
export function numberOption(values: Record<string, unknown>, key: string): number | undefined {
  if (values[key] === undefined) return undefined
  const n = parseNumber('--' + key, values[key])
  if (n < 0) throw new UsageError('--' + key + ' 不能是负数（收到 ' + String(values[key]) + '）')
  return n
}

/** 整数：帧序号、边长、数量。0 往往另有含义（"没给"），所以缺省从 1 起。 */
export function parseInteger(name: string, raw: unknown, min = 1): number {
  const n = parseNumber(name, raw)
  if (!Number.isSafeInteger(n) || n < min) {
    throw new UsageError(name + ' 必须是' + (min === 1 ? '正整数' : '不小于 ' + min + ' 的整数') + '（收到 ' + JSON.stringify(raw) + '）')
  }
  return n
}

/** macOS 的 A 键码是 0。空项不能被 Number 转成 0，也不能丢掉后只发剩下的键。 */
export function parseKeyCodes(raw: string | undefined): number[] {
  return (raw ?? '').split(/[+,]/).map((part) => parseInteger('keys 键码', part, 0))
}

export function integerOption(values: Record<string, unknown>, key: string, min = 1): number | undefined {
  return values[key] === undefined ? undefined : parseInteger('--' + key, values[key], min)
}

/** 逗号分隔的一组数，个数按 format（如 `x,y,w,h`）定；没给返回 undefined。 */
export function numberList(name: string, raw: unknown, format: string): number[] | undefined {
  if (raw === undefined) return undefined
  const parts = String(raw).split(',')
  const labels = format.split(',')
  if (parts.length !== labels.length) throw new UsageError(name + ' 要写成 ' + format + '（收到 ' + JSON.stringify(raw) + '）')
  return parts.map((part, i) => parseNumber(name + ' 的 ' + labels[i], part))
}
