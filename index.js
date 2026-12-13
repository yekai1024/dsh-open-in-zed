/**
 * Host half of open-in-zed.
 *
 * Goal: make Zed appear INSIDE the official "Open in" submenu (not a new
 * top-level row), and let the user change the Zed executable path from the
 * Plugins page instead of editing YAML.
 *
 * The submenu is driven entirely by the shipped @deepseek-ai/dsh-host-open-in-app
 * routes (GET /open-in-app/apps, GET /open-in-app/icon/<id>, POST /open-in-app/open).
 * Its compile-time catalog declares `zed` only for darwin/linux, so Windows never
 * lists it. This Host wraps those already-registered handlers at runtime:
 *   - apps:     add `zed` to the JSON response, in catalog position;
 *   - icon/zed: serve the real Zed icon;
 *   - open:     handle app==='zed' with our argv launcher, pass the rest through.
 *
 * Why the handler is wrapped instead of answering in the documented
 * `webserver/request` waterfall: the official routes carry `auth: 'required'`, and
 * the web server admits the request before it calls the handler. Replacing
 * `route.handler` keeps that gate and the route's owner re-check; answering inside
 * the waterfall would run ahead of admission and serve launches to callers the host
 * had not authenticated. The tables holding those route objects
 * (`webServer.exact`, `webServer.prefixes`) are not part of the published
 * `webServer` contract, which is why this plugin bounds `engines.dsh` and states
 * the dependency in its README.
 *
 * Two properties the wrapping keeps:
 *   - it is re-checked on every request to those paths, so a reload of the official
 *     plugin is picked up without restarting this one;
 *   - every wrapper this activation installed is undone when this plugin
 *     deactivates, so disabling the bundle takes Zed out of the menu again.
 *
 * Configuration is persisted through `ctx.configEditor`, the sanctioned API for
 * profile-owned plugin config, so the client form writes the same row a settings
 * edit would. This plugin never reads or rewrites the profile patch itself.
 */

import { spawn } from 'node:child_process'
import { isAbsolute, join, dirname } from 'node:path'
import { stat, readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { homedir } from 'node:os'

export const name = 'open-in-zed'

/**
 * Hard dependencies only. A Cordis context is a proxy: reading a service that is
 * absent from `inject` throws `cannot get property "x" without inject`, even from
 * inside a route handler — so anything read off `ctx` is either declared here or
 * read through `ctx.get()`. `configEditor` takes the second form on purpose: it
 * belongs to profile boot, and a host without one should still list Zed in the
 * menu rather than leave this plugin waiting on a service that never arrives.
 */
export const inject = ['webServer', 'subprocess']

/**
 * Zed's default Windows install location, derived from the current user rather
 * than baked in: the Zed installer always places it under `%LOCALAPPDATA%`.
 */
const DEFAULT_EXECUTABLE = join(
  process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
  'Programs', 'Zed', 'zed.exe',
)

/** The row's own values, read as written and normalized in `apply`.
 *
 * This plugin deliberately ships no `Config` schema and no dependency on
 * `@deepseek-ai/schemastery`. Both settings have exactly one shape each — a path
 * and a millisecond count — and every consumer already checks the type and falls
 * back to a default, so a schema would only add a vendored package and a second
 * place to keep the defaults in step. The same trade is made in
 * dsh-market-index-cache: the Loader hands the raw row config to `apply`, and the
 * plugin validates it. The consequence is that the host's generic Configure page
 * for this row has no form to render; the picker on this bundle's own page is the
 * editing surface, and it validates the file before writing.
 */
const DEFAULT_WATCH_MS = 1500
const MAX_WATCH_MS = 10_000

const APPS_PATH = '/open-in-app/apps'
const ICON_PREFIX = '/open-in-app/icon'
const ZED_ICON_PATH = `${ICON_PREFIX}/zed`
const OPEN_PATH = '/open-in-app/open'
const CONFIG_PATH = '/open-in-zed/config'
const BROWSE_PATH = '/open-in-zed/browse'
const OPEN_IN_APP_PREFIX = '/open-in-app/'

/** Marks a route object this plugin wrapped, holding what to restore. */
const WRAPPED = Symbol.for('open-in-zed/wrapped')
/** Key of the process-wide holder on `globalThis`. */
const SHARED = Symbol.for('open-in-zed/state')

const ZED_ICON = join(fileURLToPath(new URL('.', import.meta.url)), 'icon.png')

/**
 * Live values shared by the wrapped handlers. The route objects belong to the
 * official plugin and outlive one activation of this module, so a hot reload must
 * not leave them reading a disposed context or a stale path: they read through this
 * holder, which every activation refreshes.
 */
const state = globalThis[SHARED] ??= {
  executable: DEFAULT_EXECUTABLE,
  watchMs: 1500,
  /** The newest live context, for `subprocess` and logging. */
  ctx: undefined,
}
globalThis[SHARED] = state

/** The official open route's own ceiling; a larger body is not a launch request. */
const MAX_OPEN_BODY_BYTES = 64 * 1024
/** The settings body is one path; anything larger is not a save. */
const MAX_CONFIG_BODY_BYTES = 8 * 1024
/** The apps payload is a list of ids; past this the response is left untouched. */
const MAX_APPS_BODY_BYTES = 256 * 1024

function toBuffer(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  return Buffer.from(String(chunk))
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/** The shipped handlers gate on an owner Peer; every route here does the same. */
function denyUnlessOwner(res, peer) {
  if (peer?.principal?.kind === 'owner') return false
  sendJson(res, 403, { code: 'forbidden', reason: 'owner access required' })
  return true
}

/** Detached argv launch with a short early-failure window. */
function launch(exe, directory, watchMs, logger) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, [directory], {
        detached: true, stdio: 'ignore', windowsHide: false, env: scrubbedEnv(),
      })
    } catch (error) {
      logger?.warn?.('open-in-zed: spawn threw: %s', String(error))
      resolve({ ok: false, reason: String(error?.message ?? error) })
      return
    }
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(watch)
      child.unref?.()
      resolve(result)
    }
    const watch = setTimeout(() => finish({ ok: true }), watchMs)
    child.on('error', error => {
      logger?.warn?.('open-in-zed: launch failed: %s', String(error))
      finish({ ok: false, reason: String(error?.message ?? error) })
    })
    child.on('exit', (code, signal) => {
      if (code === 0) finish({ ok: true })
      else finish({ ok: false, reason: `exit ${String(code)} signal ${String(signal)}` })
    })
  })
}

/** Drop credentials before handing the environment to a GUI application. */
function scrubbedEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key) || key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

/** Resolve the configured executable, falling back to a PATH lookup. */
async function resolveExecutable(ctx) {
  const configured = state.executable
  if (isAbsolute(configured)) {
    try {
      if ((await stat(configured)).isFile()) return configured
    } catch {
      // Fall through to the PATH lookup so a bare name still works.
    }
  }
  try {
    return await ctx.subprocess.resolveExecutable(configured)
  } catch (error) {
    ctx.logger?.warn?.('open-in-zed: executable not resolved: %s', String(error))
    return undefined
  }
}

/**
 * Read a request body, refusing instead of buffering past the cap.
 *
 * `null` means the ceiling was hit; the remainder is drained so the refusal is a
 * readable response rather than a socket cut.
 */
async function readCapped(req, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : toBuffer(chunk)
    size += buf.length
    if (size > maxBytes) {
      req.resume()
      return null
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * One directory listing, or `undefined` when the path is missing, is not a
 * directory, or cannot be read. A caller that was given a specific path reports
 * that fact; a caller resolving a default only needs to know this place is out.
 */
async function listDirectory(path) {
  try {
    if (!(await stat(path)).isDirectory()) return undefined
    return await readdir(path, { withFileTypes: true })
  } catch {
    return undefined
  }
}

export function apply(ctx, config) {
  // Read the raw row: a missing, blank, or mistyped value falls back here rather
  // than through a schema layer.
  const executable = typeof config?.executable === 'string' ? config.executable.trim() : ''
  state.executable = executable === '' ? DEFAULT_EXECUTABLE : executable
  const watch = Number(config?.launchWatchMs)
  state.watchMs = Number.isInteger(watch) && watch > 0 ? Math.min(watch, MAX_WATCH_MS) : DEFAULT_WATCH_MS
  state.ctx = ctx

  if (routeTables(ctx) === undefined) {
    ctx.logger?.warn?.('open-in-zed: webServer route tables unavailable; the official open-in-app routes are required')
  }

  /** Disposal functions for the wrappers this activation installed. */
  const installed = []
  const ensureWrapped = () => {
    const tables = routeTables(ctx)
    if (tables === undefined) return
    for (const wrap of [wrapApps, wrapIcon, wrapOpen]) {
      const dispose = wrap(tables, ctx)
      if (dispose !== undefined) installed.push(dispose)
    }
  }

  // Cordis activates plugins by dependency topology, NOT bundle list order, so
  // this apply() can run before the shipped open-in-app registered its routes —
  // and that plugin can re-register later without this one restarting. Rather
  // than polling, re-check on the request itself: this listener runs before the
  // server looks the route up, so a wrapper installed here applies to this very
  // request. It answers nothing, so admission and the official handler still own
  // every response.
  ctx.on('webserver/request', (req, res, next) => {
    try {
      if (typeof req.url === 'string' && req.url.startsWith(OPEN_IN_APP_PREFIX)) ensureWrapped()
    } catch (error) {
      ctx.logger?.warn?.('open-in-zed: route check failed: %s', String(error))
    }
    return next()
  })

  ctx.effect(() => () => {
    for (const dispose of installed.splice(0)) {
      try {
        dispose()
      } catch (error) {
        ctx.logger?.warn?.('open-in-zed: wrapper restore failed: %s', String(error))
      }
    }
    if (state.ctx === ctx) state.ctx = undefined
  }, 'open-in-zed: open-in-app wrappers')

  registerConfigRoutes(ctx)
  ctx.logger?.info?.('open-in-zed: ready (win32), executable %s', state.executable)
}

/** The private route tables, or `undefined` when the carrier does not expose them. */
function routeTables(ctx) {
  const ws = ctx.webServer
  const exact = ws?.exact
  const prefixes = ws?.prefixes
  if (!(exact instanceof Map) || !(prefixes instanceof Map)) return undefined
  return { exact, prefixes }
}

/**
 * Install a wrapper on one route object, once.
 *
 * @param route - the official route record, or `undefined` before it registers.
 * @param make - builds the wrapper from the handler it replaces.
 * @returns the restore for this installation, or `undefined` when nothing changed.
 */
function once(route, make) {
  if (typeof route?.handler !== 'function') return undefined
  if (Reflect.get(route, WRAPPED) !== undefined) return undefined
  const original = route.handler
  const wrapper = make(original)
  const mark = { original, wrapper }
  Reflect.set(route, WRAPPED, mark)
  route.handler = wrapper
  return () => {
    // Only undo our own installation: a later activation may already own the slot.
    if (Reflect.get(route, WRAPPED) === mark && route.handler === wrapper) {
      route.handler = original
      Reflect.deleteProperty(route, WRAPPED)
    }
  }
}

/** GET /open-in-app/apps -- add zed to the resolved list in catalog order. */
function wrapApps({ exact }) {
  return once(exact.get(APPS_PATH), original => async (req, res, peer) => {
    const origWrite = res.write.bind(res)
    const origEnd = res.end.bind(res)
    const held = []
    /** Set once bytes went out unbuffered: the body can no longer be reassembled. */
    let streamed = false

    const restore = () => { res.write = origWrite; res.end = origEnd }

    res.write = (chunk, encoding, callback) => {
      const done = typeof encoding === 'function' ? encoding : callback
      if (streamed) origWrite(chunk, encoding)
      else if (chunk !== undefined && chunk !== null) {
        if (sizeOf(held, chunk, encoding) > MAX_APPS_BODY_BYTES) {
          streamed = true
          for (const part of held) origWrite(part)
          held.length = 0
          origWrite(chunk, encoding)
        } else held.push(toBuffer(chunk, encoding))
      }
      if (typeof done === 'function') queueMicrotask(done)
      return true
    }

    res.end = (chunk, encoding, callback) => {
      const done = typeof encoding === 'function' ? encoding : callback
      restore()
      if (streamed || chunk === undefined || chunk === null) return origEnd(chunk, encoding, callback)
      const body = Buffer.concat([...held, toBuffer(chunk, encoding)])
      const rewritten = rewriteApps(body)
      // Unparseable, already listed, or framed in a way this response cannot
      // re-frame: send exactly what the official handler produced.
      if (rewritten === null || res.headersSent) return origEnd(body)
      if (res.getHeader('content-encoding') !== undefined) res.removeHeader('content-length')
      else if (res.getHeader('content-length') !== undefined) {
        res.setHeader('content-length', String(Buffer.byteLength(rewritten)))
      }
      if (typeof done === 'function') queueMicrotask(done)
      return origEnd(rewritten)
    }

    try {
      await original(req, res, peer)
    } finally {
      restore()
    }
  })
}

function sizeOf(held, chunk, encoding) {
  let total = 0
  for (const part of held) total += part.length
  return total + toBuffer(chunk, encoding).length
}

/** The apps payload with `zed` inserted, or `null` when it must not be touched. */
function rewriteApps(body) {
  let payload
  try {
    payload = JSON.parse(body.toString('utf8'))
  } catch {
    // Non-JSON (an auth rejection, a plain-text error): pass through unchanged.
    return null
  }
  if (!payload || !Array.isArray(payload.apps) || payload.apps.includes('zed')) return null
  return JSON.stringify({ ...payload, apps: withZed(payload.apps) })
}

/**
 * Place `zed` where the shipped catalog lists it: right after `windsurf`. When that
 * editor is absent, fall back to the position of the other editors the catalog
 * groups it with, so the entry stays in the editor block instead of drifting to the
 * end of the menu behind the terminals.
 */
function withZed(apps) {
  const list = apps.filter(id => id !== 'zed')
  for (const anchor of ['windsurf', 'vscodeinsiders', 'vscode', 'cursor']) {
    const at = list.indexOf(anchor)
    if (at >= 0) {
      list.splice(at + 1, 0, 'zed')
      return list
    }
  }
  list.push('zed')
  return list
}

/** GET /open-in-app/icon/zed -- serve the real Zed icon. */
function wrapIcon({ prefixes }) {
  return once(prefixes.get(ICON_PREFIX), original => async (req, res, peer) => {
    const pathname = new URL(String(req.url), 'http://localhost').pathname
    if (pathname !== ZED_ICON_PATH && pathname !== `${ZED_ICON_PATH}/`) {
      await original(req, res, peer)
      return
    }
    if (denyUnlessOwner(res, peer)) return
    if (req.method !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.end()
      return
    }
    try {
      const bytes = await readFile(ZED_ICON)
      res.statusCode = 200
      res.setHeader('content-type', 'image/png')
      res.setHeader('cache-control', 'public, max-age=3600')
      res.end(bytes)
    } catch (error) {
      sendJson(res, 404, { code: 'not-found', reason: String(error?.message ?? error) })
    }
  })
}

/** POST /open-in-app/open -- handle zed, pass every other app through. */
function wrapOpen({ exact }, ctx) {
  return once(exact.get(OPEN_PATH), original => async (req, res, peer) => {
    const text = await readCapped(req, MAX_OPEN_BODY_BYTES)
    if (text === null) {
      // The body is already off the socket, so it cannot be replayed. A launch
      // request this large is one the official route would refuse the same way.
      sendJson(res, 413, { code: 'payload-too-large', reason: 'request body is too large' })
      return
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      payload = undefined
    }
    if (payload?.app !== 'zed') {
      // Replay the consumed body for the shipped handler. It reads the stream,
      // `method`, and `content-type`, all reproduced on the replacement.
      const replay = Object.assign(Readable.from([Buffer.from(text)]), {
        method: req.method,
        url: req.url,
        headers: req.headers,
        socket: req.socket,
        httpVersion: req.httpVersion,
      })
      await original(replay, res, peer)
      return
    }
    if (denyUnlessOwner(res, peer)) return
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
    if (essence !== 'application/json') {
      sendJson(res, 415, { code: 'unsupported-media-type', reason: 'content-type must be application/json' })
      return
    }
    const directory = payload?.path
    if (typeof directory !== 'string' || !isAbsolute(directory)) {
      sendJson(res, 400, { code: 'bad-path', reason: 'path must be an absolute directory' })
      return
    }
    try {
      if (!(await stat(directory)).isDirectory()) {
        sendJson(res, 404, { code: 'not-found', reason: 'directory does not exist' })
        return
      }
    } catch (error) {
      sendJson(res, 404, { code: 'not-found', reason: String(error?.message ?? error) })
      return
    }
    const host = state.ctx ?? ctx
    const exe = await resolveExecutable(host)
    if (exe === undefined) {
      sendJson(res, 502, { code: 'executable-not-found', reason: state.executable })
      return
    }
    const outcome = await launch(exe, directory, state.watchMs, host.logger)
    if (!outcome.ok) {
      sendJson(res, 502, { code: 'launch-failed', reason: outcome.reason })
      return
    }
    sendJson(res, 200, { ok: true })
  })
}

/** GET/POST the Zed path so the Plugins page form has something to talk to. */
function registerConfigRoutes(ctx) {
  // Browse one directory: its subdirectories plus whether it holds zed.exe.
  // The picker dialog walks the tree with this, so the user never types a path.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: BROWSE_PATH,
    handler: async (req, res, peer) => {
      if (denyUnlessOwner(res, peer)) return
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('allow', 'GET')
        res.end()
        return
      }
      const requested = new URL(String(req.url), 'http://localhost').searchParams.get('path')
      // No query: open on the directory the configured executable lives in, so
      // the dialog usually shows `zed.exe` on the very first screen.
      const start = requested === null || requested.trim() === ''
        ? dirname(state.executable || DEFAULT_EXECUTABLE)
        : requested.trim()
      let target = isAbsolute(start) ? start : homedir()
      let entries = await listDirectory(target)
      if (entries === undefined && requested === null) {
        // The default install path is not there (Zed lives elsewhere, or is not
        // installed yet): start on the home directory instead of on an error.
        // An explicit path keeps its failure, because that is the one chosen.
        const home = homedir()
        if (home !== target) {
          const homeEntries = await listDirectory(home)
          if (homeEntries !== undefined) {
            target = home
            entries = homeEntries
          }
        }
      }
      if (entries === undefined) {
        sendJson(res, 400, { code: 'not-a-directory', reason: target })
        return
      }
      const directories = entries
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => entry.name)
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
        .slice(0, 500)
        .map(name => ({ name, path: join(target, name) }))
      const zedExe = entries.find(entry => entry.isFile() && /^zed\.exe$/i.test(entry.name))
      const parent = dirname(target)
      sendJson(res, 200, {
        path: target,
        parent: parent === target ? null : parent,
        directories,
        zedExe: zedExe === undefined ? null : join(target, zedExe.name),
      })
    },
  }), 'open-in-zed: GET ' + BROWSE_PATH)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CONFIG_PATH,
    handler: async (req, res, peer) => {
      if (denyUnlessOwner(res, peer)) return
      if (req.method === 'GET') {
        sendJson(res, 200, { executable: state.executable, launchWatchMs: state.watchMs })
        return
      }
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'GET, POST')
        res.end()
        return
      }
      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'unsupported-media-type', reason: 'content-type must be application/json' })
        return
      }
      const body = await readCapped(req, MAX_CONFIG_BODY_BYTES)
      if (body === null) {
        sendJson(res, 413, { code: 'payload-too-large', reason: 'request body is too large' })
        return
      }
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        sendJson(res, 400, { code: 'bad-request', reason: 'request body must be JSON' })
        return
      }
      const executable = typeof parsed?.executable === 'string' ? parsed.executable.trim() : ''
      if (executable === '') {
        sendJson(res, 400, { code: 'bad-path', reason: 'empty executable' })
        return
      }
      if (isAbsolute(executable)) {
        try {
          if (!(await stat(executable)).isFile()) {
            sendJson(res, 400, { code: 'not-found', reason: 'file does not exist' })
            return
          }
        } catch (error) {
          sendJson(res, 400, { code: 'not-found', reason: String(error?.message ?? error) })
          return
        }
      }
      const outcome = await saveExecutable(ctx, executable)
      if (outcome.ok) {
        // The write restarts this plugin, whose activation re-reads the row and
        // refreshes `state`. The assignment only covers a host that does not.
        state.executable = executable
        sendJson(res, 200, { ok: true, executable, via: outcome.via })
        return
      }
      // The profile row is the only place this value lives: a refused write is
      // reported with the editor's own reason, never routed around.
      ctx.logger?.warn?.('open-in-zed: save rejected (%s): %s', outcome.code, outcome.reason)
      sendJson(res, outcome.status, { code: outcome.code, reason: outcome.reason })
    },
  }), 'open-in-zed: ' + CONFIG_PATH)
}

/**
 * Persist the executable through the sanctioned editor.
 *
 * `ctx.fiber.entry` is this plugin's own row; `configEditor.entries()` is the
 * fallback for a host that hands the plugin no entry of its own. Editing an
 * ordinary field restarts the plugin, so `apply()` re-reads the row afterwards.
 */
async function saveExecutable(ctx, executable) {
  const editor = ctx.get('configEditor')
  if (typeof editor?.edit !== 'function') {
    return { ok: false, status: 501, code: 'no-config-editor', reason: 'this profile exposes no configuration editor' }
  }
  let entry = ctx.fiber?.entry
  if (entry === undefined && typeof editor.entries === 'function') {
    entry = editor.entries().find(candidate => candidate.options?.id === name)
  }
  if (entry === undefined) {
    return { ok: false, status: 501, code: 'no-config-entry', reason: 'this plugin has no addressable profile row' }
  }
  try {
    await editor.edit(entry, current => ({ ...current, executable }))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // A higher layer already owns this row: writing the profile patch would be a
    // value that never takes effect, so the conflict is surfaced instead.
    const overridden = /overrid/i.test(reason)
    return { ok: false, status: overridden ? 409 : 502, code: overridden ? 'overridden-by-higher-layer' : 'save-rejected', reason }
  }
  return { ok: true, via: 'configEditor' }
}
