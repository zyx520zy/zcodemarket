#!/usr/bin/env node
'use strict'
/** CLI: node scripts/workbuddy.cjs <status|doctor|logout|credits|models|checkin> [region] [--json] */
const { dispatch } = require('../lib/actions.cjs')

const raw = process.argv.slice(2)
const action = raw.find(a => !a.startsWith('--')) || 'status'
const region = raw.find(a => a === 'cn' || a === 'global') || 'cn'
const json = raw.includes('--json')

async function main() {
  if (!['status', 'doctor', 'logout', 'credits', 'models', 'checkin', 'config_get'].includes(action)) {
    console.error('用法: workbuddy.cjs <status|doctor|logout|credits|models|checkin|config_get> [cn|global] [--json]')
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
            console.log(`- ${r}: ${v.signedIn ? 'signed-in' : 'signed-out'}${v.accountName ? ` ${v.accountName}` : ''}${v.remainingCredits !== undefined ? ` credits=${v.remainingCredits}` : ''}${v.creditsError ? ` (${v.creditsError})` : ''}`)
          }
          break
        }
        case 'doctor':
          console.log('dataDir:', data.dataDir, ' node:', data.node)
          for (const [r, v] of Object.entries(data.regions || {})) {
            console.log(`- ${r}: ${v.credential?.hasToken ? `credential found (${v.source})` : 'no credential'}`)
          }
          for (const h of data.hints || []) console.log('hint:', h)
          break
        case 'logout': console.log(`已清除 ${region} 插件凭证。`); break
        case 'credits': console.log(`剩余积分: ${data.total} · 加量包: ${(data.packages || []).length}`); break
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
