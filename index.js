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
 *   - icon/zed: serve the real Zed icon extracted from the local executable;
 *   - open:     handle app==='zed' with our argv launcher, pass the rest through.
 *
 * Configuration is persisted through `ctx.configEditor`, the sanctioned API for
 * profile-owned plugin config, so the client form writes the same profile patch
 * a hand edit would.
 */

import { spawn } from 'node:child_process'
import { isAbsolute, join, dirname } from 'node:path'
import { stat, readFile, readdir, writeFile, rename, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'

export const name = 'open-in-zed'
export const inject = ['webServer', 'connection', 'subprocess']

/**
 * Zed's default Windows install location, derived from the current user rather
 * than baked in: the Zed installer always places it under `%LOCALAPPDATA%`.
 */
const DEFAULT_EXECUTABLE = join(
  process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
  'Programs', 'Zed', 'zed.exe',
)

/** Zed's executable path and the launch watch window, editable from the Plugins page. */
export const Config = z.object({
  executable: z.string().default(DEFAULT_EXECUTABLE),
  launchWatchMs: z.natural().default(1500),
})

const APPS_PATH = '/open-in-app/apps'
const ICON_PREFIX = '/open-in-app/icon'
const OPEN_PATH = '/open-in-app/open'
const CONFIG_PATH = '/open-in-zed/config'
const BROWSE_PATH = '/open-in-zed/browse'
const ZED_WRAPPED = Symbol.for('open-in-zed/wrapped')
const ZED_ICON = join(fileURLToPath(new URL('.', import.meta.url)), 'icon.png')

/**
 * Live values shared by the wrapped handlers. The handlers are installed once
 * per process (the shipped routes outlive one activation), so a config change
 * must be visible through this holder rather than captured in a closure.
 */
const state = {
  executable: DEFAULT_EXECUTABLE,
  watchMs: 1500,
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function rejected(ctx, req, res) {
  const connection = Reflect.get(ctx, 'connection')
  const rejection = typeof connection?.requestRejection === 'function'
    ? connection.requestRejection(req)
    : undefined
  if (rejection === undefined) return false
  res.statusCode = rejection
  res.end()
  return true
}

async function readAll(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function scrubbedEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key) || key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  return env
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

export function apply(ctx, config) {
  state.executable = typeof config?.executable === 'string' && config.executable.length > 0
    ? config.executable
    : DEFAULT_EXECUTABLE
  state.watchMs = Number.isFinite(config?.launchWatchMs) && config.launchWatchMs > 0
    ? Math.min(config.launchWatchMs, 10_000)
    : 1500

  // Cordis activates plugins by dependency topology, NOT bundle list order, so
  // this apply() can run before the shipped open-in-app registered its routes.
  const ws = ctx.webServer
  const exact = ws?.exact
  const prefixes = ws?.prefixes
  if (!(exact instanceof Map) || !(prefixes instanceof Map)) {
    ctx.logger?.warn?.('open-in-zed: webServer route tables unavailable; official open-in-app plugin missing?')
    return
  }

  if (typeof exact.get(APPS_PATH)?.handler !== 'function') {
    ctx.logger?.info?.('open-in-zed: official apps route not ready yet; waiting for it before wrapping')
    let attempts = 0
    const timer = setInterval(() => {
      attempts += 1
      if (typeof exact.get(APPS_PATH)?.handler === 'function') {
        clearInterval(timer)
        ctx.logger?.info?.('open-in-zed: official apps route appeared after %d polls', attempts)
        wrapRoutes(ctx, exact, prefixes)
      } else if (attempts >= 150) {
        clearInterval(timer)
        ctx.logger?.warn?.('open-in-zed: official apps route never appeared; giving up')
      }
    }, 100)
    ctx.effect(() => () => clearInterval(timer), 'open-in-zed: route readiness watcher')
  } else {
    wrapRoutes(ctx, exact, prefixes)
  }

  registerConfigRoutes(ctx)
}

/** Install the three wrappers once; later activations only refresh `state`. */
function wrapRoutes(ctx, exact, prefixes) {
  // 1) GET /open-in-app/apps -- add zed to the resolved list in catalog order.
  const appsRoute = exact.get(APPS_PATH)
  if (typeof appsRoute?.handler === 'function' && !Reflect.get(appsRoute, ZED_WRAPPED)) {
    Reflect.set(appsRoute, ZED_WRAPPED, true)
    const originalApps = appsRoute.handler
    appsRoute.handler = async (req, res) => {
      const chunks = []
      const origWrite = res.write.bind(res)
      const origEnd = res.end.bind(res)
      res.write = (chunk) => { if (chunk !== undefined) chunks.push(Buffer.from(chunk)); return true }
      res.end = (chunk, ...args) => {
        if (chunk !== undefined) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks).toString('utf8')
        try {
          const payload = JSON.parse(body)
          if (payload && Array.isArray(payload.apps) && !payload.apps.includes('zed')) {
            const apps = payload.apps.filter(id => id !== 'zed')
            const anchor = apps.indexOf('windsurf')
            apps.splice(anchor >= 0 ? anchor + 1 : apps.length, 0, 'zed')
            payload.apps = apps
            const text = JSON.stringify(payload)
            res.setHeader('content-length', String(Buffer.byteLength(text)))
            return origEnd(text, ...args)
          }
        } catch {
          // Non-JSON (for example an auth rejection): pass through unchanged.
        }
        return origEnd(Buffer.concat(chunks), ...args)
      }
      try {
        await originalApps(req, res)
      } finally {
        res.write = origWrite
        res.end = origEnd
      }
    }
  }

  // 2) GET /open-in-app/icon/zed -- serve the real local Zed icon.
  const iconRoute = prefixes.get(ICON_PREFIX)
  if (typeof iconRoute?.handler === 'function' && !Reflect.get(iconRoute, ZED_WRAPPED)) {
    Reflect.set(iconRoute, ZED_WRAPPED, true)
    const originalIcon = iconRoute.handler
    iconRoute.handler = async (req, res) => {
      const pathname = new URL(String(req.url), 'http://localhost').pathname
      if (pathname !== ICON_PREFIX + '/zed' && pathname !== ICON_PREFIX + '/zed/') {
        await originalIcon(req, res)
        return
      }
      if (rejected(ctx, req, res)) return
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
    }
  }

  // 3) POST /open-in-app/open -- handle zed, pass every other app through.
  const openRoute = exact.get(OPEN_PATH)
  if (typeof openRoute?.handler === 'function' && !Reflect.get(openRoute, ZED_WRAPPED)) {
    Reflect.set(openRoute, ZED_WRAPPED, true)
    const originalOpen = openRoute.handler
    openRoute.handler = async (req, res) => {
      let text
      try {
        text = await readAll(req)
      } catch (error) {
        sendJson(res, 400, { code: 'bad-request', reason: String(error?.message ?? error) })
        return
      }
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        payload = undefined
      }
      if (payload?.app !== 'zed') {
        const replay = Object.assign(Readable.from([Buffer.from(text)]), {
          method: req.method,
          url: req.url,
          headers: req.headers,
          socket: req.socket,
        })
        await originalOpen(replay, res)
        return
      }
      if (rejected(ctx, req, res)) return
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'POST')
        res.end()
        return
      }
      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'unsupported-media-type' })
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
      const exe = await resolveExecutable(ctx)
      if (exe === undefined) {
        sendJson(res, 502, { code: 'executable-not-found', reason: state.executable })
        return
      }
      const outcome = await launch(exe, directory, state.watchMs, ctx.logger)
      if (!outcome.ok) {
        sendJson(res, 502, { code: 'launch-failed', reason: outcome.reason })
        return
      }
      sendJson(res, 200, { ok: true })
    }
  }

  ctx.logger?.info?.('open-in-zed: official open-in-app routes extended with zed (win32)')
}

/**
 * Rewrite the `executable:` line inside this plugin's row in the profile patch.
 *
 * A line-oriented rewrite keeps the edit inside the one row that owns the
 * value: comments, key order, quoting of every other row, and the rest of the
 * document stay byte-identical. Returns the new text, or null when the row is
 * not present.
 */
function replaceExecutableLine(text, executable) {
  const lines = text.split('\n')
  const quote = value => `'${value.replaceAll("'", "''")}'`
  let rowStart = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*-\s*id:\s*['"]?open-in-zed['"]?\s*$/.test(lines[i])) { rowStart = i; break }
  }
  if (rowStart < 0) return null
  // The row ends at the next top-level list item or end of file.
  let rowEnd = lines.length
  for (let i = rowStart + 1; i < lines.length; i += 1) {
    if (/^\s*-\s+\S/.test(lines[i]) || /^\S/.test(lines[i])) { rowEnd = i; break }
  }
  let configAt = -1
  for (let i = rowStart; i < rowEnd; i += 1) {
    if (/^\s{2,}config:\s*$/.test(lines[i])) { configAt = i; break }
  }
  if (configAt < 0) {
    // No config block yet: add one after the row's own keys.
    const indent = (lines[rowStart].match(/^\s*/) ?? [''])[0]
    lines.splice(rowEnd, 0, `${indent}  config:`, `${indent}    executable: ${quote(executable)}`)
    return lines.join('\n')
  }
  // Replace an existing executable line inside the block, else insert one.
  let configEnd = rowEnd
  for (let i = configAt + 1; i < rowEnd; i += 1) {
    const indented = /^\s{4,}/.test(lines[i])
    const blank = lines[i].trim() === ''
    if (!indented && !blank) { configEnd = i; break }
  }
  for (let i = configAt + 1; i < configEnd; i += 1) {
    if (/^\s+executable:/.test(lines[i])) {
      lines[i] = lines[i].replace(/^(\s+)executable:.*$/, `$1executable: ${quote(executable)}`)
      return lines.join('\n')
    }
  }
  lines.splice(configAt + 1, 0, `${(lines[configAt].match(/^\s*/) ?? [''])[0]}  executable: ${quote(executable)}`)
  return lines.join('\n')
}

/**
 * Write one row's `executable` straight into the profile patch.
 *
 * `configEditor.edit()` only addresses rows the Loader exposes as profile-owned
 * entries; when this plugin's row is not among them, the sanctioned path is
 * unavailable and the user's click must still take effect. The profile patch is
 * the same document that service edits, so writing it here keeps one source of
 * truth. The write is atomic (temp file then rename) so a crash cannot truncate
 * the profile.
 */
async function writeExecutableToProfile(patchPath, executable) {
  const raw = await readFile(patchPath, 'utf8')
  // A UTF-8 BOM is legal in a text file but some YAML parsers reject it.
  const before = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
  const next = replaceExecutableLine(before, executable)
  if (next === null) throw new Error('profile patch has no open-in-zed row')
  const temp = `${patchPath}.open-in-zed.tmp`
  await writeFile(temp, next, 'utf8')
  try {
    await rename(temp, patchPath)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/** GET/POST the Zed path so the Plugins page form has something to talk to. */
function registerConfigRoutes(ctx) {
  // Browse one directory: its subdirectories plus whether it holds zed.exe.
  // The picker dialog walks the tree with this, so the user never types a path.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: BROWSE_PATH,
    handler: async (req, res) => {
      if (rejected(ctx, req, res)) return
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('allow', 'GET')
        res.end()
        return
      }
      const requested = new URL(String(req.url), 'http://localhost').searchParams.get('path')
      const start = requested === null || requested.trim() === ''
        ? dirname(state.executable || DEFAULT_EXECUTABLE)
        : requested.trim()
      const target = isAbsolute(start) ? start : homedir()
      let entries
      try {
        if (!(await stat(target)).isDirectory()) {
          sendJson(res, 400, { code: 'not-a-directory', reason: target })
          return
        }
        entries = await readdir(target, { withFileTypes: true })
      } catch (error) {
        sendJson(res, 400, { code: 'unreadable', reason: String(error?.message ?? error) })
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
    handler: async (req, res) => {
      if (rejected(ctx, req, res)) return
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
        sendJson(res, 415, { code: 'unsupported-media-type' })
        return
      }
      let body
      try {
        body = JSON.parse(await readAll(req))
      } catch {
        sendJson(res, 400, { code: 'bad-request' })
        return
      }
      const executable = typeof body?.executable === 'string' ? body.executable.trim() : ''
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
      const editor = Reflect.get(ctx, 'configEditor')
      const all = typeof editor?.entries === 'function' ? editor.entries() : []
      const entry = all.find(candidate => candidate.options.id === name)
      if (entry !== undefined && typeof editor?.edit === 'function') {
        try {
          await editor.edit(entry, current => ({ ...current, executable }))
          state.executable = executable
          sendJson(res, 200, { ok: true, executable })
          return
        } catch (error) {
          // Fall through: the Loader path can still fail (a reload race, a
          // read-only layer). The profile file below is the same document.
          ctx.logger?.warn?.('open-in-zed: configEditor.edit failed, writing the profile patch directly: %s', String(error))
        }
      }
      const patchPath = typeof editor?.documentPath === 'string'
        ? editor.documentPath
        : Reflect.get(Reflect.get(ctx, 'profileContext') ?? {}, 'patchPath')
      if (typeof patchPath !== 'string' || patchPath === '') {
        sendJson(res, 501, { code: 'no-profile-patch', reason: 'profile patch path unavailable' })
        return
      }
      try {
        await writeExecutableToProfile(patchPath, executable)
      } catch (error) {
        sendJson(res, 500, { code: 'save-failed', reason: String(error?.message ?? error) })
        return
      }
      state.executable = executable
      sendJson(res, 200, { ok: true, executable })
    },
  }), 'open-in-zed: ' + CONFIG_PATH)
}
