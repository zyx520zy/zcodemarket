// 多账号：别名校验、从配置解析账号列表、按别名选取（纯函数，无 IO）
// 配置文件格式（向后兼容）：
//   { "ak": "...", "sk": "...", "accounts": { "<别名>": { "ak": "...", "sk": "..." } }, ...全局选项 }
// 顶层 ak/sk 是默认账号，别名固定为 default；accounts 下是具名账号。

/** 顶层 ak/sk 这一个账号的别名；configure 不带 --account 时写的就是它。 */
export const DEFAULT_ALIAS = 'default'

// 字母或数字（含中文）开头，之后可用字母、数字、_ . -，最长 32。
// 别名不进文件名（缓存文件名用它的摘要），所以这里不必再收紧字符集。
const ALIAS_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u

export function validAlias(alias) {
  return typeof alias === 'string' && ALIAS_RE.test(alias)
}

const str = (v) => (typeof v === 'string' ? v : '')

/**
 * 解析已配置的账号：默认账号排第一，具名账号按配置顺序。
 * 环境变量只覆盖默认账号。saved 表示这个账号在配置里出现过，哪怕 AK/SK 还不完整。
 */
export function parseAccounts({ fileAk = '', fileSk = '', named, envAk = '', envSk = '' } = {}) {
  const src = named && typeof named === 'object' && !Array.isArray(named) ? named : {}
  const accounts = [{
    alias: DEFAULT_ALIAS,
    ak: envAk || str(fileAk),
    sk: envSk || str(fileSk),
    source: {
      ak: envAk ? 'env' : (str(fileAk) ? 'file' : 'none'),
      sk: envSk ? 'env' : (str(fileSk) ? 'file' : 'none'),
    },
    saved: !!(envAk || envSk || str(fileAk) || str(fileSk)),
  }]
  for (const [alias, entry] of Object.entries(src)) {
    if (alias === DEFAULT_ALIAS) continue // default 固定指顶层账号
    const ak = str(entry && entry.ak)
    const sk = str(entry && entry.sk)
    accounts.push({ alias, ak, sk, source: { ak: ak ? 'file' : 'none', sk: sk ? 'file' : 'none' }, saved: true })
  }
  return accounts
}

/** 本次命令要查询的账号：给了别名就只选它，否则是全部已保存的账号；别名未配置时返回 null。 */
export function selectAccounts(accounts, alias) {
  if (alias) {
    const hit = accounts.find((a) => a.alias === alias && a.saved)
    return hit ? [hit] : null
  }
  return accounts.filter((a) => a.saved)
}
