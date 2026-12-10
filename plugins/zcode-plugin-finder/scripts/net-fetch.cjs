#!/usr/bin/env node
'use strict'
/**
 * Minimal HTTPS GET helper for hosts where Node's bundled CA store cannot
 * verify the certificate chain (common behind a TLS-inspecting proxy).
 *
 * The daemon runs this script as `node --use-system-ca net-fetch.cjs ...`.
 * It never receives credentials on the command line: an optional read-only
 * GitHub token is taken from GITHUB_TOKEN / GH_TOKEN in the environment.
 *
 * Usage: node [--use-system-ca] net-fetch.cjs <url> [outFile|-] [metaFile]
 *   outFile  "-" writes the body to stdout (default)
 *   metaFile optional path for {"status":n,"headers":{...}}
 * Exit codes: 0 ok, 2 HTTP error, 3 network/TLS error, 4 usage error.
 */
const fs = require('fs')
const https = require('https')
const http = require('http')

const MAX_REDIRECTS = 8
const [, , urlArg, outArg = '-', metaArg = ''] = process.argv
if (!urlArg) {
  process.stderr.write('usage: net-fetch.cjs <url> [outFile|-] [metaFile]\n')
  process.exit(4)
}

function token () {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
}

function headersFor (url) {
  const headers = {
    'User-Agent': process.env.ZCF_USER_AGENT || 'zcode-plugin-finder/0.1.0',
    Accept: process.env.ZCF_ACCEPT || '*/*',
  }
  if (/^https?:\/\/(api|raw|codeload)\.github\.com\//i.test(url) || /^https?:\/\/github\.com\//i.test(url)) {
    headers.Accept = process.env.ZCF_ACCEPT || 'application/vnd.github+json'
    headers['X-GitHub-Api-Version'] = '2022-11-28'
    const t = token()
    if (t) headers.Authorization = 'Bearer ' + t
  }
  return headers
}

function writeMeta (meta) {
  if (!metaArg) return
  try { fs.writeFileSync(metaArg, JSON.stringify(meta)) } catch { /* best effort */ }
}

function get (url, redirectsLeft, done) {
  let parsed
  try { parsed = new URL(url) } catch (err) { return done(err) }
  const mod = parsed.protocol === 'http:' ? http : https
  const req = mod.get(parsed, { headers: headersFor(url), timeout: 120000 }, (res) => {
    const status = res.statusCode || 0
    if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
      res.resume()
      const next = new URL(res.headers.location, parsed).toString()
      return get(next, redirectsLeft - 1, done)
    }
    if (status < 200 || status >= 300) {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { if (body.length < 4000) body += chunk })
      res.on('end', () => {
        writeMeta({ status, headers: res.headers })
        process.stderr.write(body.slice(0, 2000))
        process.exitCode = 2
        done(null)
      })
      return
    }
    writeMeta({ status, headers: res.headers })
    if (outArg === '-') {
      res.pipe(process.stdout)
      res.on('end', () => done(null))
      res.on('error', done)
    } else {
      const out = fs.createWriteStream(outArg)
      res.pipe(out)
      out.on('finish', () => done(null))
      out.on('error', done)
      res.on('error', (err) => { try { out.destroy() } catch { /* noop */ } done(err) })
    }
  })
  req.on('timeout', () => req.destroy(new Error('请求超时')))
  req.on('error', done)
}

get(urlArg, MAX_REDIRECTS, (err) => {
  if (err) {
    process.stderr.write(String((err && err.message) || err))
    process.exitCode = 3
  }
})