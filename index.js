// Host half of @heeweelee/dsh-session-plugin.
//
// Ported 1:1 from the dynamic Cordis plugin `sess-7/pkg-9`
// ("Session Input History + Archive") with one architectural change: the
// dynamic runtime's `harness.handle(...)` / `host.call(...)` private RPC is
// replaced by plain JSON routes on the Host `webServer` service, which the
// Client half fetches from the same origin. Session reading and archiving share
// the exact same Host services the dynamic plugin used (`sessionQuery`,
// `workspaceRegistry`).
//
// Performance notes (measured on an ~9 MB zstd session log):
//   - ctx.sessionQuery.readSession() decompresses and replay-validates the whole
//     log, taking ~3.6s. It is only ever run on a cache miss or when the client
//     explicitly forces a refresh (`refresh=1`) after sending a message.
//   - Two cache layers keep normal recall instant:
//       1. in-memory TTL cache (~1s) absorbs bursts right after a send;
//       2. a disk-persisted cache (this plugin's own state file) survives DSH
//          restarts, so the FIRST recall after a restart hits disk (<10ms)
//          instead of replaying the whole log.
//   - Only the most recent N user messages are kept (configurable, default 100),
//     so the folded history and cache stay bounded.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, basename } from 'node:path'

export const name = 'dsh-session-plugin'
export const inject = ['sessionQuery', 'workspaceRegistry', 'webServer']

const ROUTE_HISTORY = '/api/dsh-session-plugin/history'
const ROUTE_SESSIONS = '/api/dsh-session-plugin/sessions'
const ROUTE_ARCHIVE = '/api/dsh-session-plugin/archive'

// ---------------------------------------------------------------------------
// Configuration & disk cache state
// ---------------------------------------------------------------------------

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CONFIG_PATH = join(DSH_HOME, 'dsh-session-plugin.json')
const CACHE_PATH = join(DSH_HOME, 'dsh-session-plugin-history-cache.json')

/** Default recall window: keep the most recent N user messages per session. */
const DEFAULT_HISTORY_LIMIT = 100
/** Hard ceiling so a typo in the config cannot balloon memory/disk. */
const MAX_HISTORY_LIMIT = 10000

let historyLimit = DEFAULT_HISTORY_LIMIT

function loadConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    const n = raw && typeof raw.historyLimit === 'number' ? Math.floor(raw.historyLimit) : NaN
    if (Number.isFinite(n) && n > 0) {
      historyLimit = Math.min(n, MAX_HISTORY_LIMIT)
    }
  } catch {
    // no config file / unreadable → defaults
  }
}

// { version: 1, sessions: { [sessionId]: { ts, history } } } — history is the
// folded, capped user-message list, so the file stays small.
let diskCache = null

function loadDiskCache() {
  try {
    const raw = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
    if (raw && raw.version === 1 && raw.sessions && typeof raw.sessions === 'object') {
      diskCache = raw
      return
    }
  } catch {
    // first boot / corrupt file → fresh state
  }
  diskCache = { version: 1, sessions: {} }
}

function atomicWriteJson(path, data) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `${basename(path)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}

let saveTimer = null
function scheduleSaveDiskCache() {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      trimDiskCache()
      atomicWriteJson(CACHE_PATH, diskCache)
    } catch {
      // best-effort persistence; next write retries
    }
  }, 200)
}

/** Keep at most 128 sessions in the disk cache (oldest evicted first). */
function trimDiskCache() {
  const keys = Object.keys(diskCache.sessions)
  if (keys.length <= 128) return
  keys.sort((a, b) => (diskCache.sessions[a].ts || 0) - (diskCache.sessions[b].ts || 0))
  for (let i = 0; i < keys.length - 96; i++) delete diskCache.sessions[keys[i]]
}

loadConfig()
loadDiskCache()

// ---------------------------------------------------------------------------
// In-memory TTL cache
// ---------------------------------------------------------------------------

const HISTORY_CACHE_TTL_MS = 1000
const historyCache = new Map() // sessionId -> { expires, history }

function cacheGet(sessionId) {
  const now = Date.now()
  const hit = historyCache.get(sessionId)
  if (hit && hit.expires > now) return hit.history
  if (hit) historyCache.delete(sessionId)
  return undefined
}

function cacheSet(sessionId, history) {
  const now = Date.now()
  historyCache.set(sessionId, { expires: now + HISTORY_CACHE_TTL_MS, history })
  // opportunistic sweep: never grow without bound
  if (historyCache.size > 64) {
    for (const [k, v] of historyCache) {
      if (v.expires <= now) historyCache.delete(k)
    }
  }
}

// ---------------------------------------------------------------------------
// History folding
// ---------------------------------------------------------------------------

function capHistory(history) {
  return history.length > historyLimit ? history.slice(-historyLimit) : history
}

/**
 * Fold the recent user messages of one session.
 *
 * `force` skips every cache (used by the client right after sending a message,
 * when the log definitely gained a new event). Non-forced reads hit the memory
 * cache, then the disk cache, and only fall through to the expensive
 * readSession replay when neither has the session yet.
 *
 * @returns {{ history: string[], limit: number }}
 */
async function readInputHistory(ctx, sessionId, force) {
  if (!force) {
    const mem = cacheGet(sessionId)
    if (mem !== undefined) return { history: capHistory(mem), limit: historyLimit }
    const dc = diskCache.sessions[sessionId]
    if (dc && Array.isArray(dc.history)) {
      cacheSet(sessionId, dc.history)
      return { history: capHistory(dc.history), limit: historyLimit }
    }
  }

  let history = []
  try {
    const snap = await ctx.sessionQuery.readSession(sessionId)
    const events = (snap && Array.isArray(snap) ? snap : (snap && snap.events)) || []
    for (const ev of events) {
      if (!ev || ev.type !== 'user/message' || !ev.data) continue
      const src = ev.data.source
      if (!src || src.kind !== 'user') continue
      let text = ''
      const content = ev.data.content
      if (Array.isArray(content)) {
        text = content.map((c) => (c && c.text ? c.text : '')).join('')
      } else if (typeof content === 'string') {
        text = content
      } else if (content && typeof content.text === 'string') {
        text = content.text
      }
      if (text) history.push(text)
    }
  } catch {
    // The slow path failed; fall back to whatever the caches still hold so a
    // transient query error does not wipe the recall list.
    const fallback = cacheGet(sessionId) ?? diskCache.sessions[sessionId]?.history
    if (fallback !== undefined) {
      return { history: capHistory(fallback), limit: historyLimit }
    }
    return { history: [], limit: historyLimit }
  }

  const capped = capHistory(history)
  cacheSet(sessionId, capped)
  diskCache.sessions[sessionId] = { ts: Date.now(), history: capped }
  scheduleSaveDiskCache()
  return { history: capped, limit: historyLimit }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function readQuerySessionId(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const value = url.searchParams.get('sessionId')
    return typeof value === 'string' && value.length > 0 && value.length <= 240
      ? value
      : undefined
  } catch {
    return undefined
  }
}

function readQueryRefresh(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    return url.searchParams.get('refresh') === '1'
  } catch {
    return false
  }
}

// Archive is a state-changing route served without auth on localhost. Browsers
// can send "simple" cross-site POSTs (no CORS preflight) at any local port while
// a malicious page is open, so the route requires BOTH:
//   1. the custom header `x-dsh-csrf: 1` — a cross-site form/simple-POST cannot
//      carry it, and adding it forces a CORS preflight this server never
//      satisfies, so the browser blocks the real request;
//   2. an Origin that either is absent (in-process callers, curl) or whose
//      host matches the request's own Host header (same-origin fetch).
function isCsrfSafe(req) {
  if (req.headers['x-dsh-csrf'] !== '1') return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const o = new URL(origin)
    const proto = (req.socket && req.socket.encrypted) ? 'https:' : 'http:'
    return o.protocol === proto && o.host === (req.headers.host || '')
  } catch {
    return false
  }
}

async function readJsonBody(req, maxBytes = 16 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  return JSON.parse(text)
}

export function apply(ctx) {
  ctx.effect(
    () => {
      const offHistory = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_HISTORY,
        handler: async (req, res) => {
          try {
            const sessionId = readQuerySessionId(req)
            if (!sessionId) return sendJson(res, 400, { error: 'missing sessionId' })
            const force = readQueryRefresh(req)
            const result = await readInputHistory(ctx, sessionId, force)
            sendJson(res, 200, { history: result.history, limit: result.limit })
          } catch {
            sendJson(res, 500, { error: 'history unavailable' })
          }
        },
      })

      const offSessions = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSIONS,
        handler: async (_req, res) => {
          try {
            const sessions = await ctx.sessionQuery.listSessions()
            const result = []
            for (const rec of sessions) {
              const id = rec && rec.header ? rec.header.id : undefined
              if (!id) continue
              let title
              try {
                const t = await ctx.sessionQuery.readTitle(id)
                title = t && t.title ? t.title : undefined
              } catch {}
              result.push({ id, title: title || String(id) })
            }
            sendJson(res, 200, { sessions: result })
          } catch {
            sendJson(res, 500, { error: 'sessions unavailable' })
          }
        },
      })

      const offArchive = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_ARCHIVE,
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
            if (!isCsrfSafe(req)) return sendJson(res, 403, { error: 'csrf check failed' })
            let body
            try {
              body = await readJsonBody(req)
            } catch {
              return sendJson(res, 400, { error: 'invalid body' })
            }
            const sessionId =
              body && typeof body.sessionId === 'string'
                && body.sessionId.length > 0 && body.sessionId.length <= 240
                ? body.sessionId
                : undefined
            if (!sessionId) return sendJson(res, 400, { error: 'missing sessionId' })
            await ctx.workspaceRegistry.archiveSession(sessionId)
            sendJson(res, 200, { success: true })
          } catch {
            sendJson(res, 500, { error: 'archive failed' })
          }
        },
      })

      return () => {
        offHistory()
        offSessions()
        offArchive()
      }
    },
    'dsh-session-plugin: routes',
  )
}