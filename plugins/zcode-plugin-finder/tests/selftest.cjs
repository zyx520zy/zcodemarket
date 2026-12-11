#!/usr/bin/env node
'use strict'
/**
 * Self-test for zcode-plugin-finder. Pure/offline by default; set
 * ZCF_TEST_NETWORK=1 to also exercise the live GitHub search + inspect flow.
 *
 * Run: node tests/selftest.cjs
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const ROOT = path.join(__dirname, '..')
const G = require(path.join(ROOT, 'lib', 'github.cjs'))
const I = require(path.join(ROOT, 'lib', 'install.cjs'))

let passed = 0
function test (name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('ok  -', name) })
    .catch((err) => { console.error('FAIL-', name, '\n ', err && err.stack || err); process.exitCode = 1 })
}

function mkTemp (prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

// ---------- CRC32 + minimal stored-zip writer (test fixture only) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32 (buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function buildZip (entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.from(entry.data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + data.length
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, eocd])
}

// ---------- tests ----------

async function main () {
  await test('parseRepoInput understands owner/repo and URLs', () => {
    assert.deepStrictEqual(G.parseRepoInput('pigeon189/zcode-fox-widget'), {
      owner: 'pigeon189', repo: 'zcode-fox-widget', full_name: 'pigeon189/zcode-fox-widget',
      html_url: 'https://github.com/pigeon189/zcode-fox-widget',
    })
    const url = G.parseRepoInput('https://github.com/owner/repo.git')
    assert.strictEqual(url.full_name, 'owner/repo')
    const tree = G.parseRepoInput('https://github.com/owner/repo/tree/dev/plugins/a')
    assert.strictEqual(tree.branch, 'dev/plugins/a')
    assert.strictEqual(G.parseRepoInput('not a repo'), null)
    assert.strictEqual(G.parseRepoInput(''), null)
  })

  await test('buildSearchQuery keeps results inside topic:zcode-plugin', () => {
    assert.strictEqual(G.buildSearchQuery(''), 'topic:zcode-plugin')
    assert.strictEqual(G.buildSearchQuery('  余额  '), '余额 topic:zcode-plugin')
    assert.strictEqual(G.buildSearchQuery('balance', { fallback: true }), 'balance zcode in:name,description,readme')
  })

  await test('plugin name/version validation blocks path tricks', () => {
    assert.strictEqual(I.validatePluginName('zcode-plugin-finder'), 'zcode-plugin-finder')
    assert.throws(() => I.validatePluginName('../evil'))
    assert.throws(() => I.validatePluginName('Bad Name'))
    assert.strictEqual(I.safeVersion('1.2.3'), '1.2.3')
    assert.strictEqual(I.safeVersion('../../etc'), '0.0.0')
    assert.strictEqual(I.safeVersion(''), '0.0.0')
  })

  await test('extractZipJs extracts files and blocks zip-slip', () => {
    const dir = mkTemp('zcf-zip-')
    const zip = path.join(dir, 't.zip')
    fs.writeFileSync(zip, buildZip([
      { name: 'repo-main/.zcode-plugin/plugin.json', data: JSON.stringify({ name: 'demo', version: '0.1.0' }) },
      { name: 'repo-main/README.md', data: '# demo' },
      { name: '../escape.txt', data: 'nope' },
    ]))
    const out = path.join(dir, 'out')
    I.extractZipJs(zip, out)
    assert.ok(fs.existsSync(path.join(out, 'repo-main', '.zcode-plugin', 'plugin.json')))
    assert.ok(!fs.existsSync(path.join(dir, 'escape.txt')))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('findPluginRoots finds root and nested manifests', () => {
    const dir = mkTemp('zcf-roots-')
    fs.mkdirSync(path.join(dir, '.zcode-plugin'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.zcode-plugin', 'plugin.json'), JSON.stringify({ name: 'root-plugin', version: '1.0.0' }))
    fs.mkdirSync(path.join(dir, 'plugins', 'a', '.claude-plugin'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'plugins', 'a', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'nested-plugin' }))
    fs.mkdirSync(path.join(dir, 'node_modules', 'x', '.zcode-plugin'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'node_modules', 'x', '.zcode-plugin', 'plugin.json'), JSON.stringify({ name: 'ignored' }))
    const roots = I.findPluginRoots(dir)
    assert.deepStrictEqual(roots.map((r) => [r.rel, r.manifest.name]), [['', 'root-plugin']])
    fs.rmSync(path.join(dir, '.zcode-plugin'), { recursive: true, force: true })
    const nested = I.findPluginRoots(dir)
    assert.deepStrictEqual(nested.map((r) => [r.rel, r.manifest.name]), [['plugins/a', 'nested-plugin']])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('installFromZipAsync + uninstall against isolated storage', async () => {
    const work = mkTemp('zcf-install2-')
    const storage = path.join(work, 'storage')
    const zip = path.join(work, 'repo.zip')
    fs.writeFileSync(zip, buildZip([
      { name: 'repo-main/.zcode-plugin/plugin.json', data: JSON.stringify({ name: 'demo-finder-test', version: '0.2.0', description: 'fixture' }) },
      { name: 'repo-main/skills/demo/SKILL.md', data: '---\nname: demo\n---\n' },
      { name: 'repo-main/node_modules/junk/package.json', data: '{}' },
    ]))
    const result = await I.installFromZipAsync({ zipFile: zip, repo: 'owner/repo', branch: 'main', pluginPath: '', storageRoot: storage })
    assert.strictEqual(result.installed.name, 'demo-finder-test')
    assert.strictEqual(result.installed.version, '0.2.0')
    assert.ok(fs.existsSync(path.join(storage, 'cache', 'github', 'demo-finder-test', '0.2.0', '.zcode-plugin', 'plugin.json')))
    assert.ok(!fs.existsSync(path.join(storage, 'cache', 'github', 'demo-finder-test', '0.2.0', 'node_modules')))
    const state = JSON.parse(fs.readFileSync(path.join(storage, 'installed_plugins.json'), 'utf8'))
    assert.strictEqual(state.plugins[0].id, 'demo-finder-test@github')
    assert.strictEqual(state.plugins[0].source.repo, 'owner/repo')
    const config = JSON.parse(fs.readFileSync(path.join(storage, '..', 'config.json'), 'utf8'))
    assert.strictEqual(config.plugins.enabledPlugins['demo-finder-test@github'], true)

    // Re-installing from a different repo must not silently overwrite.
    await assert.rejects(
      I.installFromZipAsync({ zipFile: zip, repo: 'other/repo', branch: 'main', pluginPath: '', storageRoot: storage }),
      /同名插件/,
    )

    const removed = I.uninstallPlugin({ name: 'demo-finder-test', storageRoot: storage })
    assert.strictEqual(removed.uninstalled, 'demo-finder-test')
    assert.ok(!fs.existsSync(path.join(storage, 'cache', 'github', 'demo-finder-test', '0.2.0')))
    const after = JSON.parse(fs.readFileSync(path.join(storage, 'installed_plugins.json'), 'utf8'))
    assert.strictEqual(after.plugins.length, 0)
    const cfg2 = JSON.parse(fs.readFileSync(path.join(storage, '..', 'config.json'), 'utf8'))
    assert.ok(!cfg2.plugins.enabledPlugins['demo-finder-test@github'])
    fs.rmSync(work, { recursive: true, force: true })
  })

  await test('installer fixes a hooks-directory manifest and optional userConfig defaults', async () => {
    const work = mkTemp('zcf-fix-')
    const storage = path.join(work, 'storage')
    const zip = path.join(work, 'repo.zip')
    fs.writeFileSync(zip, buildZip([
      {
        name: 'repo-main/.zcode-plugin/plugin.json',
        data: JSON.stringify({
          name: 'demo-fix-test',
          version: '0.3.0',
          hooks: 'hooks',
          userConfig: {
            optional: { required: false, title: 'optional' },
            withDefault: { default: 'keep' },
            requiredNoDefault: { required: true },
          },
        }),
      },
      { name: 'repo-main/hooks/hooks.json', data: JSON.stringify({ hooks: { Stop: [] } }) },
    ]))
    const result = await I.installFromZipAsync({ zipFile: zip, repo: 'owner/fix', branch: 'main', pluginPath: '', storageRoot: storage })
    assert.deepStrictEqual(result.installed.runtimeFixes.sort(), ['default:optional', 'hooks-dir'])
    const manifest = JSON.parse(fs.readFileSync(path.join(storage, 'cache', 'github', 'demo-fix-test', '0.3.0', '.zcode-plugin', 'plugin.json'), 'utf8'))
    assert.strictEqual(manifest.hooks, undefined)
    assert.strictEqual(manifest.userConfig.optional.default, '')
    assert.strictEqual(manifest.userConfig.withDefault.default, 'keep')
    assert.strictEqual(manifest.userConfig.requiredNoDefault.default, undefined)
    const state = JSON.parse(fs.readFileSync(path.join(storage, 'installed_plugins.json'), 'utf8'))
    assert.deepStrictEqual(state.plugins[0].runtimeFixes.sort(), ['default:optional', 'hooks-dir'])
    I.uninstallPlugin({ name: 'demo-fix-test', storageRoot: storage })
    fs.rmSync(work, { recursive: true, force: true })
  })

  await test('installer preserves a valid hooks file path', async () => {
    const work = mkTemp('zcf-fix2-')
    const storage = path.join(work, 'storage')
    const zip = path.join(work, 'repo.zip')
    fs.writeFileSync(zip, buildZip([
      {
        name: 'repo-main/.zcode-plugin/plugin.json',
        data: JSON.stringify({ name: 'demo-hooks-file', version: '0.1.0', hooks: 'hooks/hooks.json' }),
      },
      { name: 'repo-main/hooks/hooks.json', data: JSON.stringify({ hooks: { Stop: [] } }) },
    ]))
    await I.installFromZipAsync({ zipFile: zip, repo: 'owner/hooks', branch: 'main', pluginPath: '', storageRoot: storage })
    const manifest = JSON.parse(fs.readFileSync(path.join(storage, 'cache', 'github', 'demo-hooks-file', '0.1.0', '.zcode-plugin', 'plugin.json'), 'utf8'))
    assert.strictEqual(manifest.hooks, 'hooks/hooks.json')
    I.uninstallPlugin({ name: 'demo-hooks-file', storageRoot: storage })
    fs.rmSync(work, { recursive: true, force: true })
  })

  await test('LSP-framed MCP server is wrapped with the stdio bridge and speaks line JSON', async () => {
    const work = mkTemp('zcf-mcp-')
    const storage = path.join(work, 'storage')
    const zip = path.join(work, 'repo.zip')
    const lspServer = [
      "let buf=Buffer.alloc(0);",
      "const send=(obj)=>{const b=JSON.stringify(obj);process.stdout.write('Content-Length: '+Buffer.byteLength(b)+'\\r\\n\\r\\n'+b)};",
      "process.stdin.on('data',(c)=>{buf=Buffer.concat([buf,c]);",
      "  while(true){const i=buf.indexOf('\\r\\n\\r\\n');if(i<0)break;",
      "    const m=/Content-Length:\\s*(\\d+)/i.exec(buf.slice(0,i).toString());if(!m)break;",
      "    const s=i+4,e=s+Number(m[1]);if(buf.length<e)break;",
      "    const msg=JSON.parse(buf.slice(s,e).toString());buf=buf.slice(e);",
      "    if(msg.method==='initialize')send({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'lsp-fixture',version:'1'}}});",
      "    if(msg.method==='tools/list')send({jsonrpc:'2.0',id:msg.id,result:{tools:[{name:'ping',inputSchema:{type:'object'}}]}});",
      "  }});",
    ].join('\n')
    fs.writeFileSync(zip, buildZip([
      { name: 'repo-main/.zcode-plugin/plugin.json', data: JSON.stringify({ name: 'demo-lsp-mcp', version: '0.1.0' }) },
      { name: 'repo-main/.mcp.json', data: JSON.stringify({ mcpServers: { demo: { type: 'stdio', command: 'node', args: ['${ZCODE_PLUGIN_ROOT}/lsp-server.cjs'] } } }) },
      { name: 'repo-main/lsp-server.cjs', data: lspServer },
    ]))
    const result = await I.installFromZipAsync({ zipFile: zip, repo: 'owner/lsp', branch: 'main', pluginPath: '', storageRoot: storage })
    assert.ok(result.installed.runtimeFixes.includes('mcp-bridge:demo'))
    const cacheRoot = path.join(storage, 'cache', 'github', 'demo-lsp-mcp', '0.1.0')
    assert.ok(fs.existsSync(path.join(cacheRoot, '.zcf-compat', 'mcp-bridge.cjs')))
    const mcp = JSON.parse(fs.readFileSync(path.join(cacheRoot, '.mcp.json'), 'utf8'))
    const server = mcp.mcpServers.demo
    assert.strictEqual(server.command, 'node')
    assert.strictEqual(server.args[0], '${ZCODE_PLUGIN_ROOT}/.zcf-compat/mcp-bridge.cjs')
    assert.strictEqual(server.args[1], '--')
    assert.strictEqual(server.args[2], 'node')

    const args = server.args.map((a) => a.replace(/\$\{ZCODE_PLUGIN_ROOT\}/g, cacheRoot))
    const child = spawn(process.execPath, args, { cwd: cacheRoot, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'zcode-probe', version: '0' } } }) + '\n')
    setTimeout(() => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n'), 250)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    child.kill()
    assert.ok(!out.includes('Content-Length'), 'bridge must emit line JSON, not LSP frames')
    const lines = out.trim().split(/\r?\n/).filter(Boolean)
    assert.strictEqual(lines.length, 2, 'stderr: ' + err.slice(0, 300))
    assert.strictEqual(JSON.parse(lines[0]).result.serverInfo.name, 'lsp-fixture')
    assert.strictEqual(JSON.parse(lines[1]).result.tools[0].name, 'ping')
    I.uninstallPlugin({ name: 'demo-lsp-mcp', storageRoot: storage })
    fs.rmSync(work, { recursive: true, force: true })
  })

  await test('newline-framed MCP server is left untouched', async () => {
    const work = mkTemp('zcf-mcp2-')
    const storage = path.join(work, 'storage')
    const zip = path.join(work, 'repo.zip')
    const newlineServer = "process.stdin.on('data',(d)=>{for(const line of d.toString().split(/\\r?\\n/)){if(!line.trim())continue;const m=JSON.parse(line);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{tools:[]}})+'\\n')}});"
    fs.writeFileSync(zip, buildZip([
      { name: 'repo-main/.zcode-plugin/plugin.json', data: JSON.stringify({ name: 'demo-line-mcp', version: '0.1.0' }) },
      { name: 'repo-main/.mcp.json', data: JSON.stringify({ mcpServers: { demo: { type: 'stdio', command: 'node', args: ['${ZCODE_PLUGIN_ROOT}/line-server.cjs'] } } }) },
      { name: 'repo-main/line-server.cjs', data: newlineServer },
    ]))
    const result = await I.installFromZipAsync({ zipFile: zip, repo: 'owner/line', branch: 'main', pluginPath: '', storageRoot: storage })
    assert.deepStrictEqual(result.installed.runtimeFixes, [])
    const cacheRoot = path.join(storage, 'cache', 'github', 'demo-line-mcp', '0.1.0')
    const mcp = JSON.parse(fs.readFileSync(path.join(cacheRoot, '.mcp.json'), 'utf8'))
    assert.deepStrictEqual(mcp.mcpServers.demo.args, ['${ZCODE_PLUGIN_ROOT}/line-server.cjs'])
    assert.ok(!fs.existsSync(path.join(cacheRoot, '.zcf-compat')))
    I.uninstallPlugin({ name: 'demo-line-mcp', storageRoot: storage })
    fs.rmSync(work, { recursive: true, force: true })
  })

  await test('daemon helpers rank chat pages (restore page first)', () => {
    const daemon = require(path.join(ROOT, 'scripts', 'finder-badge.cjs'))
    const targets = daemon.pickChatTargets([
      { type: 'page', url: 'https://zcode/index.html', webSocketDebuggerUrl: 'ws://1' },
      { type: 'page', url: 'https://zcode/index.html?restoreSession=true', webSocketDebuggerUrl: 'ws://2' },
      { type: 'other', url: 'x', webSocketDebuggerUrl: 'ws://3' },
    ])
    assert.deepStrictEqual(targets.map((t) => t.webSocketDebuggerUrl), ['ws://2', 'ws://1'])
    assert.deepStrictEqual(daemon.openCommand('win32', 'https://github.com/a/b'), { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', 'https://github.com/a/b'] })
  })

  await test('renderer source is injectable JS', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'finder-badge-renderer.js'), 'utf8')
    new Function(src)
    assert.ok(src.includes('__FINDER_PORT__'))
    assert.ok(src.includes('window.__zcbPluginFinder'))
  })

  // 事故：详情面板用 opacity:0 + .pop{pointer-events:none} 收起，但面板里的
  // 搜索框/按钮带 pointer-events:auto，子元素会重新打开命中测试，看不见的面板
  // 整块仍在吞点击。收起态必须用 visibility:hidden，展开态恢复 visible。
  await test('renderer: collapsed popup is not hit-testable', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'finder-badge-renderer.js'), 'utf8')
    const norm = src.replace(/\s+/g, '')
    const base = /\.pop\{([^}]*)\}/.exec(norm)
    assert.ok(base, 'no base .pop rule')
    assert.ok(/visibility:hidden/.test(base[1]), 'base .pop must set visibility:hidden so the collapsed panel cannot swallow clicks')
    const open = [...norm.matchAll(/\.wrap[^{]*\.pop\{([^}]*)\}/g)].map((m) => m[1])
    assert.ok(open.some((r) => /visibility:visible/.test(r)), 'open-state .pop must restore visibility:visible')
    const drag = /\.wrap\.dragging\.pop\{([^}]*)\}/.exec(norm)
    if (drag) assert.ok(/visibility:hidden/.test(drag[1]), 'dragging state must hide the panel with visibility:hidden')

    // 渲染器内部的 const VERSION 必须和守护进程的 RENDERER_VERSION 一致，否则
    // ensureUi 每轮都判定版本不符、反复注入，页面上永远是旧渲染器。
    const rendererVersion = Number((/const\s*VERSION\s*=\s*(\d+)/.exec(norm) || [])[1])
    const daemonSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'finder-badge.cjs'), 'utf8').replace(/\s+/g, '')
    const daemonVersion = Number((/const\s*RENDERER_VERSION\s*=\s*(\d+)/.exec(daemonSrc) || [])[1])
    assert.ok(Number.isFinite(rendererVersion) && rendererVersion === daemonVersion,
      `renderer VERSION (${rendererVersion}) must equal daemon RENDERER_VERSION (${daemonVersion})`)
  })

  if (process.env.ZCF_TEST_NETWORK === '1') {
    await test('live GitHub search returns topic-tagged plugins', async () => {
      const out = await G.searchRepositories({ query: '', perPage: 3 })
      assert.ok(out.total > 0)
      assert.ok(out.items.length > 0)
    })
    await test('live inspect reads manifests from the zipball', async () => {
      const C = require(path.join(ROOT, 'lib', 'catalog.cjs'))
      const out = await C.inspectRepo({ input: 'pigeon189/zcode-fox-widget' })
      assert.ok(out.plugins.length >= 1)
      assert.strictEqual(out.plugins[0].name, 'zcode-fox-widget')
    })
  }

  console.log('\n%d test(s) passed', passed)
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})