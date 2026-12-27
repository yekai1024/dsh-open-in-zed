/**
 * Offline smoke for open-in-zed against a simulated host.
 *
 * No DSH process is needed: the only host surface this plugin touches is the
 * webServer route tables, `subprocess.resolveExecutable`, `configEditor.edit`,
 * and the `webserver/request` waterfall, all reproduced here with the same
 * shapes the real ones have (see @deepseek-ai/dsh-host-webserver and
 * @deepseek-ai/dsh-config-editor).
 *
 * Run: node verify.mjs
 */

import { Readable } from 'node:stream'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'

/**
 * Fixtures are derived when the suite runs, never written as a developer's own
 * directory: nothing personal belongs in the repository, and the same file has to
 * pass on any checkout. `REAL_*` exist wherever the repo was cloned, `ABSENT_*`
 * are guaranteed not to, and every value is absolute on the machine running it, so
 * the assertions hold on Windows, macOS, and Linux alike.
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const REAL_FILE = join(HERE, 'index.js')
const REAL_DIR = HERE
const ABSENT_DIR = join(tmpdir(), `open-in-zed-absent-${String(process.pid)}`)
const ABSENT_FILE = `${ABSENT_DIR}.exe`
const FAKE_INSTALL = join(HERE, 'not-installed', 'zed.exe')
const TRIM_TARGET = join(HERE, 'trimmed', 'zed.exe')
const RELATIVE_DIR = join('relative', 'dir')

let passed = 0
let failed = 0
const fails = []

function check(label, condition, detail) {
  if (condition) { passed += 1; return }
  failed += 1
  fails.push(`${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** A node:http-like response that records what the handler wrote. */
class FakeResponse {
  constructor() {
    this.statusCode = 200
    this.headers = {}
    this.chunks = []
    this.ended = false
    this.headersSent = false
  }

  getHeader(name) { return this.headers[String(name).toLowerCase()] }

  setHeader(name, value) {
    if (this.headersSent) throw new Error('cannot set headers after they are sent')
    this.headers[String(name).toLowerCase()] = value
  }

  removeHeader(name) { delete this.headers[String(name).toLowerCase()] }

  write(chunk, encoding) {
    this.headersSent = true
    if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'))
    return true
  }

  end(chunk, encoding) {
    this.headersSent = true
    if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'))
    this.ended = true
    return this
  }

  get body() { return Buffer.concat(this.chunks).toString('utf8') }
}

/** The shipped open-in-app routes, copied in behaviour: sendJson framing and all. */
function stockAppsHandler(payload) {
  return async (req, res) => {
    res.statusCode = 200
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-length', String(Buffer.byteLength(payload)))
    res.end(payload)
  }
}

function stockOpenHandler(seen) {
  return async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    seen.body = Buffer.concat(chunks).toString('utf8')
    seen.method = req.method
    seen.contentType = req.headers['content-type']
    res.statusCode = 400
    res.end(JSON.stringify({ code: 'bad-request', message: 'unknown or unavailable app' }))
  }
}

function stockIconHandler(seen) {
  return async (req, res) => {
    seen.iconCalls += 1
    res.statusCode = 404
    res.end(JSON.stringify({ code: 'not-found', message: 'no icon' }))
  }
}

/** Minimal Cordis context with the three services this plugin declares. */
function makeCtx({ appsPayload, executable }) {
  const exact = new Map()
  const prefixes = new Map()
  const listeners = []
  const stock = { seen: { iconCalls: 0 }, editCalls: [], editError: undefined }

  exact.set('/open-in-app/apps', {
    kind: 'exact', path: '/open-in-app/apps', auth: 'required',
    handler: stockAppsHandler(appsPayload),
  })
  exact.set('/open-in-app/open', {
    kind: 'exact', path: '/open-in-app/open', auth: 'required',
    handler: stockOpenHandler(stock.seen),
  })
  prefixes.set('/open-in-app/icon', {
    kind: 'prefix', path: '/open-in-app/icon', auth: 'required',
    handler: stockIconHandler(stock.seen),
  })

  const webServer = {
    exact, prefixes,
    register(route) {
      const table = route.kind === 'exact' ? exact : prefixes
      if (table.has(route.path)) throw new Error(`duplicate ${route.kind} route "${route.path}"`)
      table.set(route.path, route)
      return () => { table.delete(route.path) }
    },
  }
  const subprocess = { resolveExecutable: async name => (name === 'zed' ? REAL_FILE : undefined) }
  const configEditor = {
    entries: () => [],
    edit: async (entry, change) => {
      stock.editCalls.push({ entry, next: change({ executable: FAKE_INSTALL, launchWatchMs: 1500 }, {}) })
      if (stock.editError !== undefined) throw stock.editError
    },
  }
  const logs = []
  const logger = {
    info: (...a) => logs.push(['info', a]),
    warn: (...a) => logs.push(['warn', a]),
    error: (...a) => logs.push(['error', a]),
  }
  const effects = []
  const ctx = {
    webServer, subprocess, configEditor, logger,
    fiber: { entry: { options: { id: 'open-in-zed', name: 'open-in-zed' } } },
    get(name) { return { webServer, subprocess, configEditor }[name] },
    on(event, fn) {
      listeners.push({ event, fn })
      const off = () => { const i = listeners.findIndex(l => l.fn === fn); if (i >= 0) listeners.splice(i, 1) }
      // Cordis unsubscribes `ctx.on` listeners when the fiber disposes; model it
      // so a disposal test actually removes the request listener.
      effects.push({ label: `on:${event}`, cleanup: off })
      return off
    },
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
      return () => {}
    },
  }
  return { ctx, exact, prefixes, listeners, stock, effects, logs, executable }
}

/** Fire the request waterfall the way the web server does, then dispatch. */
async function request(harness, path, { method = 'GET', headers = {}, body = '', peer = { principal: { kind: 'owner' } } } = {}) {
  const url = new URL(path, 'http://127.0.0.1')
  const req = Object.assign(Readable.from(body === '' ? [] : [Buffer.from(body)]), {
    method, url: path, headers: { 'content-type': 'application/json', ...headers }, socket: {},
  })
  const res = new FakeResponse()
  let dispatched = false
  const next = async () => {
    if (dispatched) return
    dispatched = true
    const route = harness.exact.get(url.pathname)
      ?? [...harness.prefixes.values()].find(r => url.pathname === r.path || url.pathname.startsWith(`${r.path}/`))
    if (route === undefined) { res.statusCode = 404; res.end(); return res }
    await route.handler(req, res, peer)
    return res
  }
  for (const listener of [...harness.listeners]) await listener.fn(req, res, next)
  await next()
  return res
}

const mod = await import('./index.js')
const { apply } = mod

function fresh(payload = JSON.stringify({ apps: ['explorer', 'vscode', 'sublimetext', 'windowsterminal'] })) {
  const harness = makeCtx({ appsPayload: payload, executable: FAKE_INSTALL })
  apply(harness.ctx, { executable: FAKE_INSTALL, launchWatchMs: 10 })
  return harness
}

// 1. The apps payload gains zed, in catalog position, with framing intact.
{
  const h = fresh()
  const res = await request(h, '/open-in-app/apps')
  const payload = JSON.parse(res.body)
  check('apps: zed added', payload.apps.includes('zed'), res.body)
  check('apps: zed follows the editor block', payload.apps.indexOf('zed') === payload.apps.indexOf('vscode') + 1, payload.apps.join(','))
  check('apps: other fields kept', payload.apps.length === 5, res.body)
  check('apps: content-length rewritten to the new body', res.getHeader('content-length') === String(Buffer.byteLength(res.body)), res.getHeader('content-length'))
  check('apps: no route check warning', !h.logs.some(l => String(l[1][0]).includes('route tables unavailable')))
}

// 1b. DSH 0.4.0's sendJson omits content-length; rewriting must still land.
{
  const h = fresh()
  h.exact.set('/open-in-app/apps', {
    kind: 'exact', path: '/open-in-app/apps', auth: 'required',
    handler: async (req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify({ apps: ['explorer', 'vscode'] }))
    },
  })
  const res = await request(h, '/open-in-app/apps')
  const payload = JSON.parse(res.body)
  check('apps 0.4.0: zed added without content-length', payload.apps.includes('zed'), res.body)
  check('apps 0.4.0: no stale content-length invented', res.getHeader('content-length') === undefined, String(res.getHeader('content-length')))
}

// 2. Wrapping is lazy: nothing installed until a request arrives, then it holds.
{
  const h = fresh()
  const appsRoute = h.exact.get('/open-in-app/apps')
  const before = appsRoute.handler
  const res = await request(h, '/open-in-app/apps')
  check('lazy: first request already rewritten', JSON.parse(res.body).apps.includes('zed'), res.body)
  const wrapped = appsRoute.handler
  check('lazy: wrapper installed on first request', wrapped !== before)
  await request(h, '/open-in-app/apps')
  check('lazy: wrapped once, not twice', appsRoute.handler === wrapped)
}

// 3. Disposal restores the stock handler, so disabling removes Zed from the menu.
{
  const h = fresh()
  const appsRoute = h.exact.get('/open-in-app/apps')
  const original = appsRoute.handler
  await request(h, '/open-in-app/apps')
  check('dispose: wrapper installed', appsRoute.handler !== original)
  for (const effect of h.effects) effect.cleanup?.()
  check('dispose: handler restored', appsRoute.handler === original)
  const res = await request(h, '/open-in-app/apps')
  check('dispose: zed gone from payload', !JSON.parse(res.body).apps.includes('zed'), res.body)
}

// 4. A host that re-registers its routes gets re-wrapped on the next request.
{
  const h = fresh()
  await request(h, '/open-in-app/apps')
  h.exact.set('/open-in-app/apps', {
    kind: 'exact', path: '/open-in-app/apps', auth: 'required',
    handler: stockAppsHandler(JSON.stringify({ apps: ['explorer', 'cursor'] })),
  })
  const res = await request(h, '/open-in-app/apps')
  const payload = JSON.parse(res.body)
  check('re-register: new route wrapped in place', payload.apps.includes('zed'), res.body)
  check('re-register: zed follows cursor', payload.apps.indexOf('zed') === payload.apps.indexOf('cursor') + 1, payload.apps.join(','))
}

// 5. No editor anchor at all: zed still appears (appended), never dropped.
{
  const h = fresh(JSON.stringify({ apps: ['explorer', 'windowsterminal'] }))
  const res = await request(h, '/open-in-app/apps')
  check('anchorless: zed present', JSON.parse(res.body).apps.includes('zed'), res.body)
}

// 6. Non-zed opens replay the body to the stock handler untouched.
{
  const h = fresh()
  const res = await request(h, '/open-in-app/open', { method: 'POST', body: JSON.stringify({ app: 'vscode', path: REAL_DIR }) })
  check('open: other apps pass through', h.stock.seen.body.includes('"app":"vscode"'), h.stock.seen.body)
  check('open: method preserved', h.stock.seen.method === 'POST')
  check('open: content-type preserved', h.stock.seen.contentType === 'application/json')
  check('open: stock response untouched', res.statusCode === 400 && res.body.includes('unknown or unavailable app'), res.body)
}

// 7. The zed branch answers on its own and never reaches the stock handler.
{
  const h = fresh()
  h.stock.seen.body = ''
  const res = await request(h, '/open-in-app/open', { method: 'POST', body: JSON.stringify({ app: 'zed', path: REAL_DIR }) })
  const payload = JSON.parse(res.body)
  check('open: zed handled here', payload.ok === true || payload.code === 'launch-failed' || payload.code === 'executable-not-found', res.body)
  check('open: zed never reaches stock handler', h.stock.seen.body === '', h.stock.seen.body)
  check('open: relative path rejected', (await request(h, '/open-in-app/open', { method: 'POST', body: JSON.stringify({ app: 'zed', path: RELATIVE_DIR }) })).statusCode === 400)
  check('open: missing directory rejected', (await request(h, '/open-in-app/open', { method: 'POST', body: JSON.stringify({ app: 'zed', path: ABSENT_DIR }) })).statusCode === 404)
}

// 7b. A resolvable executable is actually spawned, and the outcome is reported.
{
  const shared = globalThis[Symbol.for('open-in-zed/state')]
  const saved = shared.executable
  const h = fresh()
  // node with a directory argument fails fast: the point is that the launch
  // branch ran, not that Zed opened.
  await request(h, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: process.execPath }) })
  const res = await request(h, '/open-in-app/open', { method: 'POST', body: JSON.stringify({ app: 'zed', path: process.cwd() }) })
  const payload = JSON.parse(res.body)
  check('launch: reaches the spawner', payload.ok === true || payload.code === 'launch-failed', res.body)
  check('launch: not reported as missing', payload.code !== 'executable-not-found', res.body)
  // The holder is process-wide; leave it as the tests expect it.
  shared.executable = saved
}

// 8. Owner gate on the routes this plugin owns.
{
  const h = fresh()
  const denied = await request(h, '/open-in-zed/config', { peer: { principal: { kind: 'guest' } } })
  check('auth: config refuses non-owner', denied.statusCode === 403 && JSON.parse(denied.body).code === 'forbidden', denied.body)
  const browsed = await request(h, '/open-in-zed/browse')
  check('auth: browse serves owner', browsed.statusCode === 200 && JSON.parse(browsed.body).path !== undefined, browsed.body)
  check('browse: missing default start falls back to a walkable directory', browsed.statusCode === 200 && JSON.parse(browsed.body).directories.length > 0, browsed.body.slice(0, 160))
  const icon = await request(h, '/open-in-app/icon/zed', { peer: { principal: { kind: 'guest' } } })
  check('auth: icon refuses non-owner', icon.statusCode === 403, String(icon.statusCode))
  const iconOwner = await request(h, '/open-in-app/icon/zed')
  check('auth: icon serves owner with png', iconOwner.statusCode === 200 && iconOwner.getHeader('content-type') === 'image/png', String(iconOwner.statusCode))
  const otherIcon = await request(h, '/open-in-app/icon/vscode')
  check('auth: other icons still go to stock handler', h.stock.seen.iconCalls === 1 && otherIcon.statusCode === 404, String(otherIcon.statusCode))
}

// 9. Saving goes through configEditor and nothing else.
{
  const h = fresh()
  const res = await request(h, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: REAL_FILE }) })
  check('save: accepted', res.statusCode === 200 && JSON.parse(res.body).ok === true, res.body)
  check('save: configEditor.edit called once', h.stock.editCalls.length === 1, String(h.stock.editCalls.length))
  check('save: uses this plugin row', h.stock.editCalls[0]?.entry?.options?.id === 'open-in-zed', JSON.stringify(h.stock.editCalls[0]?.entry))
  check('save: keeps the other field', h.stock.editCalls[0]?.next?.launchWatchMs === 1500, JSON.stringify(h.stock.editCalls[0]?.next))
  check('save: reports the channel', JSON.parse(res.body).via === 'configEditor', res.body)
}

// 10. A rejected write is surfaced, not routed around.
{
  const h = fresh()
  h.stock.editError = new Error(`Configuration entry "open-in-zed" is overridden by a higher layer`)
  const res = await request(h, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: REAL_FILE }) })
  const payload = JSON.parse(res.body)
  check('save: rejection reported', res.statusCode === 409 && payload.code === 'overridden-by-higher-layer', `${res.statusCode} ${res.body}`)
  const plain = fresh()
  plain.stock.editError = new Error('timed out waiting for the writer lock')
  const res2 = await request(plain, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: REAL_FILE }) })
  check('save: other failures keep their reason', res2.statusCode === 502 && JSON.parse(res2.body).reason.includes('writer lock'), res2.body)
}

// 11. Input validation on the save route.
{
  const h = fresh()
  check('validate: empty path rejected', (await request(h, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: '   ' }) })).statusCode === 400)
  check('validate: missing file rejected', (await request(h, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: ABSENT_FILE }) })).statusCode === 400)
  check('validate: bad json rejected', (await request(h, '/open-in-zed/config', { method: 'POST', body: 'not json' })).statusCode === 400)
  check('validate: wrong media type rejected', (await request(h, '/open-in-zed/config', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).statusCode === 415)
  check('validate: GET returns the live value', (await request(h, '/open-in-zed/config')).body.includes('executable'))
  check('validate: PUT rejected', (await request(h, '/open-in-zed/config', { method: 'PUT', body: '{}' })).statusCode === 405)
}

// 12. Oversized bodies are refused, not buffered without limit.
{
  const h = fresh()
  const big = JSON.stringify({ app: 'vscode', path: 'x'.repeat(70 * 1024) })
  const res = await request(h, '/open-in-app/open', { method: 'POST', body: big })
  check('cap: open refuses past 64 KiB', res.statusCode === 413, String(res.statusCode))
  const cfg = await request(h, '/open-in-zed/config', { method: 'POST', body: JSON.stringify({ executable: 'y'.repeat(9000) }) })
  check('cap: config refuses past 8 KiB', cfg.statusCode === 413, String(cfg.statusCode))
}

// 13. The browse route walks and finds zed.exe by name.
{
  const h = fresh()
  const res = await request(h, `/open-in-zed/browse?path=${encodeURIComponent(REAL_DIR)}`)
  const payload = JSON.parse(res.body)
  check('browse: lists directories', Array.isArray(payload.directories) && payload.directories.length > 0, res.body.slice(0, 120))
  check('browse: exposes parent', typeof payload.parent === 'string', String(payload.parent))
  check('browse: hidden dirs skipped', !payload.directories.some(d => d.name.startsWith('.')), payload.directories.map(d => d.name).join(','))
  const bad = await request(h, `/open-in-zed/browse?path=${encodeURIComponent(ABSENT_DIR)}`)
  check('browse: unreadable path reported', bad.statusCode === 400, String(bad.statusCode))
}

// 14. No Config schema: the raw row is normalized in apply, never trusted.
{
  const shared = globalThis[Symbol.for('open-in-zed/state')]
  const saved = { executable: shared.executable, watchMs: shared.watchMs }
  const defaults = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'Zed', 'zed.exe')

  const bare = makeCtx({ appsPayload: JSON.stringify({ apps: ['explorer'] }) })
  mod.apply(bare.ctx, undefined)
  check('schemaless: missing config falls back to the default path', shared.executable === defaults, shared.executable)
  check('schemaless: missing watch window falls back', shared.watchMs === 1500, String(shared.watchMs))
  const res = await request(bare, '/open-in-zed/config')
  check('schemaless: route still answers from the holder', res.statusCode === 200 && JSON.parse(res.body).executable === defaults, res.body)

  const junk = makeCtx({ appsPayload: JSON.stringify({ apps: ['explorer'] }) })
  mod.apply(junk.ctx, { executable: '   ', launchWatchMs: 'fast' })
  check('schemaless: blank path rejected back to default', shared.executable === defaults, shared.executable)
  check('schemaless: non-numeric window rejected back to default', shared.watchMs === 1500, String(shared.watchMs))

  const huge = makeCtx({ appsPayload: JSON.stringify({ apps: ['explorer'] }) })
  mod.apply(huge.ctx, { executable: `  ${TRIM_TARGET}  `, launchWatchMs: 999999 })
  check('schemaless: path is trimmed', shared.executable === TRIM_TARGET, shared.executable)
  check('schemaless: window is clamped', shared.watchMs === 10_000, String(shared.watchMs))

  shared.executable = saved.executable
  shared.watchMs = saved.watchMs
}

// 15. Hygiene: nothing that names one developer's machine ships in the package.
// A GitHub handle is a public identity and stays; a home directory is not.
{
  const shipped = [
    'index.js', 'client.js', 'package.json', 'README.md', 'cordis.patch.yml',
    'verify.mjs', 'locale/en.json', 'locale/zh.json', '.github/workflows/npm-publish.yml',
  ]
  const personal = /[A-Za-z]:\\+Users\\|\B\/home\/[a-z][\w.-]+|\/Users\/[a-z][\w.-]+/
  const offenders = []
  for (const file of shipped) {
    let text
    try {
      text = await readFile(join(HERE, ...file.split('/')), 'utf8')
    } catch {
      continue // absent (for example before the workflow exists): nothing to leak
    }
    if (personal.test(text)) offenders.push(file)
  }
  check('hygiene: no personal home directory in shipped files', offenders.length === 0, offenders.join(', '))
}

console.log(`\nopen-in-zed smoke: ${String(passed)} passed, ${String(failed)} failed`)
for (const line of fails) console.log(`  FAIL ${line}`)
process.exitCode = failed === 0 ? 0 : 1
