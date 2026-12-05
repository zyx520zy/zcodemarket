'use strict'
/**
 * Region classification shared by credential discovery and upstream routing.
 *
 * CN credentials name `workbuddy.cn` / `codebuddy.cn` / `copilot.tencent.com`;
 * international ones name `workbuddy.ai` / `codebuddy.ai`. A token issued for
 * one region is rejected by the other region's billing gateway, so every layer
 * that picks a host or accepts a desktop credential must classify the domain
 * the same way.
 */

const GLOBAL_BASE = 'https://www.workbuddy.ai'
const GLOBAL_CODEBUDDY_BASE = 'https://www.codebuddy.ai'
const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'

/** `global` only for a positively recognised international domain; everything else is CN. */
function regionOfDomain(domain) {
  const d = String(domain || '').trim().toLowerCase()
  if (d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai')) return 'global'
  if (d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/**
 * International credentials are not interchangeable across brand domains: a
 * token issued at `codebuddy.ai` is rejected by the `workbuddy.ai` gateway and
 * vice versa, so the base must follow the credential's own domain.
 */
function globalBase(domain) {
  const d = String(domain || '').trim().toLowerCase()
  return d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai') ? GLOBAL_CODEBUDDY_BASE : GLOBAL_BASE
}

module.exports = {
  GLOBAL_BASE, GLOBAL_CODEBUDDY_BASE, CN_CHAT_BASE, CN_BILLING_BASE,
  regionOfDomain, globalBase,
}