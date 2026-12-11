#!/usr/bin/env node
'use strict'
/** CLI: node scripts/workbuddy.cjs <status|doctor|logout|credits|models|checkin|daily|daily_run|daily_toggle|switch_events|config_get> [region] [--json] */
const { dispatch } = require('../lib/actions.cjs')

const raw = process.argv.slice(2)
const positional = raw.filter(a => !a.startsWith('--'))
const action = positional[0] || 'status'
const region = positional.find(a => a === 'cn' || a === 'global') || 'cn'
const json = raw.includes('--json')

const USAGE = `用法: workbuddy.cjs <命令> [参数] [cn|global] [--json]

命令:
  status        双区登录状态与剩余积分（默认）
  doctor        凭证来源、域与账单基址诊断（不输出令牌）
  credits       剩余积分与每个加量包
  models        模型目录与倍率
  checkin       每日签到（当前账号）
  daily         四项自动任务的开关与今日进度
  daily_run     立即运行今日任务：[checkin|redeem|activate]，省略则全部
  daily_toggle  切换自动任务：<pool|checkin|redeem|activate> <on|off>
  switch_events 最近的自动挑号/手动换号结果
  session_credits [sessionId]        本会话积分消耗（累计 + 本轮）
  session_credits_recent [limit]     最近若干会话的消耗摘要
  config_get    当前配置
  logout        清除插件私有凭证
  help          显示本帮助

region 省略时默认 cn。`

const fmt = n => Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 })
const domainTag = v => v.domain ? ` (${v.domain})` : ''
const TOGGLE_LABELS = { pool: '账号池自动挑号', checkin: '每天自动签到', redeem: '自动兑换成长奖励', activate: '自动点亮今日活跃' }

function dailyText (st) {
  if (!st || st.supported === false) return '不支持'
  if (st.idle) return '今日未运行'
  const base = `已处理 ${st.done}/${st.total}`
  return st.pending === 0 ? `${base}（全部完成）` : base
}

async function main () {
  if (raw.includes('--help') || raw.includes('-h') || action === 'help') {
    console.log(USAGE)
    return
  }
  const known = ['status', 'doctor', 'logout', 'credits', 'models', 'checkin', 'daily', 'daily_run', 'daily_toggle', 'switch_events', 'config_get', 'session_credits', 'session_credits_recent']
  if (!known.includes(action)) {
    console.error(USAGE)
    process.exit(2)
  }
  try {
    let data
    if (action === 'daily_toggle') {
      const key = positional[1]
      const value = positional[2] !== 'off' && positional[2] !== 'false' && positional[2] !== '0'
      if (!key) throw new Error('用法: daily_toggle <pool|checkin|redeem|activate> <on|off>')
      data = await dispatch('daily_toggle', { key, value })
    } else if (action === 'daily_run') {
      const capability = positional.slice(1).find(a => ['checkin', 'redeem', 'activate'].includes(a))
      data = await dispatch('daily_run', { capability, region: positional.find(a => a === 'cn' || a === 'global') })
    } else if (action === 'session_credits' || action === 'session_credits_recent') {
      const sid = positional[1] || process.env.ZCODE_SESSION_ID || ''
      data = await dispatch(action, action === 'session_credits' ? { sessionId: sid } : { limit: Number(positional[1]) || 20 })
    } else {
      data = await dispatch(action === 'daily' ? 'daily_status' : action, { region })
    }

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
        case 'daily': {
          const settings = data.settings || {}
          for (const key of Object.keys(TOGGLE_LABELS)) console.log(`- ${TOGGLE_LABELS[key]}: ${settings[key] ? '开' : '关'}`)
          for (const r of ['cn', 'global']) {
            const row = (data.regions || {})[r] || {}
            const parts = ['checkin', 'redeem', 'activate']
              .filter(cap => row[cap] && row[cap].supported !== false)
              .map(cap => `${cap}=${dailyText(row[cap])}`)
            if (parts.length) console.log(`  ${r}: ${parts.join(' · ')}`)
          }
          break
        }
        case 'daily_run': {
          const rows = (data.results || []).flatMap(r => r.rows || [])
          if (!rows.length) console.log('今天没有需要运行的账号。')
          for (const row of rows) console.log(`- ${row.accountName || row.accountId}: ${row.status}${row.credit ? ` +${row.credit}` : ''}${row.message ? ` · ${row.message}` : ''}`)
          break
        }
        case 'daily_toggle': console.log(`已${data.value ? '开启' : '关闭'}「${TOGGLE_LABELS[data.key] || data.key}」`); break
        case 'switch_events': {
          const ev = data.last
          if (!ev) { console.log('还没有换号记录。'); break }
          const who = (x) => (x && (x.nickname || String(x.accountId || '').slice(0, 8))) || '—'
          const stateText = ev.status === 'ok' ? '已生效' : ev.status === 'failed' ? '未成功' : '切换中'
          console.log(`最近换号（${ev.trigger === 'manual' ? '手动' : '自动'}）：${who(ev.from)} → ${who(ev.to)} · ${ev.reason || '—'} · ${stateText} · ${new Date(ev.at).toLocaleString('zh-CN', { hour12: false })}`)
          break
        }
        case 'session_credits': {
          if (!data.ok) { console.log(`会话 ${data.sessionId || '—'} 尚未有积分快照。`); break }
          console.log(`会话 ${data.sessionId}：累计消耗 ${fmt(data.consumed)} 积分 · 本轮 ${fmt(data.lastTurnConsumed)} 积分 · ${data.turns} 轮 · ${data.accounts} 个账号`)
          break
        }
        case 'session_credits_recent': {
          const rows = data.sessions || []
          if (!rows.length) { console.log('还没有会话积分记录。'); break }
          for (const s of rows) console.log(`- ${s.sessionId}: 累计 ${fmt(s.consumed)} · 本轮 ${fmt(s.lastTurnConsumed)} · ${s.turns} 轮${s.open ? ' · 进行中' : ''}`)
          break
        }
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