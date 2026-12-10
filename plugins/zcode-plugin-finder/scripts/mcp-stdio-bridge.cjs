#!/usr/bin/env node
'use strict'
/**
 * MCP stdio transport adapter.
 *
 * Some third-party MCP servers speak the LSP-style framing
 * (`Content-Length: N\r\n\r\n{json}`) on stdout, while ZCode's stdio client
 * reads one JSON message per line. Such a server never answers the client's
 * initialize request and ZCode reports CONNECT_TIMEOUT.
 *
 * The finder wraps a detected server with this bridge:
 *   node .zcf-compat/mcp-bridge.cjs -- <original command> [args...]
 *
 * Client → child: line JSON (or Content-Length frames) is re-framed as
 * Content-Length messages. Child → client: both framings are parsed and
 * re-emitted as one JSON line per message. Non-JSON stdout lines are forwarded
 * to stderr so they cannot corrupt the protocol.
 *
 * The bridge only translates bytes; it does not inspect or alter MCP payloads.
 */
const { spawn } = require('child_process')

const MAX_MESSAGE = 32 * 1024 * 1024
const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
const childCmd = sep >= 0 ? argv[sep + 1] : argv[0]
const childArgs = sep >= 0 ? argv.slice(sep + 2) : argv.slice(1)

if (!childCmd) {
  process.stderr.write('mcp-stdio-bridge: missing child command\n')
  process.exit(2)
}

const child = spawn(childCmd, childArgs, {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: process.env,
  windowsHide: true,
})

child.on('error', (err) => {
  process.stderr.write(`mcp-stdio-bridge: ${err.message}\n`)
  process.exit(1)
})
child.on('close', (code) => {
  process.exitCode = code == null ? 0 : code
  try { process.stdin.destroy() } catch { /* noop */ }
  setTimeout(() => process.exit(process.exitCode), 50).unref()
})
child.stdin.on('error', () => { /* child exited while a message was pending */ })

const stop = () => {
  try { child.kill() } catch { /* noop */ }
  setTimeout(() => process.exit(0), 200).unref()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

function looksFramed (buf) {
  return buf.length >= 15 && buf.slice(0, 15).toString('latin1').toLowerCase() === 'content-length:'
}

/** Take one message off the front of buf, or null when more bytes are needed. */
function takeMessage (buf) {
  if (!buf.length) return null
  if (looksFramed(buf)) {
    let sepIdx = buf.indexOf('\r\n\r\n')
    let sepLen = 4
    if (sepIdx < 0) {
      sepIdx = buf.indexOf('\n\n')
      sepLen = 2
    }
    if (sepIdx < 0) return null
    const header = buf.slice(0, sepIdx).toString('latin1')
    const match = /content-length:\s*(\d+)/i.exec(header)
    if (!match) return { json: '', next: sepIdx + sepLen }
    const size = Number(match[1])
    if (size > MAX_MESSAGE) throw new Error('message exceeds 32 MB')
    const start = sepIdx + sepLen
    const end = start + size
    if (buf.length < end) return null
    return { json: buf.slice(start, end).toString('utf8'), next: end }
  }
  const nl = buf.indexOf('\n')
  if (nl < 0) return null
  return { json: buf.slice(0, nl).toString('utf8'), next: nl + 1 }
}

function forwardToChild (json) {
  const text = String(json || '').trim()
  if (!text) return
  try { JSON.parse(text) } catch { return } // never forward banners as protocol data
  const body = Buffer.from(text, 'utf8')
  try {
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
    child.stdin.write(body)
  } catch { /* child gone */ }
}

function emitLine (json) {
  const text = String(json || '').trim()
  if (!text) return
  try {
    JSON.parse(text)
  } catch {
    process.stderr.write(text + '\n')
    return
  }
  process.stdout.write(text + '\n')
}

let inputBuf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  inputBuf = Buffer.concat([inputBuf, chunk])
  if (inputBuf.length > MAX_MESSAGE) {
    process.stderr.write('mcp-stdio-bridge: input buffer exceeded 32 MB\n')
    process.exit(1)
  }
  while (true) {
    let msg
    try { msg = takeMessage(inputBuf) } catch (err) {
      process.stderr.write(`mcp-stdio-bridge: ${err.message}\n`)
      process.exit(1)
    }
    if (!msg) break
    inputBuf = inputBuf.slice(msg.next)
    forwardToChild(msg.json)
  }
})
process.stdin.on('end', () => {
  if (inputBuf.length) forwardToChild(inputBuf.toString('utf8'))
  try { child.stdin.end() } catch { /* noop */ }
})

let outputBuf = Buffer.alloc(0)
child.stdout.on('data', (chunk) => {
  outputBuf = Buffer.concat([outputBuf, chunk])
  if (outputBuf.length > MAX_MESSAGE) {
    process.stderr.write('mcp-stdio-bridge: output buffer exceeded 32 MB\n')
    process.exit(1)
  }
  while (true) {
    let msg
    try { msg = takeMessage(outputBuf) } catch (err) {
      process.stderr.write(`mcp-stdio-bridge: ${err.message}\n`)
      process.exit(1)
    }
    if (!msg) break
    outputBuf = outputBuf.slice(msg.next)
    emitLine(msg.json)
  }
})