#!/usr/bin/env node
'use strict'
/** CLI: node scripts/workbuddy.cjs <status|doctor|logout|credits|models|checkin|config_get> [region] [--json] */
const { dispatch } = require('../lib/actions.cjs')

const raw = process.argv.slice(2)
const action = raw.find(a => !a.startsWith('--')) || 'status'
const region = raw.find(a => a === 'cn' || a === 'global') || 'cn'
const json = raw.includes('--json')

const USAGE = `用法: workbuddy.cjs <命令> [cn|global] [--json]

命令:
  status        双区登录状态与剩余积分（默认）
  doctor        凭证来源、域与账单基址诊断（不输出令牌）
  credits       剩余积分与每个加量包
  models        模型目录与倍率
  checkin       每日签到
  config_get    当前配置
  logout        清除插件私有凭证
  help          显示本帮助

region 省略时默认 cn。`

const fmt = n => Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 })
const domainTag = v => v.domain ? ` (${v.domain})` : ''

async function main() {
  if (raw.includes('--help') || raw.includes('-h') || action === 'help') {
    console.log(USAGE)
    return
  }
  if (!['status', 'doctor', 'logout', 'credits', 'models', 'checkin', 'config_get'].includes(action)) {
    console.error(USAGE)
    process.exit(2)
  }
  try {
    const data = await dispatch(action, { region })
    if (json) {
      console.log(JSON.stringify(data, null, 2))
    } else {
      switch (action) {
        case 'status': {
          console.log('schemaVersion:', data.schemaVersion, ' version:', data.version)
          for (const [r, v] of Object.entries(data.regions || {})) {
            console.log(`- ${r}: ${v.signedIn ? 'signed-in' : 'signed-out'}${domainTag(v)}${v.accountName ? ` ${v.accountName}` : ''}${v.remainingCredits !== undefined ? ` credits=${fmt(v.remainingCredits)}` : ''}${v.creditsError ? ` (${v.creditsError})` : ''}`)
          }
          for (const h of data.hints || []) console.log('hint:', h)
          break
        }
        case 'doctor':
          console.log('dataDir:', data.dataDir, ' node:', data.node)
          for (const [r, v] of Object.entries(data.regions || {})) {
            console.log(`- ${r}: ${v.credential?.hasToken ? `credential found (${v.source})${v.credential.domain ? ` domain=${v.credential.domain}` : ''}` : 'no credential'}`)
          }
          for (const [r, base] of Object.entries(data.billingBases || {})) console.log(`billing ${r}: ${base}`)
          for (const h of data.hints || []) console.log('hint:', h)
          break
        case 'logout': console.log(`已清除 ${region} 插件凭证。`); break
        case 'credits': {
          console.log(`剩余积分: ${fmt(data.total)} · 加量包: ${(data.packages || []).length}`)
          for (const p of data.packages || []) {
            console.log(`  - ${p.packageName}  ${p.remain}${p.monthly ? '（月度）' : ''}${p.endAt ? ` · 至 ${String(p.endAt).slice(0, 10)}` : ''}`)
          }
          break
        }
        case 'models': console.log(`${data.region}: ${data.count} 个模型`); break
        case 'checkin': console.log('签到结果:', JSON.stringify(data.result || data)); break
        case 'config_get': console.log(JSON.stringify(data, null, 2)); break
      }
    }
    const signedIn = action === 'status' && Object.values(data.regions || {}).some(r => r.signedIn)
    if (action === 'status' && !json && !signedIn) process.exitCode = 1
  } catch (e) {
    console.error('error:', e && e.message ? e.message : String(e))
    process.exit(1)
  }
}
main()